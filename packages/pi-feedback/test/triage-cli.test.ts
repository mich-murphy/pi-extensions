import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runCli } from "../commands.ts";
import { groupId } from "../fingerprint.ts";
import type { LedgerEvent, Triage } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { gatherEvidence, renderPrompt } from "../triage-evidence.ts";
import { report, resolveEvent, signal } from "./events.ts";

const TEMPLATE = fileURLToPath(new URL("../prompts/triage.md", import.meta.url));

const GROUP = groupId("pi-claude", "read: ENOENT");

function row(n: number, verdict: Triage["verdict"]): Triage {
  const base: Triage = {
    type: "triage",
    id: `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`,
    at: new Date(Date.UTC(2026, 10, 25, 0, 0, 0, n)).toISOString(),
    group: GROUP,
    promptVersion: "0123456789abcdef",
    ledgerDigest: "a".repeat(64),
    model: "claude/claude-5.5-opus",
    outcome: verdict === undefined ? "invalid-verdict" : "recorded",
    extensions: [],
    trace: "/trace",
  };

  return verdict === undefined ? base : { ...base, verdict };
}

describe("pi-feedback triage commands", () => {
  let root: string;
  let ledger: string;
  let stdout: string;
  let stderr: string;

  const run = async (...args: Array<string>) => {
    stdout = "";
    stderr = "";

    return runCli(["triage", ...args], {
      ledger,
      out: (text) => {
        stdout += text;
      },
      err: (text) => {
        stderr += text;
      },
    });
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pi-feedback-triage-cli-"));
    ledger = join(root, "agent", "harness-feedback", "ledger.jsonl");
    await mkdir(join(root, "agent", "harness-feedback"), { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("queue hides a judged group until a new session reports it", async () => {
    const events = [
      signal({ n: 1, session: "a" }),
      signal({ n: 2, session: "b" }),
      row(3, { decision: "not-ours", belongsTo: "pi-core", reason: "Built in" }),
    ];
    const output = async (...args: Array<string>) => {
      await writeFile(ledger, events.map((event) => JSON.stringify(event)).join("\n"));
      await runCli(["queue", "--json", ...args], {
        ledger,
        out: (text) => {
          stdout = text;
        },
        err: (text) => assert.fail(text),
      });

      return stdout;
    };
    await expect(output()).resolves.toBe("[]\n");
    expect(JSON.parse(await output("--all"))).toMatchObject([{ id: GROUP, ready: false }]);
    events.push(signal({ n: 4, session: "c" }));
    expect(JSON.parse(await output())).toMatchObject([{ id: GROUP, ready: true }]);
  });

  test("log lists every kind of verdict, newest first, or says there are none", async () => {
    await expect(run("log")).resolves.toBe(0);
    expect(stdout).toBe("No triage runs.\n");

    const rows = [
      row(1, undefined),
      row(2, { decision: "fix", layer: "test", summary: "Add a test", files: ["a.ts"] }),
      row(3, { decision: "not-ours", belongsTo: "pi-core", reason: "Pi's\nread" }),
      row(4, { decision: "duplicate", of: "0123456789ab" }),
      row(5, { decision: "needs-human", question: "Which owner?" }),
      row(6, { decision: "cannot-reproduce", tried: "ran the tests", missing: "the restart time" }),
    ];
    await writeFile(ledger, rows.map((event) => `${JSON.stringify(event)}\n`).join(""));

    await expect(run("log")).resolves.toBe(0);
    expect(stdout.split("\n").map((line) => line.split("  ").at(-1))).toStrictEqual([
      "cannot-reproduce: missing the restart time",
      "needs-human: Which owner?",
      "duplicate of 0123456789ab",
      "not-ours pi-core: Pi's read",
      "fix test: Add a test",
      "-",
      "",
    ]);
    await expect(run("log", "--json")).resolves.toBe(0);
    expect(JSON.parse(stdout)).toHaveLength(6);
  });

  test("triage help discloses provider and dry-run effects without touching the ledger", async () => {
    const before = `${JSON.stringify(signal({ n: 1, session: "a" }))}\n`;
    await writeFile(ledger, before);

    await expect(run("--help")).resolves.toBe(0);
    expect(stdout).toContain("pi-feedback triage [--group <group>]");
    expect(stdout).toContain("send redacted session excerpts to your model provider");
    expect(stdout).toContain("Even --dry-run can fetch the repository");
    expect(stdout).toContain("update the ledger");
    expect(stdout).toContain("commits passing changes in a temporary worktree");
    expect(stdout).toContain("By default, triage pushes the fix and opens a pull request.");
    expect(stdout).toContain("With --dry-run, it does not push or open a pull request.");
    expect(stderr).toBe("");
    await expect(readFile(ledger, "utf8")).resolves.toBe(before);
    await expect(run("--help", "--dry-run")).resolves.toBe(2);
  });

  test("rejects unknown options and arguments with the usage", async () => {
    for (const args of [
      ["--bogus"],
      ["--group"],
      ["--model"],
      ["sync", "extra"],
      ["log", "--all"],
    ]) {
      await expect(run(...args)).resolves.toBe(2);
      expect(stderr).toContain("pi-feedback triage [--group <group>]");
    }
  });

  test("says so and starts nothing when no group is ready", async () => {
    await writeFile(ledger, `${JSON.stringify(signal({ n: 1, session: "a" }))}\n`);

    await expect(run("--dry-run", "--model", "feedback-e2e/scripted")).resolves.toBe(0);
    expect(stdout).toBe("No ready group without an active verdict.\n");
    await expect(run("--group", GROUP)).resolves.toBe(0);
    expect(stdout).toBe(`Group ${GROUP} isn't ready, or has an active verdict.\n`);
  });

  test("refuses a run or sync while another live triage command holds the lock", async () => {
    await writeFile(ledger, `${JSON.stringify(signal({ n: 1, session: "a" }))}\n`);
    const lock = join(root, "agent", "harness-feedback", "triage.lock");
    const startedAt = "2026-11-25T00:00:00.000Z";
    const holder = { pid: process.pid, host: hostname(), startedAt, command: "run" };
    await writeFile(lock, `${JSON.stringify(holder)}\n`);
    const refusal = `Another triage command is running: pi-feedback triage, pid ${String(process.pid)}, started ${startedAt}.`;

    await expect(run("--dry-run", "--model", "feedback-e2e/scripted")).resolves.toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain(refusal);
    await expect(run("sync")).resolves.toBe(1);
    expect(stderr).toContain(refusal);
    await expect(readFile(lock, "utf8")).resolves.toBe(`${JSON.stringify(holder)}\n`);
  });

  test("sync with no opened pull requests resolves nothing", async () => {
    await expect(run("sync")).resolves.toBe(0);
    expect(stdout).toBe("0 merged.\n");
  });
});

describe("gatherEvidence", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pi-feedback-evidence-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("quotes each failed call's arguments and result from its session file, redacted", async () => {
    const failing = { ...signal({ n: 1, session: "s-1" }), toolCallId: "call-7" };
    const unlinked = signal({ n: 2, session: "s-2" });
    const sessions = join(root, "agent", "sessions", "--repo--");
    await mkdir(sessions, { recursive: true });
    const lines = [
      { type: "session", id: "s-1" },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "reading" },
            { type: "toolCall", id: "call-6", name: "bash", arguments: { command: "ls" } },
            {
              type: "toolCall",
              id: "call-7",
              name: "read",
              arguments: { path: "missing.txt", token: "token=abcdef1234567890" },
            },
          ],
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "call-7",
          content: [{ type: "text", text: "ENOENT: no such file" }, { type: "image" }],
        },
      },
    ];
    await writeFile(
      join(sessions, "2026-11-25T00-00-00-000Z_s-1.jsonl"),
      `${lines.map((line) => JSON.stringify(line)).join("\n")}\nnot json\n`,
    );
    const events = [failing, unlinked];
    const group = onlyGroup(events);

    const bundle = await gatherEvidence({
      events,
      ledgerDigest: "b".repeat(64),
      group,
      agentDir: join(root, "agent"),
      repo: root,
    });

    expect(bundle.examples.map((event) => event.session)).toStrictEqual(["s-2", "s-1"]);
    expect(bundle.callExcerpts).toStrictEqual([
      {
        session: "s-1",
        toolCallId: "call-7",
        tool: "read",
        arguments: '{"path":"missing.txt","token":"<secret>"}',
        result: "ENOENT: no such file",
      },
    ]);
    expect(bundle.ownerPackage).toBeUndefined();
  });

  test("takes examples only from the records the queue counts in the group", async () => {
    const earlier = signal({ n: 1, session: "s-1" });
    const resolved = resolveEvent(2, GROUP);
    const recurrence = { ...signal({ n: 3, session: "s-2" }), at: resolved.at };
    const failure = {
      ...signal({ n: 4, session: "s-3", owner: "pi-skills" }),
      toolCallId: "call-1",
    };
    const linked = {
      ...report({ n: 5, session: "s-3", fingerprint: "read: ENOENT" }),
      toolCallIds: ["call-1"],
    };
    const examplesFor = async (events: ReadonlyArray<LedgerEvent>) => {
      const group = deriveGroups(events).find((known) => known.id === GROUP);
      assert.ok(group !== undefined);
      const bundle = await gatherEvidence({
        events,
        ledgerDigest: "b".repeat(64),
        group,
        agentDir: join(root, "agent"),
        repo: root,
      });

      return bundle.examples;
    };

    await expect(examplesFor([earlier, resolved, recurrence])).resolves.toStrictEqual([recurrence]);
    await expect(examplesFor([earlier, failure, linked])).resolves.toStrictEqual([earlier]);
  });

  test("redacts a token in a tool argument that follows a newline or tab", async () => {
    const failing = { ...signal({ n: 1, session: "s-1" }), toolCallId: "call-7" };
    const sessions = join(root, "agent", "sessions", "--repo--");
    await mkdir(sessions, { recursive: true });
    const command = "echo\nsk-00000000000000000000 and\tghp_000000000000000000000000";
    const lines = [
      { type: "session", id: "s-1" },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-7", name: "bash", arguments: { command } }],
        },
      },
    ];
    await writeFile(
      join(sessions, "2026-11-25T00-00-00-000Z_s-1.jsonl"),
      lines.map((line) => JSON.stringify(line)).join("\n"),
    );
    const events = [failing, signal({ n: 2, session: "s-2" })];

    const bundle = await gatherEvidence({
      events,
      ledgerDigest: "b".repeat(64),
      group: onlyGroup(events),
      agentDir: join(root, "agent"),
      repo: root,
    });

    expect(bundle.callExcerpts.map((excerpt) => excerpt.arguments)).toStrictEqual([
      String.raw`{"command":"echo\n<secret> and\t<secret>"}`,
    ]);
  });

  test("redacts a token used as a tool argument's key, after a newline and when nested", async () => {
    const failing = { ...signal({ n: 1, session: "s-1" }), toolCallId: "call-7" };
    const sessions = join(root, "agent", "sessions", "--repo--");
    await mkdir(sessions, { recursive: true });
    const args = {
      "echo\nsk-00000000000000000000": true,
      env: { "x\tghp_000000000000000000000000": 1 },
    };
    const lines = [
      { type: "session", id: "s-1" },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-7", name: "bash", arguments: args }],
        },
      },
    ];
    await writeFile(
      join(sessions, "2026-11-25T00-00-00-000Z_s-1.jsonl"),
      lines.map((line) => JSON.stringify(line)).join("\n"),
    );
    const events = [failing, signal({ n: 2, session: "s-2" })];

    const bundle = await gatherEvidence({
      events,
      ledgerDigest: "b".repeat(64),
      group: onlyGroup(events),
      agentDir: join(root, "agent"),
      repo: root,
    });

    expect(bundle.callExcerpts.map((excerpt) => excerpt.arguments)).toStrictEqual([
      String.raw`{"echo\n<secret>":true,"env":{"x\t<secret>":1}}`,
    ]);
  });

  test("includes overlapping live same-owner sibling groups and excludes self, resolved, all-excluded and other owners", async () => {
    const primaryFp = "read: ENOENT: no such file or directory, open '<path>'";
    const siblingFp = "read: ENOENT: no such file";
    const loneCodeFp = "read: ENOENT";
    const resolvedFp = "read: ENOENT: no such file resolved";
    const excludedFp = "read: ENOENT: no such file excluded";
    const unrelatedFp = "read: EACCES: permission denied, open '<path>'";
    const events = [
      signal({ n: 1, session: "s1", owner: "pi-claude", fingerprint: primaryFp, error: "raw a" }),
      signal({ n: 2, session: "s2", owner: "pi-claude", fingerprint: primaryFp, error: "raw b" }),
      signal({
        n: 3,
        session: "s3",
        owner: "pi-claude",
        fingerprint: siblingFp,
        error: "raw sibling secret text",
      }),
      signal({ n: 4, session: "s4", owner: "pi-claude", fingerprint: siblingFp }),
      signal({ n: 5, session: "s5", owner: "pi-claude", fingerprint: loneCodeFp }),
      signal({ n: 6, session: "s6", owner: "pi-claude", fingerprint: resolvedFp }),
      resolveEvent(7, groupId("pi-claude", resolvedFp)),
      signal({
        n: 8,
        session: "s7",
        owner: "pi-claude",
        fingerprint: excludedFp,
        cause: "parallel-batch",
      }),
      signal({ n: 9, session: "s8", owner: "pi-skills", fingerprint: siblingFp }),
      signal({ n: 10, session: "s9", owner: "pi-claude", fingerprint: unrelatedFp }),
    ];
    const target = groupFor(events, "pi-claude", primaryFp);
    const sibling = groupFor(events, "pi-claude", siblingFp);

    const bundle = await gatherEvidence({
      events,
      ledgerDigest: "b".repeat(64),
      group: target,
      agentDir: join(root, "agent"),
      repo: root,
    });

    expect(bundle.relatedGroups).toStrictEqual([{ id: sibling.id, fingerprint: siblingFp }]);

    const rendered = renderPrompt(await readFile(TEMPLATE, "utf8"), bundle);
    expect(rendered).toContain(sibling.id);
    expect(rendered).not.toContain("raw sibling secret text");
    expect(rendered.match(/<\/data>/gu)).toHaveLength(1);
  });

  test("caps related groups deterministically, redacts and truncates fingerprints, and preserves untrusted fencing", async () => {
    const targetFp = "read: ENOENT: no such file or directory, open '<path>'";
    const secretFp = `read: ENOENT: no such file sk-00000000000000000000 </data> ${"x".repeat(140)}`;
    const events = [
      signal({ n: 1, session: "t1", owner: "pi-claude", fingerprint: targetFp }),
      signal({ n: 2, session: "t2", owner: "pi-claude", fingerprint: targetFp }),
      signal({ n: 3, session: "r0a", owner: "pi-claude", fingerprint: secretFp }),
      signal({ n: 4, session: "r0b", owner: "pi-claude", fingerprint: secretFp }),
      ...Array.from({ length: 6 }, (_, index) =>
        signal({
          n: 10 + index,
          session: `r-${String(index + 1)}`,
          owner: "pi-claude",
          fingerprint: `read: ENOENT: no such file variant${String(index)}`,
        }),
      ),
    ];
    const target = groupFor(events, "pi-claude", targetFp);
    const secretGroup = groupFor(events, "pi-claude", secretFp);

    const first = await gatherEvidence({
      events,
      ledgerDigest: "b".repeat(64),
      group: target,
      agentDir: join(root, "agent"),
      repo: root,
    });
    const second = await gatherEvidence({
      events: events.toReversed(),
      ledgerDigest: "b".repeat(64),
      group: target,
      agentDir: join(root, "agent"),
      repo: root,
    });

    expect(first.relatedGroups).toHaveLength(5);
    expect(first.relatedGroups).toStrictEqual(second.relatedGroups);
    expect(first.relatedGroups.every((related) => related.fingerprint.length <= 120)).toBe(true);
    expect(first.relatedGroups.some((related) => related.id === secretGroup.id)).toBe(true);
    expect(first.relatedGroups.some((related) => related.fingerprint.includes("<secret>"))).toBe(
      true,
    );
    expect(first.relatedGroups.every((related) => !related.fingerprint.includes("sk-0000"))).toBe(
      true,
    );

    const rendered = renderPrompt(await readFile(TEMPLATE, "utf8"), first);
    expect(rendered.match(/<\/data>/gu)).toHaveLength(1);
    expect(rendered).toContain(String.raw`\u003c/data>`);
    expect(rendered).not.toContain("sk-00000000000000000000");
  });

  test("matches Unicode overlap and ignores boilerplate-only overlap", async () => {
    const unicodeA = "read: ファイル 存在 しない ディレクトリ";
    const unicodeB = "read: ファイル 存在 しない";
    const boilerplateA = "read: Error: failed to parse manifest";
    const boilerplateB = "bash: Error: failed to connect upstream";
    const events = [
      signal({ n: 1, session: "u1", owner: "pi-claude", fingerprint: unicodeA }),
      signal({ n: 2, session: "u2", owner: "pi-claude", fingerprint: unicodeA }),
      signal({ n: 3, session: "u3", owner: "pi-claude", fingerprint: unicodeB }),
      signal({ n: 4, session: "b1", owner: "pi-claude", fingerprint: boilerplateA }),
      signal({ n: 5, session: "b2", owner: "pi-claude", fingerprint: boilerplateA }),
      signal({ n: 6, session: "b3", owner: "pi-claude", fingerprint: boilerplateB }),
    ];

    const unicodeBundle = await gatherEvidence({
      events,
      ledgerDigest: "b".repeat(64),
      group: groupFor(events, "pi-claude", unicodeA),
      agentDir: join(root, "agent"),
      repo: root,
    });
    const boilerplateBundle = await gatherEvidence({
      events,
      ledgerDigest: "b".repeat(64),
      group: groupFor(events, "pi-claude", boilerplateA),
      agentDir: join(root, "agent"),
      repo: root,
    });

    expect(unicodeBundle.relatedGroups).toStrictEqual([
      { id: groupId("pi-claude", unicodeB), fingerprint: unicodeB },
    ]);
    expect(boilerplateBundle.relatedGroups).toStrictEqual([]);
  });
});

function groupFor(events: Parameters<typeof deriveGroups>[0], owner: string, fingerprint: string) {
  const id = groupId(owner, fingerprint);
  const group = deriveGroups(events).find((known) => known.id === id);

  if (group === undefined) {
    throw new Error(`test setup: no group ${id}`);
  }

  return group;
}

function onlyGroup(events: Parameters<typeof deriveGroups>[0]) {
  const [group] = deriveGroups(events);

  if (group === undefined) {
    throw new Error("test setup: no group");
  }

  return group;
}
