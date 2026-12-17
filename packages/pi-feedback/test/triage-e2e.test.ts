import { execFileSync, spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { errnoCode } from "../../shared/errno.ts";
import { ledgerPath, readLedger } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { runTriage } from "../triage-run.ts";
import { selectCandidate } from "../triage-select.ts";
import { syncTriage } from "../triage-sync.ts";
import { signal } from "./events.ts";

const fixture = fileURLToPath(new URL("fixtures/scripted-model.ts", import.meta.url));
const runner = fileURLToPath(new URL("fixtures/run-triage.ts", import.meta.url));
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

async function waitForFile(file: string, tries = 600): Promise<string> {
  const text = await readFile(file, "utf8").catch(() => "");

  if (text !== "") {
    return text;
  }

  if (tries === 0) {
    throw new Error(`${file} never appeared`);
  }

  await new Promise((resolve) => {
    setTimeout(resolve, 100);
  });

  return waitForFile(file, tries - 1);
}

function killPid(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (errnoCode(error) !== "ESRCH") {
      throw error;
    }
  }
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return errnoCode(error) !== "ESRCH";
  }
}

async function present(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

const notOursCall = {
  name: "triage_verdict",
  arguments: { decision: "not-ours", belongsTo: "pi-core", reason: "Pi's read tool" },
};
const LONG = 60_000;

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
  const children: Array<ChildProcess> = [];
  const orphans: Array<number> = [];

  async function startWaitingRun(runLedger: string, runAgentDir: string) {
    const marker = join(root, `wait-${String(children.length)}.pid`);
    const script = join(root, `script-wait-${String(children.length)}.json`);
    await writeFile(script, "[]");
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", runner, runLedger, runAgentDir, repo, piCli, MODEL],
      {
        env: { ...env, TMPDIR: scratch, PI_FEEDBACK_SCRIPT: script, PI_FEEDBACK_WAIT: marker },
        stdio: "ignore",
      },
    );
    children.push(child);
    const piPid = Number(await waitForFile(marker));
    orphans.push(piPid);

    return child;
  }

  async function terminate(child: ChildProcess, kill: NodeJS.Signals = "SIGTERM"): Promise<void> {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill(kill);
      await exited;
    }

    for (const pid of orphans) {
      killPid(pid);
    }
  }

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
    await Promise.all(children.splice(0).map(async (child) => terminate(child)));

    for (const pid of orphans.splice(0)) {
      killPid(pid);
    }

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
  test(
    "a run killed with SIGKILL leaves its workspace, and the next run removes it and proceeds",
    async () => {
      await terminate(await startWaitingRun(ledger, agentDir), "SIGKILL");
      const left = await leftovers();
      expect(left.worktrees).toBe(2);
      expect(left.branches).toMatch(/^feedback-triage\/[0-9a-f]{12}-[0-9a-f]{8}\n$/u);
      expect(left.temps).toHaveLength(1);

      const row = await triage([[notOursCall]]);

      expect(row).toMatchObject({ outcome: "recorded" });
      expect(output).toMatch(/Took over the triage lock from pi-feedback triage, pid \d+/u);
      expect(output).toContain(`removed worktree ${join(scratch, String(left.temps[0]))}`);
      expect(output).toContain(`branch ${left.branches.trim()}`);
      await expect(leftovers()).resolves.toStrictEqual({ worktrees: 1, branches: "", temps: [] });
      await expect(present(join(dirname(ledger), "triage.lock"))).resolves.toBe(false);
    },
    LONG,
  );

  test(
    "a run stopped with SIGTERM stops its model and removes its worktree, branch, temp dir and lock",
    async () => {
      const child = await startWaitingRun(ledger, agentDir);
      const model = Number(orphans.at(-1));
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;

      await expect(leftovers()).resolves.toStrictEqual({ worktrees: 1, branches: "", temps: [] });
      await expect(present(join(dirname(ledger), "triage.lock"))).resolves.toBe(false);
      await expect(present(join(dirname(ledger), "triage"))).resolves.toBe(true);
      await vi.waitFor(() => {
        expect(running(model)).toBe(false);
      });
    },
    LONG,
  );

  test(
    "a second run or sync while one holds the lock is refused and changes nothing",
    async () => {
      const child = await startWaitingRun(ledger, agentDir);
      const before = { ledger: await readFile(ledger, "utf8"), left: await leftovers() };
      const busy = new RegExp(
        `Another triage command is running: pi-feedback triage, pid ${String(child.pid)}, started \\d{4}-`,
        "u",
      );

      await expect(triage([[fix]])).rejects.toThrow(busy);
      await expect(syncTriage({ ledger, cwd: repo, env, out: () => undefined })).rejects.toThrow(
        busy,
      );
      await expect(readFile(ledger, "utf8")).resolves.toBe(before.ledger);
      await expect(leftovers()).resolves.toStrictEqual(before.left);
      await expect(ghCalls()).resolves.toStrictEqual([]);
    },
    LONG,
  );

  test(
    "a lock left by a dead process is taken over and released",
    async () => {
      const dead = spawnSync("true").pid;
      const lock = join(dirname(ledger), "triage.lock");
      const startedAt = "2026-11-25T00:00:00.000Z";
      await writeFile(
        lock,
        `${JSON.stringify({ pid: dead, host: hostname(), startedAt, command: "sync" })}\n`,
      );

      await expect(triage([[notOursCall]])).resolves.toMatchObject({ outcome: "recorded" });
      expect(output).toContain(
        `Took over the triage lock from pi-feedback triage sync, pid ${String(dead)}, started ${startedAt}, which has ended.`,
      );
      await expect(present(lock)).resolves.toBe(false);
    },
    LONG,
  );

  test(
    "a sweep leaves a live run recorded under another ledger alone",
    async () => {
      const otherAgent = join(root, "other-agent");
      const otherLedger = ledgerPath(otherAgent);
      await mkdir(dirname(otherLedger), { recursive: true });
      await writeFile(otherLedger, await readFile(ledger, "utf8"));
      await startWaitingRun(otherLedger, otherAgent);
      const before = await leftovers();
      expect(before.worktrees).toBe(2);

      await expect(triage([[notOursCall]])).resolves.toMatchObject({ outcome: "recorded" });
      expect(output).not.toContain("Swept");
      await expect(leftovers()).resolves.toStrictEqual(before);
    },
    LONG,
  );

  test(
    "a workspace record whose worktree or branch is already gone is removed without error",
    async () => {
      const gone = join(dirname(ledger), "triage", "gone-run");
      const cleared = join(dirname(ledger), "triage", "cleared-run");
      const clearedTemp = join(scratch, "pi-feedback-triage-cleared");
      await mkdir(gone, { recursive: true });
      await mkdir(cleared, { recursive: true });
      await writeFile(
        join(gone, "workspace.json"),
        JSON.stringify({
          repo,
          worktree: join(scratch, "pi-feedback-triage-gone", "triage-x"),
          branch: "feedback-triage/x-gone0000",
        }),
      );
      git(
        repo,
        "worktree",
        "add",
        "-q",
        "-b",
        "feedback-triage/y-cleared0",
        join(clearedTemp, "triage-y"),
      );
      await rm(clearedTemp, { recursive: true, force: true });
      await writeFile(
        join(cleared, "workspace.json"),
        JSON.stringify({
          repo,
          worktree: join(clearedTemp, "triage-y"),
          branch: "feedback-triage/y-cleared0",
        }),
      );

      await expect(triage([[notOursCall]])).resolves.toMatchObject({ outcome: "recorded" });
      expect(output).toContain(
        "Swept run gone-run: its worktree, branch and temp dir were already gone.",
      );
      expect(output).toContain("branch feedback-triage/y-cleared0");
      await expect(present(join(gone, "workspace.json"))).resolves.toBe(false);
      await expect(present(join(cleared, "workspace.json"))).resolves.toBe(false);
      await expect(leftovers()).resolves.toStrictEqual({ worktrees: 1, branches: "", temps: [] });
      expect(git(repo, "worktree", "list", "--porcelain")).not.toContain("cleared");
    },
    LONG,
  );
});
