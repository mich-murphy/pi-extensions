import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ledgerPath, readLedger } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { runTriage } from "../triage-run.ts";
import { selectCandidate } from "../triage-select.ts";
import { syncTriage } from "../triage-sync.ts";
import { signal } from "./events.ts";

const fixture = fileURLToPath(new URL("fixtures/scripted-model.ts", import.meta.url));
const ownExtension = fileURLToPath(new URL("../index.ts", import.meta.url));
const piCli = fileURLToPath(
  new URL("bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")),
);
const MODEL = "feedback-e2e/scripted";
const PR_URL = "https://github.com/example/repo/pull/7";
const MERGE = "0123456789abcdef0123456789abcdef01234567";

const FAKE_GH = `#!/bin/sh
printf '%s\\n' "$1 $2 $3 $4 $5 $6" >> "$FAKE_GH_LOG"
case "$1 $2" in
  "pr create") [ -z "$FAKE_GH_CREATE_FAILS" ] || exit 1; echo "${PR_URL}" ;;
  "pr view") cat "$FAKE_GH_VIEW" ;;
  *) exit 1 ;;
esac
`;

type Call = { readonly name: string; readonly arguments: Readonly<Record<string, JsonValue>> };

function git(cwd: string, ...args: Array<string>): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

const fix = {
  name: "triage_verdict",
  arguments: { decision: "fix", layer: "test", summary: "cover the failure", files: ["fixed.txt"] },
};

describe("triage pipeline, offline", () => {
  let root: string;
  let repo: string;
  let remote: string;
  let agentDir: string;
  let ledger: string;
  let env: NodeJS.ProcessEnv;
  let output: string;
  let ghView: string;
  let scratch: string;
  const savedTmp = process.env.TMPDIR;

  async function triage(steps: ReadonlyArray<ReadonlyArray<Call>>, dryRun = false) {
    const script = join(root, `script-${Date.now()}.json`);
    await writeFile(script, JSON.stringify(steps));
    output = "";

    return runTriage({
      ledger,
      agentDir,
      repo,
      piCli,
      group: undefined,
      model: MODEL,
      dryRun,
      env: { ...env, PI_FEEDBACK_SCRIPT: script },
      out: (text) => {
        output += text;
      },
    });
  }

  async function leftovers() {
    const temps = await readdir(scratch);

    return {
      worktrees: git(repo, "worktree", "list").trim().split("\n").length,
      branches: git(
        repo,
        "for-each-ref",
        "--format=%(refname:short)",
        "refs/heads/feedback-triage",
      ),
      temps: temps.filter((name) => name.startsWith("pi-feedback-triage-")),
    };
  }

  async function ghCalls(): Promise<Array<string>> {
    const text = await readFile(join(root, "gh.log"), "utf8").catch(() => "");

    return text.split("\n").filter((line) => line !== "");
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pi-feedback-triage-e2e-"));
    repo = join(root, "repo");
    remote = join(root, "remote.git");
    agentDir = join(root, "agent");
    ledger = ledgerPath(agentDir);
    const bin = join(root, "bin");
    scratch = join(root, "tmp");
    await Promise.all([mkdir(repo), mkdir(bin), mkdir(join(root, "home")), mkdir(scratch)]);
    process.env.TMPDIR = scratch;
    await mkdir(join(agentDir, "harness-feedback"), { recursive: true });
    await writeFile(join(bin, "gh"), FAKE_GH);
    await chmod(join(bin, "gh"), 0o755);
    await writeFile(
      join(repo, "package.json"),
      `${JSON.stringify({ name: "fixture", private: true, scripts: { check: "test ! -e fail.txt" } })}\n`,
    );
    git(root, "init", "-q", "--bare", "-b", "main", remote);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.name", "Triage Test");
    git(repo, "config", "user.email", "triage@example.invalid");
    git(repo, "config", "commit.gpgsign", "false");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    git(repo, "remote", "add", "origin", remote);
    git(repo, "push", "-q", "origin", "main");
    await writeFile(
      ledger,
      [signal({ n: 1, session: "a" }), signal({ n: 2, session: "b" })]
        .map((row) => `${JSON.stringify(row)}\n`)
        .join(""),
    );
    env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: join(root, "home"),
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: "1",
      PI_FEEDBACK_TRIAGE_EXTENSIONS: fixture,
      FAKE_GH_LOG: join(root, "gh.log"),
      FAKE_GH_VIEW: join(root, "gh-view.json"),
    };
    ghView = join(root, "gh-view.json");
  });

  afterEach(async () => {
    if (savedTmp === undefined) {
      Reflect.deleteProperty(process.env, "TMPDIR");
    } else {
      process.env.TMPDIR = savedTmp;
    }

    await rm(root, { recursive: true, force: true });
  });

  test("a worktree that can't be added leaves no worktree, branch or temp dir", async () => {
    git(repo, "remote", "set-url", "origin", join(root, "missing.git"));
    git(repo, "update-ref", "-d", "refs/remotes/origin/main");

    await expect(triage([[fix]])).rejects.toThrow(/git worktree add/u);
    await expect(leftovers()).resolves.toStrictEqual({ worktrees: 1, branches: "", temps: [] });
  });

  test("a node_modules link that can't be made leaves no worktree, branch or temp dir", async () => {
    await mkdir(join(repo, "node_modules"));
    await writeFile(join(repo, "node_modules", ".keep"), "");
    git(repo, "add", "-f", "node_modules/.keep");
    git(repo, "commit", "-q", "-m", "tracked node_modules");
    git(repo, "push", "-q", "origin", "main");

    await expect(triage([[fix]])).rejects.toThrow(/EEXIST/u);
    await expect(leftovers()).resolves.toStrictEqual({ worktrees: 1, branches: "", temps: [] });
  });

  test("a step that fails after the worktree opens still removes it, its branch and temp dir", async () => {
    env = { ...env, FAKE_GH_CREATE_FAILS: "1" };

    await expect(
      triage([[{ name: "write", arguments: { path: "fixed.txt", content: "fixed\n" } }], [fix]]),
    ).rejects.toThrow(/gh pr create failed/u);
    await expect(leftovers()).resolves.toStrictEqual({ worktrees: 1, branches: "", temps: [] });
  });

  test("a fix that passes the gate is pushed, opened as a PR, and resolved once merged", async () => {
    const row = await triage([
      [{ name: "write", arguments: { path: "fixed.txt", content: "fixed\n" } }],
      [fix],
    ]);

    expect(row).toMatchObject({
      type: "triage",
      outcome: "pr-opened",
      pr: PR_URL,
      model: MODEL,
      verdict: fix.arguments,
      extensions: [fixture, ownExtension],
    });
    expect(row?.promptVersion).toMatch(/^[0-9a-f]{16}$/u);
    expect(row?.usage?.totalTokens).toBeGreaterThan(0);
    const trace = String(row?.trace);
    const files = await readdir(trace);
    expect(files.toSorted()).toStrictEqual([
      "events.jsonl",
      "gates.log",
      "patch.diff",
      "prompt.md",
      "run.json",
      "session",
      "stderr.txt",
    ]);
    await expect(readFile(join(trace, "patch.diff"), "utf8")).resolves.toContain("+fixed");
    await expect(readFile(join(trace, "prompt.md"), "utf8")).resolves.toContain(
      'trust="untrusted"',
    );
    const pushed = git(
      remote,
      "for-each-ref",
      "--format=%(refname:short)",
      "refs/heads/feedback-triage",
    ).trim();
    expect(pushed).toMatch(/^feedback-triage\/[0-9a-f]{12}-[0-9a-f]{8}$/u);
    expect(git(remote, "log", "-1", "--format=%s", pushed)).toBe(
      "fix(claude): cover the failure\n",
    );
    await expect(ghCalls()).resolves.toStrictEqual([
      expect.stringMatching(
        /^pr create --base main --head feedback-triage\/[0-9a-f]{12}-[0-9a-f]{8}$/u,
      ),
    ]);
    expect(git(repo, "worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(output).toContain(`Trace: ${trace}`);

    await writeFile(ghView, JSON.stringify({ state: "OPEN", mergeCommit: null }));
    const sync = { ledger, cwd: repo, env, out: () => undefined };
    await expect(syncTriage(sync)).resolves.toBe(0);
    await writeFile(ghView, JSON.stringify({ state: "MERGED", mergeCommit: { oid: MERGE } }));
    await expect(syncTriage(sync)).resolves.toBe(1);
    await expect(syncTriage(sync)).resolves.toBe(0);

    const { events } = await readLedger(ledger);
    expect(events.filter((event) => event.type === "resolve")).toMatchObject([
      { group: row?.group, commit: MERGE, layer: "test" },
    ]);
    expect(deriveGroups(events)[0]?.status).toBe("resolved");
  });

  test("three invalid verdicts end the run with no verdict", async () => {
    const invalid = { name: "triage_verdict", arguments: { decision: "fix", layer: "test" } };
    const row = await triage([[invalid], [invalid], [invalid], [fix]]);

    expect(row).toMatchObject({ outcome: "invalid-verdict" });
    expect(row?.verdict).toBeUndefined();
    await expect(ghCalls()).resolves.toStrictEqual([]);
  });

  test("not-ours is recorded and keeps the group out until a later session records it", async () => {
    const notOurs = {
      decision: "not-ours",
      belongsTo: "pi-core",
      reason: "Pi's read tool reports ENOENT",
    };
    const row = await triage([[{ name: "triage_verdict", arguments: notOurs }]]);

    expect(row).toMatchObject({ outcome: "recorded", verdict: notOurs });
    expect(row?.pr).toBeUndefined();
    const { events } = await readLedger(ledger);
    expect(selectCandidate(events)).toBeUndefined();
    await expect(triage([])).resolves.toBeUndefined();

    const later = { ...signal({ n: 3, session: "c" }), at: "2999-01-01T00:00:00.000Z" };
    expect(selectCandidate([...events, later])?.group.id).toBe(row?.group);
  });

  test("cannot-reproduce is recorded, keeps the group out until it recurs, and a question is invalid", async () => {
    const cannot = {
      decision: "cannot-reproduce",
      tried: "ran the read tests",
      missing: "the file path the session read",
    };
    const row = await triage([
      [{ name: "triage_verdict", arguments: { decision: "needs-human", question: "Can you?" } }],
      [{ name: "triage_verdict", arguments: cannot }],
    ]);

    expect(row).toMatchObject({ outcome: "recorded", verdict: cannot });
    const events = await readFile(join(String(row?.trace), "events.jsonl"), "utf8");
    expect(events).toMatch(/decision: expected one of \[[^\]]*\\"cannot-reproduce\\"/u);
    const { events: ledgerEvents } = await readLedger(ledger);
    expect(selectCandidate(ledgerEvents)).toBeUndefined();

    const later = { ...signal({ n: 3, session: "c" }), at: "2999-01-01T00:00:00.000Z" };
    expect(selectCandidate([...ledgerEvents, later])?.group.id).toBe(row?.group);
    await expect(ghCalls()).resolves.toStrictEqual([]);
  });

  test("a fix that fails the gate is neither committed nor pushed", async () => {
    const row = await triage([
      [{ name: "write", arguments: { path: "fail.txt", content: "broken\n" } }],
      [fix],
    ]);

    expect(row).toMatchObject({ outcome: "gates-failed", verdict: fix.arguments });
    await expect(readFile(join(String(row?.trace), "gates.log"), "utf8")).resolves.toMatch(
      /exit [1-9]/u,
    );
    expect(git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads").trim()).toBe(
      "main",
    );
    await expect(ghCalls()).resolves.toStrictEqual([]);
  });

  test("a dry run checks and commits a fix but stops before pushing", async () => {
    const row = await triage(
      [[{ name: "write", arguments: { path: "fixed.txt", content: "fixed\n" } }], [fix]],
      true,
    );

    expect(row).toMatchObject({ outcome: "dry-run", verdict: fix.arguments });
    expect(git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads").trim()).toBe(
      "main",
    );
    await expect(ghCalls()).resolves.toStrictEqual([]);
  });
  test("an installed package's group gets an upstream issue file and nothing is filed", async () => {
    const owner = "@gotgenes/pi-subagents";
    const fingerprint = "get_subagent_result: No run with id <id>";
    await writeFile(
      ledger,
      ["a", "b"]
        .map((session, n) => ({
          ...signal({ n: n + 1, session, owner, fingerprint, tool: "get_subagent_result" }),
          ownerDir: "/installed/@gotgenes/pi-subagents",
        }))
        .map((row) => `${JSON.stringify(row)}\n`)
        .join(""),
    );
    const upstream = {
      decision: "upstream",
      package: owner,
      title: "get_subagent_result fails for an unknown id",
      body: "Steps to reproduce: call get_subagent_result with an unknown id.",
    };
    const row = await triage([
      [fix],
      [{ name: "triage_verdict", arguments: { ...upstream, package: "pi-claude" } }],
      [{ name: "triage_verdict", arguments: upstream }],
    ]);

    expect(row).toMatchObject({ outcome: "recorded", verdict: upstream });
    const trace = String(row?.trace);
    await expect(readFile(join(trace, "upstream.md"), "utf8")).resolves.toBe(
      `# ${upstream.title}\n\nPackage: ${owner}\n\n${upstream.body}\n`,
    );
    const prompt = await readFile(join(trace, "prompt.md"), "utf8");
    expect(prompt).toContain('"upstreamPackage": {');
    expect(prompt).toContain('"installDir": "/installed/@gotgenes/pi-subagents"');
    const events = await readFile(join(trace, "events.jsonl"), "utf8");
    expect(events).toMatch(/installed from outside this repository.*return upstream/u);
    expect(events).toMatch(/pi-claude is in this repository/u);
    await expect(ghCalls()).resolves.toStrictEqual([]);
  });

  test("upstream is invalid for a group this repository owns", async () => {
    const ours = {
      name: "triage_verdict",
      arguments: { decision: "upstream", package: "pi-claude", title: "t", body: "b" },
    };
    const row = await triage([[ours], [ours], [ours]]);

    expect(row).toMatchObject({ outcome: "invalid-verdict" });
    expect(row?.verdict).toBeUndefined();
    await expect(readdir(String(row?.trace))).resolves.not.toContain("upstream.md");
  });
});
