import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { Hegel } from "@hegeldev/hegel";
import { integers } from "@hegeldev/hegel/generators";
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { propertySettings } from "../../../test-support/hegel-settings.ts";
import { readLedger } from "../ledger.ts";
import { signal } from "./events.ts";
import triagePipeline from "./fixtures/triage-pipeline.ts";

const WAITING_INSTALL = `import { writeFileSync } from "node:fs";
const marker = process.env.PI_FEEDBACK_WAIT;
process.on("SIGTERM", () => {
  writeFileSync(marker + ".stopped", "SIGTERM");
  process.exit(0);
});
writeFileSync(marker, String(process.pid));
setTimeout(() => process.exit(2), 20000);
`;

const cases = propertySettings(6);
const snapshotSettings = { ...cases, testCases: Math.min(cases.testCases ?? 6, 48) };
const clean = { worktrees: 1, branches: "", temps: [] };

function tracePath(output: string): string {
  return /^Trace: (?<trace>.+)$/mu.exec(output)?.groups?.trace ?? "";
}

function spendBudgetOn(prefix: string, line: string, advance: () => void): void {
  if (line.startsWith(prefix)) {
    advance();
  }
}

describe("triage preparation", () => {
  const { state, triage, leftovers, present, notOursCall, startWaitingRun, fix, git } =
    triagePipeline("synthetic");

  beforeEach(() => {
    state.env.FEEDBACK_TEST_VERDICT = JSON.stringify(notOursCall.arguments);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function restrictPath() {
    const bin = join(state.root, "bin");
    const gitBin = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    await symlink(gitBin, join(bin, "git"));
    await symlink(process.execPath, join(bin, "node"));
    state.env.PATH = `fixture-rust:${bin}:/usr/bin:/bin`;
  }

  async function wrapGit(script: string) {
    const bin = join(state.root, "bin");
    const gitBin = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    await writeFile(
      join(bin, "git"),
      `#!/bin/sh\n${script}\nexec ${JSON.stringify(gitBin)} "$@"\n`,
      { mode: 0o755 },
    );
  }

  async function addOwnerPackage() {
    const owner = join(state.repo, "packages", "pi-claude");
    await mkdir(owner, { recursive: true });
    await writeFile(join(owner, ".keep"), "");
    git(state.repo, "add", ".");
    git(state.repo, "commit", "-qm", "fixture owner");
    git(state.remote, "fetch", "-q", state.repo, "HEAD:refs/heads/main");
  }

  test("SIGTERM stops a pipe-holding install descendant before releasing the lock", async () => {
    const script = join(state.root, "waiting-install.mjs");
    await writeFile(script, WAITING_INSTALL);
    state.env.FEEDBACK_TEST_WAIT_IN_INSTALL = script;
    const child = await startWaitingRun(state.ledger, state.agentDir);
    const exited = once(child, "exit", { signal: AbortSignal.timeout(5000) });
    child.kill("SIGTERM");

    await expect(exited).resolves.toStrictEqual([1, null]);
    await expect(readFile(join(state.root, "wait-0.pid.stopped"), "utf8")).resolves.toBe("SIGTERM");
    await expect(leftovers()).resolves.toStrictEqual(clean);
    await expect(present(join(dirname(state.ledger), "triage.lock"))).resolves.toBe(false);
    const { events } = await readLedger(state.ledger);
    expect(events.map(({ type }) => type)).toStrictEqual(["signal", "signal"]);
  }, 10_000);

  test("the CLI handles SIGINT during owner history, cleans up and exits 130", async () => {
    await addOwnerPackage();
    const script = join(state.root, "git-log.mjs");
    await writeFile(script, WAITING_INSTALL);
    await wrapGit(
      `if [ "$1" = log ]; then exec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)}; fi`,
    );
    const child = await startWaitingRun(state.ledger, state.agentDir, true);
    const exited = once(child, "exit", { signal: AbortSignal.timeout(5000) });
    child.kill("SIGINT");

    await expect(exited).resolves.toStrictEqual([130, null]);
    await expect(readFile(join(state.root, "wait-0.pid.stopped"), "utf8")).resolves.toBe("SIGTERM");
    await expect(leftovers()).resolves.toStrictEqual(clean);
    await expect(present(join(dirname(state.ledger), "triage.lock"))).resolves.toBe(false);
  }, 10_000);

  test.each([
    [false, "recorded"],
    [true, "dry-run"],
  ] as const)("a non-fix verdict needs no gate tools (dry run: %s)", async (dryRun, outcome) => {
    await restrictPath();
    const row = await triage([], dryRun);

    expect(row).toMatchObject({
      outcome,
      verdict: notOursCall.arguments,
    });
    await expect(present(join(String(row?.trace), "gates.log"))).resolves.toBe(false);
    await expect(leftovers()).resolves.toStrictEqual(clean);
  });

  test("missing gate tools are a gates-failed outcome after a fix", async () => {
    await restrictPath();
    state.env.FEEDBACK_TEST_EDIT = "1";
    state.env.FEEDBACK_TEST_VERDICT = JSON.stringify(fix.arguments);

    const row = await triage([], true);
    expect(row).toMatchObject({ outcome: "gates-failed", verdict: fix.arguments });
    await expect(readFile(join(String(row?.trace), "gates.log"), "utf8")).resolves.toMatch(
      /Missing gate commands:.*\bprek\b.*\btlc\b/u,
    );
    await expect(leftovers()).resolves.toStrictEqual(clean);
  });

  test("fix checks can find npm binaries and Rust tools relative to the gateway", async () => {
    await restrictPath();
    state.env.FEEDBACK_TEST_GATE_TOOLS = "1";
    state.env.FEEDBACK_TEST_EDIT = "1";
    state.env.FEEDBACK_TEST_VERDICT = JSON.stringify(fix.arguments);

    const row = await triage([], true);
    const log = await readFile(join(String(row?.trace), "gates.log"), "utf8");
    expect(log).toContain("exit 0\n");
    expect(row).toMatchObject({
      outcome: "dry-run",
      verdict: fix.arguments,
    });
    await expect(leftovers()).resolves.toStrictEqual(clean);
  });

  test("a branch-probe error during cleanup leaves the record for the next sweep", async () => {
    await wrapGit('if [ "$1 $2 $3" = "rev-parse --verify --quiet" ]; then exit 128; fi');
    vi.stubEnv("PATH", state.env.PATH);
    const row = await triage([]);
    const record = join(String(row?.trace), "workspace.json");
    await expect(present(record)).resolves.toBe(true);

    vi.unstubAllEnvs();
    await expect(triage([])).resolves.toBeUndefined();
    await expect(present(record)).resolves.toBe(false);
    await expect(leftovers()).resolves.toStrictEqual(clean);
  });

  test("owner history cannot outlast the work budget", async () => {
    await addOwnerPackage();
    const marker = join(state.root, "git-log.pid");
    const script = join(state.root, "git-log.mjs");
    await writeFile(
      script,
      WAITING_INSTALL.replace(
        "setTimeout(() => process.exit(2), 20000);",
        "setTimeout(() => process.exit(0), 1400);",
      ),
    );
    await wrapGit(
      `if [ "$1" = log ]; then PI_FEEDBACK_WAIT=${JSON.stringify(marker)} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)}; fi`,
    );
    const start = performance.now();
    const clock = vi.spyOn(performance, "now");
    state.workTimeoutMs = 60_000;
    state.onOutput = (line) => {
      spendBudgetOn("Group:", line, () => {
        clock.mockReturnValue(start + 59_100);
      });
    };

    await expect(triage([])).rejects.toThrow("Triage timed out during evidence");
    await expect(readFile(`${marker}.stopped`, "utf8")).resolves.toBe("SIGTERM");
    await expect(leftovers()).resolves.toStrictEqual(clean);
  });

  test("a non-positive work budget is rejected before looking at the ledger lock", async () => {
    await writeFile(
      join(dirname(state.ledger), "triage.lock"),
      JSON.stringify({
        pid: process.pid,
        host: hostname(),
        command: "sync",
        startedAt: new Date().toISOString(),
      }),
    );
    await new Hegel(async (tc) => {
      state.workTimeoutMs = tc.draw(integers({ maxValue: 0 }), "non-positive work budget");
      await expect(triage([])).rejects.toThrow("workTimeoutMs must be positive");
    })
      .settings(snapshotSettings)
      .run();
  });

  test("the model cannot start after earlier phases have spent the run budget", async () => {
    const start = performance.now();
    const clock = vi.spyOn(performance, "now");
    state.workTimeoutMs = 60_000;
    state.onOutput = (line) => {
      spendBudgetOn("Prompt:", line, () => {
        clock.mockReturnValue(start + 120_000);
      });
    };
    state.env.FEEDBACK_TEST_INVOCATIONS = join(state.root, "pi.jsonl");

    await expect(triage([])).rejects.toThrow("Triage timed out during model");
    await expect(present(state.env.FEEDBACK_TEST_INVOCATIONS)).resolves.toBe(false);
    await expect(leftovers()).resolves.toStrictEqual(clean);
  });

  test("a stop while ownership is checked is reported as a stop, not a timeout", async () => {
    const start = performance.now();
    const clock = vi.spyOn(performance, "now");
    state.workTimeoutMs = 60_000;
    state.env.FEEDBACK_TEST_INVOCATIONS = join(state.root, "pi.jsonl");
    state.onOutput = (line) => {
      spendBudgetOn("Prompt:", line, () => {
        queueMicrotask(() => {
          process.emit("SIGINT", "SIGINT");
          clock.mockReturnValue(start + 120_000);
        });
      });
    };

    await expect(triage([])).rejects.toThrow("Triage was stopped by SIGINT");
    await expect(present(state.env.FEEDBACK_TEST_INVOCATIONS)).resolves.toBe(false);
    await expect(leftovers()).resolves.toStrictEqual(clean);
  });

  test("a successful install without Pi reports the missing entry point", async () => {
    state.env.FEEDBACK_TEST_SKIP_INSTALL = "1";
    await expect(triage([])).rejects.toThrow(/npm ci did not install.*pi-coding-agent.*cli\.js/u);
    await expect(leftovers()).resolves.toStrictEqual(clean);
  });

  test("a failed model listing reports Pi's status and diagnostic", async () => {
    state.model = undefined;
    state.env.FEEDBACK_TEST_LIST_FAILS = "1";
    await expect(triage([])).rejects.toThrow(
      /Pi model listing failed \(exit 31\): fixture cannot list models/u,
    );
    const trace = tracePath(state.output);
    await expect(readFile(join(trace, "model-listing.stderr.txt"), "utf8")).resolves.toContain(
      "fixture cannot list models",
    );
    await expect(leftovers()).resolves.toStrictEqual(clean);
  });

  test("a model timeout retains the partial event stream and stderr", async () => {
    const start = performance.now();
    const clock = vi.spyOn(performance, "now");
    state.workTimeoutMs = 60_000;
    state.env.FEEDBACK_TEST_HANG_MODEL = join(state.root, "model.pid");
    state.onOutput = (line) => {
      spendBudgetOn("Prompt:", line, () => {
        clock.mockReturnValue(start + 59_100);
      });
    };

    await expect(triage([])).rejects.toThrow("Triage timed out during model");
    const trace = tracePath(state.output);
    await expect(readFile(join(trace, "events.jsonl"), "utf8")).resolves.toBe(
      '{"type":"partial"}\n',
    );
    await expect(readFile(join(trace, "stderr.txt"), "utf8")).resolves.toBe(
      "fixture model diagnostic\n",
    );
    const { events } = await readLedger(state.ledger);
    expect(events.map(({ type }) => type)).toStrictEqual(["signal", "signal"]);
    await expect(leftovers()).resolves.toStrictEqual(clean);
  });

  test("both Pi invocations receive absolute agent and trace paths", async () => {
    const agentDir = state.agentDir;
    const invocations = join(state.root, "pi.jsonl");
    state.agentDir = relative(process.cwd(), agentDir);
    state.ledger = relative(process.cwd(), state.ledger);
    state.env.PI_CODING_AGENT_DIR = state.agentDir;
    state.env.FEEDBACK_TEST_INVOCATIONS = invocations;
    state.model = undefined;

    const row = await triage([]);
    const records = await readFile(invocations, "utf8");
    const lines = records.trim().split("\n");
    const sessionDir = join(
      agentDir,
      "harness-feedback",
      "triage",
      basename(String(row?.trace)),
      "session",
    );
    expect(lines).toStrictEqual([
      JSON.stringify({ agentDir, sessionDir, listing: true }),
      JSON.stringify({ agentDir, sessionDir, listing: false }),
    ]);
  });

  test("spawns Pi with node from PATH when running under Bun", async () => {
    onTestFinished(() => {
      Reflect.deleteProperty(process.versions, "bun");
    });
    Object.defineProperty(process.versions, "bun", { value: "1.3.0", configurable: true });
    const nodeLog = join(state.root, "node-calls.log");
    await writeFile(
      join(state.root, "bin", "node"),
      [
        "#!/bin/sh",
        'case " $* " in',
        `  *" --list-models "*) printf 'list-models\\n' >> ${JSON.stringify(nodeLog)} ;;`,
        `  *" --mode json "*) printf 'run-model\\n' >> ${JSON.stringify(nodeLog)} ;;`,
        `  *) printf 'other\\n' >> ${JSON.stringify(nodeLog)} ;;`,
        "esac",
        `exec ${JSON.stringify(process.execPath)} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    state.model = undefined;

    const row = await triage([]);
    expect(row).toMatchObject({ outcome: "recorded", verdict: notOursCall.arguments });
    const log = await readFile(nodeLog, "utf8");
    expect(log.trim().split("\n")).toStrictEqual(["list-models", "run-model"]);
  });

  test("a child-accepted verdict unknown to the parent is reported without a crash", async () => {
    state.env.FEEDBACK_TEST_VERDICT = JSON.stringify({ decision: "future-verdict" });
    const row = await triage([]);

    expect(row).toMatchObject({ outcome: "invalid-verdict" });
    expect(row?.verdict).toBeUndefined();
    await expect(leftovers()).resolves.toStrictEqual(clean);
    expect(state.output).toContain("No verdict could be decoded");
  });

  test("evidence stays on the ledger snapshot selected before install", async () => {
    const before = await readFile(state.ledger, "utf8");
    const late = join(state.root, "late.jsonl");
    state.env.FEEDBACK_TEST_APPEND = late;

    await new Hegel(async (tc) => {
      const session = `late-${String(tc.draw(integers(), "session suffix"))}`;
      await writeFile(state.ledger, before);
      await writeFile(late, `${JSON.stringify(signal({ n: 3, session }))}\n`);
      const row = await triage([]);
      const trace = String(row?.trace);
      expect(row?.ledgerDigest).toBe(createHash("sha256").update(before).digest("hex"));
      const prompt = await readFile(join(trace, "prompt.md"), "utf8");
      expect(prompt).toContain('"session": "a"');
      expect(prompt).not.toContain(`"session": "${session}"`);
      const { events } = await readLedger(state.ledger);
      expect(events).toContainEqual(expect.objectContaining({ type: "signal", session }));
    })
      .settings(snapshotSettings)
      .run();
  }, 30_000);
});
