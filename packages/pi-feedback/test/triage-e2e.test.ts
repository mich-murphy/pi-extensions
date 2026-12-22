import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { readLedger } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { selectCandidate } from "../triage-select.ts";
import { syncTriage } from "../triage-sync.ts";
import { signal } from "./events.ts";
import triagePipeline from "./fixtures/triage-pipeline.ts";

const MERGE = "0123456789abcdef0123456789abcdef01234567";

async function displaceAfter(after: string, lock: string) {
  const exec = await import("../triage-exec.ts");
  const actions: Array<string> = [];
  const { run } = exec;
  const spy = vi.spyOn(exec, "run").mockImplementation(async (command, args, options) => {
    const action = `${command} ${args[0]}`;
    if (["git commit", "git push", "gh pr"].includes(action)) {
      actions.push(action);
    }
    const result = await run(command, args, options);
    if (action === after && result.code === 0) {
      await writeFile(lock, "replacement");
    }
    return result;
  });
  onTestFinished(() => {
    spy.mockRestore();
  });
  return actions;
}

describe("triage pipeline, offline", () => {
  const { state, triage, leftovers, ghCalls, git, fixture, model, prUrl, fix, timeout } =
    triagePipeline();

  test("a step that fails after the worktree opens still removes it, its branch and temp dir", async () => {
    state.env.FAKE_GH_CREATE_FAILS = "1";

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
      pr: prUrl,
      model,
      verdict: fix.arguments,
      extensions: [
        fixture,
        expect.stringMatching(/\/triage-[^/]+\/packages\/pi-feedback\/index\.ts$/u),
      ],
    });
    expect(row?.promptVersion).toMatch(/^[0-9a-f]{16}$/u);
    expect(row?.usage?.totalTokens).toBeGreaterThan(0);
    const trace = String(row?.trace);
    const files = await readdir(trace);
    expect(files.toSorted()).toStrictEqual([
      "events.jsonl",
      "gates.log",
      "install.log",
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
      state.remote,
      "for-each-ref",
      "--format=%(refname:short)",
      "refs/heads/feedback-triage",
    ).trim();
    expect(pushed).toMatch(/^feedback-triage\/[0-9a-f]{12}-[0-9a-f]{8}$/u);
    expect(git(state.remote, "log", "-1", "--format=%s", pushed)).toBe(
      "fix(claude): cover the failure\n",
    );
    await expect(ghCalls()).resolves.toStrictEqual([
      expect.stringMatching(
        /^pr create --base main --head feedback-triage\/[0-9a-f]{12}-[0-9a-f]{8}$/u,
      ),
    ]);
    expect(git(state.repo, "worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(state.output).toContain(`Trace: ${trace}`);

    await writeFile(state.ghView, JSON.stringify({ state: "OPEN", mergeCommit: null }));
    const sync = { ledger: state.ledger, cwd: state.repo, env: state.env, out: () => undefined };
    await expect(syncTriage(sync)).resolves.toBe(0);
    await writeFile(state.ghView, JSON.stringify({ state: "MERGED", mergeCommit: { oid: MERGE } }));
    await expect(syncTriage(sync)).resolves.toBe(1);
    await expect(syncTriage(sync)).resolves.toBe(0);

    const { events } = await readLedger(state.ledger);
    expect(events.filter((event) => event.type === "resolve")).toMatchObject([
      { group: row?.group, commit: MERGE, layer: "test" },
    ]);
    expect(deriveGroups(events)[0]?.status).toBe("resolved");
  });

  test.each([
    ["npm run", []],
    ["git commit", ["git commit"]],
    ["git push", ["git commit", "git push"]],
    ["gh pr", ["git commit", "git push", "gh pr"]],
  ] as const)("a run displaced after %s stops before the next effect", async (after, expected) => {
    const lock = join(dirname(state.ledger), "triage.lock");
    const actions = await displaceAfter(after, lock);

    await expect(
      triage([[{ name: "write", arguments: { path: "fixed.txt", content: "fixed\n" } }], [fix]]),
    ).rejects.toThrow(/no longer owns/u);
    expect(actions).toStrictEqual(expected);
    const pushed = git(state.remote, "for-each-ref", "refs/heads/feedback-triage");
    expect(pushed !== "").toBe(actions.includes("git push"));
    await expect(ghCalls()).resolves.toHaveLength(Number(after === "gh pr"));
    expect(state.output.includes(prUrl)).toBe(after === "gh pr");
    const { events } = await readLedger(state.ledger);
    expect(events.some((event) => event.type === "triage")).toBe(false);
    await expect(readFile(lock, "utf8")).resolves.toBe("replacement");
  });

  test(
    "a run displaced while its PR opens lets it finish and reports it",
    async () => {
      const release = join(state.root, "release-gh");
      state.env.FAKE_GH_WAIT = release;
      const aborted = vi.spyOn(AbortController.prototype, "abort");
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      onTestFinished(() => {
        vi.useRealTimers();
        aborted.mockRestore();
      });

      const refused = triage([
        [{ name: "write", arguments: { path: "fixed.txt", content: "fixed\n" } }],
        [fix],
      ]).catch((error: unknown) => error);
      try {
        await vi.waitFor(
          async () => {
            await expect(ghCalls()).resolves.toHaveLength(1);
          },
          { timeout: 30_000 },
        );
        await writeFile(join(dirname(state.ledger), "triage.lock"), "replacement");
        await vi.advanceTimersByTimeAsync(30_000);
        await vi.waitFor(
          () => {
            expect(aborted).toHaveBeenCalledWith(expect.objectContaining({ _tag: "TriageBusy" }));
          },
          { timeout: 10_000 },
        );
      } finally {
        await writeFile(release, "");
        await refused;
      }

      await expect(refused).resolves.toMatchObject({ _tag: "TriageBusy" });
      expect(state.output).toContain(prUrl);
    },
    timeout,
  );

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
    const { events } = await readLedger(state.ledger);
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
    const { events: ledgerEvents } = await readLedger(state.ledger);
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
    expect(
      git(state.remote, "for-each-ref", "--format=%(refname:short)", "refs/heads").trim(),
    ).toBe("main");
    await expect(ghCalls()).resolves.toStrictEqual([]);
  });

  test("a dry run checks and commits a fix but stops before pushing", async () => {
    const row = await triage(
      [[{ name: "write", arguments: { path: "fixed.txt", content: "fixed\n" } }], [fix]],
      true,
    );

    expect(row).toMatchObject({ outcome: "dry-run", verdict: fix.arguments });
    expect(
      git(state.remote, "for-each-ref", "--format=%(refname:short)", "refs/heads").trim(),
    ).toBe("main");
    await expect(ghCalls()).resolves.toStrictEqual([]);
  });
  test("an installed package's group gets an upstream issue file and nothing is filed", async () => {
    const owner = "@gotgenes/pi-subagents";
    const fingerprint = "get_subagent_result: No run with id <id>";
    await writeFile(
      state.ledger,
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
