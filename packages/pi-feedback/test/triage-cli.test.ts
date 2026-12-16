import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runCli } from "../commands.ts";
import { groupId } from "../fingerprint.ts";
import type { Triage } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { gatherEvidence } from "../triage-evidence.ts";
import { signal } from "./events.ts";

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
});

function onlyGroup(events: Parameters<typeof deriveGroups>[0]) {
  const [group] = deriveGroups(events);

  if (group === undefined) {
    throw new Error("test setup: no group");
  }

  return group;
}
