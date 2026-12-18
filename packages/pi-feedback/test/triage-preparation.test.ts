import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { Hegel } from "@hegeldev/hegel";
import { integers } from "@hegeldev/hegel/generators";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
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

function spendBudgetOnPrompt(line: string, advance: () => void): void {
  if (line.startsWith("Prompt:")) {
    advance();
  }
}

describe("triage preparation", () => {
  const { state, triage, leftovers, present, notOursCall, startWaitingRun } =
    triagePipeline("synthetic");

  beforeEach(() => {
    state.env.FEEDBACK_TEST_VERDICT = JSON.stringify(notOursCall.arguments);
  });

  afterEach(() => vi.restoreAllMocks());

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

  test("missing check commands are named before booting Pi", async () => {
    const before = await readFile(state.ledger, "utf8");
    const bin = join(state.root, "bin");
    const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    await symlink(git, join(bin, "git"));
    state.env.PATH = `${bin}:/usr/bin:/bin`;
    state.env.FEEDBACK_TEST_INVOCATIONS = join(state.root, "pi.jsonl");

    await expect(triage([])).rejects.toThrow(/Missing gate commands:.*\bprek\b.*\btlc\b/u);
    await expect(present(state.env.FEEDBACK_TEST_INVOCATIONS)).resolves.toBe(false);
    await expect(readFile(state.ledger, "utf8")).resolves.toBe(before);
    const trace = tracePath(state.output);
    await expect(readFile(join(trace, "gates.log"), "utf8")).resolves.toContain(
      "Missing gate commands:",
    );
    await expect(leftovers()).resolves.toStrictEqual(clean);
  });

  test("the model cannot start after earlier phases have spent the run budget", async () => {
    const start = performance.now();
    const clock = vi.spyOn(performance, "now");
    state.timeoutMs = 60_000;
    state.onOutput = (line) => {
      spendBudgetOnPrompt(line, () => {
        clock.mockReturnValue(start + 120_000);
      });
    };
    state.env.FEEDBACK_TEST_INVOCATIONS = join(state.root, "pi.jsonl");

    await expect(triage([])).rejects.toThrow("Triage timed out during model");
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
