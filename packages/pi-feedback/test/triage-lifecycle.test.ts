import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { Hegel } from "@hegeldev/hegel";
import { integers } from "@hegeldev/hegel/generators";
import { describe, expect, test, vi } from "vitest";
import { propertySettings } from "../../../test-support/hegel-settings.ts";
import { ledgerPath } from "../ledger.ts";
import { syncTriage } from "../triage-sync.ts";
import triagePipeline from "./fixtures/triage-pipeline.ts";

const INSTALL_CASES = 12;
const installSettings = propertySettings(INSTALL_CASES);
const installCases = Math.min(installSettings.testCases ?? INSTALL_CASES, 100);
const scheduled = process.env.HEGEL_TEST_CASES !== undefined;

function useRealPiOnScheduledRun(env: NodeJS.ProcessEnv): void {
  if (scheduled) {
    Reflect.deleteProperty(env, "FEEDBACK_TEST_PI_FILE");
  }
}

function tracePath(output: string): string {
  return /^Trace: (?<trace>.+)$/mu.exec(output)?.groups?.trace ?? "";
}

describe("triage workspace lifecycle, offline", () => {
  const {
    state,
    triage,
    startWaitingRun,
    terminate,
    leftovers,
    ghCalls,
    running,
    modelPid,
    present,
    git,
    fix,
    notOursCall,
    timeout,
  } = triagePipeline("synthetic");

  test("a worktree that can't be added leaves no worktree, branch or temp dir", async () => {
    git(state.repo, "remote", "set-url", "origin", join(state.root, "missing.git"));
    git(state.repo, "update-ref", "-d", "refs/remotes/origin/main");

    await expect(triage([[fix]])).rejects.toThrow(/git worktree add/u);
    await expect(leftovers()).resolves.toStrictEqual({ worktrees: 1, branches: "", temps: [] });
  });

  test("an installed copy without git is refused before a trace or workspace exists", async () => {
    const before = await readFile(state.ledger, "utf8");
    await rm(join(state.repo, ".git"), { recursive: true });

    await expect(triage([[fix]])).rejects.toThrow(/^Triage needs a git checkout/u);
    expect(state.output).toBe("");
    await expect(present(join(dirname(state.ledger), "triage"))).resolves.toBe(false);
    const temps = await readdir(state.scratch);
    expect(temps.filter((name) => name.startsWith("pi-feedback-triage-"))).toStrictEqual([]);
    await expect(readFile(state.ledger, "utf8")).resolves.toBe(before);
  });

  test(
    "a failed dependency install leaves a diagnostic trace and no workspace",
    async () => {
      const before = await readFile(state.ledger, "utf8");
      await new Hegel(async (tc) => {
        const code = tc.draw(integers({ minValue: 1, maxValue: 255 }), "npm exit status");
        await writeFile(state.ledger, before);
        state.env.FEEDBACK_TEST_INSTALL_EXIT = String(code);

        await expect(triage([[notOursCall]])).rejects.toThrow(
          `npm ci failed (exit ${String(code)})`,
        );
        const trace = tracePath(state.output);
        expect(trace).not.toBe("");
        await expect(readdir(trace)).resolves.toStrictEqual(["install.log"]);
        const log = await readFile(join(trace, "install.log"), "utf8");
        expect(log).toContain("fixture install failed after creating node_modules");
        expect(log).toContain(`exit ${String(code)}\n`);
        await expect(readFile(state.ledger, "utf8")).resolves.toBe(before);
        await expect(leftovers()).resolves.toStrictEqual({ worktrees: 1, branches: "", temps: [] });
        await expect(present(join(dirname(state.ledger), "triage.lock"))).resolves.toBe(false);
      })
        .settings({ ...installSettings, testCases: installCases })
        .run();
    },
    timeout,
  );

  test(
    "a run killed with SIGKILL leaves its workspace, and the next run removes it and proceeds",
    async () => {
      await terminate(await startWaitingRun(state.ledger, state.agentDir), "SIGKILL");
      const left = await leftovers();
      expect(left.worktrees).toBe(2);
      expect(left.branches).toMatch(/^feedback-triage\/[0-9a-f]{12}-[0-9a-f]{8}\n$/u);
      expect(left.temps).toHaveLength(1);

      const row = await triage([[notOursCall]]);

      expect(row).toMatchObject({ outcome: "recorded" });
      expect(state.output).toMatch(/Took over the triage lock from pi-feedback triage, pid \d+/u);
      expect(state.output).toContain(
        `removed worktree ${join(state.scratch, String(left.temps[0]))}`,
      );
      expect(state.output).toContain(`branch ${left.branches.trim()}`);
      await expect(leftovers()).resolves.toStrictEqual({ worktrees: 1, branches: "", temps: [] });
      await expect(present(join(dirname(state.ledger), "triage.lock"))).resolves.toBe(false);
    },
    timeout,
  );

  test(
    "a run stopped with SIGTERM stops its model and removes its worktree, branch, temp dir and lock",
    async () => {
      useRealPiOnScheduledRun(state.env);
      const child = await startWaitingRun(state.ledger, state.agentDir);
      const model = modelPid();
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;

      await expect(leftovers()).resolves.toStrictEqual({ worktrees: 1, branches: "", temps: [] });
      await expect(present(join(dirname(state.ledger), "triage.lock"))).resolves.toBe(false);
      await expect(present(join(dirname(state.ledger), "triage"))).resolves.toBe(true);
      await vi.waitFor(() => {
        expect(running(model)).toBe(false);
      });
    },
    timeout,
  );

  test(
    "a second run or sync while one holds the lock is refused and changes nothing",
    async () => {
      const child = await startWaitingRun(state.ledger, state.agentDir);
      const before = { ledger: await readFile(state.ledger, "utf8"), left: await leftovers() };
      const busy = new RegExp(
        `Another triage command is running: pi-feedback triage, pid ${String(child.pid)}, started \\d{4}-`,
        "u",
      );

      await expect(triage([[fix]])).rejects.toThrow(busy);
      await expect(
        syncTriage({ ledger: state.ledger, cwd: state.repo, env: state.env, out: () => undefined }),
      ).rejects.toThrow(busy);
      await expect(readFile(state.ledger, "utf8")).resolves.toBe(before.ledger);
      await expect(leftovers()).resolves.toStrictEqual(before.left);
      await expect(ghCalls()).resolves.toStrictEqual([]);
    },
    timeout,
  );

  test(
    "a lock left by a dead process is taken over and released",
    async () => {
      const dead = spawnSync("true").pid;
      const lock = join(dirname(state.ledger), "triage.lock");
      const startedAt = "2026-11-25T00:00:00.000Z";
      await writeFile(
        lock,
        `${JSON.stringify({ pid: dead, host: hostname(), startedAt, command: "sync" })}\n`,
      );

      await expect(triage([[notOursCall]])).resolves.toMatchObject({ outcome: "recorded" });
      expect(state.output).toContain(
        `Took over the triage lock from pi-feedback triage sync, pid ${String(dead)}, started ${startedAt}, which has ended.`,
      );
      await expect(present(lock)).resolves.toBe(false);
    },
    timeout,
  );

  test(
    "a sweep leaves a live run recorded under another ledger alone",
    async () => {
      const otherAgent = join(state.root, "other-agent");
      const otherLedger = ledgerPath(otherAgent);
      await mkdir(dirname(otherLedger), { recursive: true });
      await writeFile(otherLedger, await readFile(state.ledger, "utf8"));
      await startWaitingRun(otherLedger, otherAgent);
      const before = await leftovers();
      expect(before.worktrees).toBe(2);

      await expect(triage([[notOursCall]])).resolves.toMatchObject({ outcome: "recorded" });
      expect(state.output).not.toContain("Swept");
      await expect(leftovers()).resolves.toStrictEqual(before);
    },
    timeout,
  );

  test(
    "a workspace record whose worktree or branch is already gone is removed without error",
    async () => {
      const gone = join(dirname(state.ledger), "triage", "gone-run");
      const cleared = join(dirname(state.ledger), "triage", "cleared-run");
      const clearedTemp = join(state.scratch, "pi-feedback-triage-cleared");
      await mkdir(gone, { recursive: true });
      await mkdir(cleared, { recursive: true });
      await writeFile(
        join(gone, "workspace.json"),
        JSON.stringify({
          repo: state.repo,
          worktree: join(state.scratch, "pi-feedback-triage-gone", "triage-x"),
          branch: "feedback-triage/x-gone0000",
        }),
      );
      git(
        state.repo,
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
          repo: state.repo,
          worktree: join(clearedTemp, "triage-y"),
          branch: "feedback-triage/y-cleared0",
        }),
      );

      await expect(triage([[notOursCall]])).resolves.toMatchObject({ outcome: "recorded" });
      expect(state.output).toContain(
        "Swept run gone-run: its worktree, branch and temp dir were already gone.",
      );
      expect(state.output).toContain("branch feedback-triage/y-cleared0");
      await expect(present(join(gone, "workspace.json"))).resolves.toBe(false);
      await expect(present(join(cleared, "workspace.json"))).resolves.toBe(false);
      await expect(leftovers()).resolves.toStrictEqual({ worktrees: 1, branches: "", temps: [] });
      expect(git(state.repo, "worktree", "list", "--porcelain")).not.toContain("cleared");
    },
    timeout,
  );
});
