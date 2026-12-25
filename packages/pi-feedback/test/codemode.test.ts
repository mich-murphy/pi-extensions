import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { registerFeedback } from "../feedback.ts";
import type { FeedbackParams, FeedbackResult } from "../feedback.ts";
import { ledgerPath, readLedger } from "../ledger.ts";
import { FEEDBACK_OUTPUT } from "../output.ts";
import { deriveGroups } from "../queue.ts";
import { fakeClock } from "./events.ts";
import { fakePi } from "./fake-pi.ts";

const PACKAGES = "/repo/packages";
const SCRATCH = "/tmp/claude-1/-home-u-dev-x/0a1b/scratchpad";
const MISSING = `ENOENT: no such file or directory, access '${SCRATCH}/z5.png'`;
const WRITE = { command: `sips x --out ${SCRATCH}/z5.png` };
const READ = { path: `${SCRATCH}/z5.png` };

const report: FeedbackParams = {
  kind: "tool_error",
  area: "pi-claude",
  component: "pi-claude",
  summary: "Scratch path missing",
  expected: "The file",
  actual: "ENOENT",
  impact: "slowed",
};

async function signals(file: string) {
  const { events } = await readLedger(file);

  return events;
}

describe("harness feedback under codemode", () => {
  let root: string;
  let ledger: string;
  let pi: ReturnType<typeof fakePi>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-feedback-codemode-"));
    ledger = ledgerPath(root);
    pi = fakePi(PACKAGES);
    registerFeedback(pi.pi, {
      ledger,
      packagesDir: PACKAGES,
      ownPackages: ["pi-claude", "pi-feedback"],
      agentDir: "/home/u/.pi/agent",
      home: "/home/u",
      piVersion: "1.6.0",
      clock: fakeClock(),
    });
  });

  afterEach(() => {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  });

  test("gives scripts every status as structured content and keeps the text", async () => {
    mkdirSync(dirname(ledger), { recursive: true });
    chmodSync(dirname(ledger), 0o500);
    const results: Array<FeedbackResult> = [await pi.call(report)];
    chmodSync(dirname(ledger), 0o700);
    results.push(await pi.call(report), await pi.call(report));

    await pi.command("off");
    results.push(await pi.call(report));

    expect(results.map((result) => result.structuredContent)).toStrictEqual(
      results.map((result) => result.details),
    );
    expect(results.map((result) => result.structuredContent.status)).toStrictEqual([
      "failed",
      "recorded",
      "duplicate",
      "off",
    ]);
    expect(
      results.map((result) => Value.Check(FEEDBACK_OUTPUT, result.structuredContent)),
    ).toStrictEqual([true, true, true, true]);
    expect(Value.Check(FEEDBACK_OUTPUT, { status: "lost" })).toBe(false);
    expect(results[1]?.structuredContent).toMatchObject({ owner: "pi-claude" });
    expect(results[1]?.content[0]?.text).toMatch(
      /^Recorded in group [0-9a-f]{12} \(owner pi-claude\)/u,
    );
    expect(results[0]?.isError).toBe(true);
    expect(pi.tools[0]?.outputSchema.required).toStrictEqual(["status"]);
  });

  test("marks a nested read that overlapped a nested writer and records the script once", async () => {
    pi.nestedStart("cm", "cm/1", "bash", WRITE);
    pi.nestedStart("cm", "cm/2", "read", READ);
    await pi.nestedEnd("cm", "cm/2", "read", true, MISSING);
    await pi.nestedEnd("cm", "cm/1", "bash", false, "done");
    await pi.end("codemode", true, `Script failed\nScript error:\n${MISSING}`, "cm");
    await expect(signals(ledger)).resolves.toMatchObject([
      { tool: "read", owner: "unattributed", cause: "parallel-batch" },
    ]);
    await expect(signals(ledger)).resolves.toHaveLength(1);
  });

  test("records a nested bash exit but excludes it from the queue counts", async () => {
    const error = "Command exited with code 1";
    pi.nestedStart("cm", "cm/1", "bash", { command: "exit 1" });
    await pi.nestedEnd("cm", "cm/1", "bash", true, error);
    await pi.end("codemode", true, `Script failed\nScript error:\n${error}`, "cm");

    const events = await signals(ledger);
    expect(events).toMatchObject([{ type: "signal", tool: "bash", owner: "unattributed", error }]);
    expect(deriveGroups(events)).toMatchObject([
      { records: 0, excluded: 1, ready: false, rank: 0 },
    ]);
  });

  test("leaves a nested read after its writer finished unmarked", async () => {
    pi.nestedStart("cm", "cm/1", "bash", WRITE);
    await pi.nestedEnd("cm", "cm/1", "bash", false, "done");
    pi.nestedStart("cm", "cm/2", "read", READ);
    await pi.nestedEnd("cm", "cm/2", "read", true, MISSING);
    pi.nestedStart("cm", "cm/3", "bash", WRITE);
    await pi.nestedEnd("cm", "cm/3", "bash", false, "done");
    const events = await signals(ledger);
    expect(events).toMatchObject([{ tool: "read" }]);
    expect(events[0]).not.toHaveProperty("cause");
  });
});
