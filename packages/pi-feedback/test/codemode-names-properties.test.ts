import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import type { Hit } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import { registerFeedback } from "../feedback.ts";
import { signalFingerprint } from "../fingerprint.ts";
import { readLedger } from "../ledger.ts";
import { fakeClock } from "./events.ts";
import { fakePi } from "./fake-pi.ts";
import { FEEDBACK_TOOL } from "./names.ts";

type ToolSpec = {
  readonly real: string;
  readonly owner: string;
  readonly variants: ReadonlyArray<string>;
};

type NestedCallSpec = {
  readonly id: string;
  readonly spec: ToolSpec;
  readonly variant: string;
  readonly failed: boolean;
  readonly error: string;
};

type ExpectedSignal = {
  readonly tool: string;
  readonly owner: string;
  readonly fingerprint: string;
};

const TOOL_SPECS: ReadonlyArray<ToolSpec> = [
  { real: "read", owner: "unattributed", variants: ["read", "Read", "READ"] },
  { real: "bash", owner: "unattributed", variants: ["bash", "Bash", "BASH"] },
  {
    real: "pi_claude_sdk_validation_error",
    owner: "pi-claude",
    variants: [
      "pi_claude_sdk_validation_error",
      "piClaudeSdkValidationError",
      "pi-claude-sdk-validation-error",
      "Pi_Claude_Sdk_Validation_Error",
    ],
  },
  {
    real: FEEDBACK_TOOL,
    owner: "pi-feedback",
    variants: [FEEDBACK_TOOL, "harness_Feedback", "harnessFeedback", "harness-feedback"],
  },
  {
    real: "mcp__parallel__web_fetch",
    owner: "unattributed",
    variants: ["mcp__parallel__web_fetch", "mcp_parallel_web_fetch", "Mcp__Parallel__Web_Fetch"],
  },
];

const REACH_LABELS = [
  "variant name",
  "script repeats nested error",
  "script adds new error",
  "multiple nested failures",
] as const;

type ReachLabel = (typeof REACH_LABELS)[number];

function drawNestedCalls(tc: TestCase, parentId: string): Array<NestedCallSpec> {
  const specs = tc.draw(arrays(sampledFrom(TOOL_SPECS), { minSize: 1, maxSize: 5 }), "tools");

  return specs.map((spec, index) => {
    const variant = tc.draw(sampledFrom(spec.variants), `variant ${index}`);
    const failed = tc.draw(booleans(), `failed ${index}`);

    return {
      id: `${parentId}/${index + 1}`,
      spec,
      variant,
      failed,
      error: `nested-${index + 1}: EACCES opening /repo/item-${index + 1}.ts`,
    };
  });
}

function buildScriptError(
  tc: TestCase,
  calls: ReadonlyArray<NestedCallSpec>,
  suppressible: ReadonlyArray<NestedCallSpec>,
  repeatNested: boolean,
): string {
  if (repeatNested && suppressible.length > 0) {
    const chosenIndex = tc.draw(
      integers({ minValue: 0, maxValue: suppressible.length - 1 }),
      "repeated call",
    );
    const chosen = suppressible[chosenIndex];
    assert.ok(chosen !== undefined);

    return `Script failed calling tools.${chosen.variant}:\n${chosen.error}`;
  }

  const firstVariant = calls[0]?.variant ?? "Bash";

  return `Script failed calling tools.${firstVariant}:\nTypeError: unexpected script result`;
}

function expectedSignals(
  suppressible: ReadonlyArray<NestedCallSpec>,
  expectScriptSignal: boolean,
  scriptError: string,
): Array<ExpectedSignal> {
  const recorded: Array<ExpectedSignal> = suppressible.map((call) => ({
    tool: call.spec.real,
    owner: call.spec.owner,
    fingerprint: signalFingerprint(call.spec.real, call.error),
  }));

  if (expectScriptSignal) {
    recorded.push({
      tool: "codemode",
      owner: "unattributed",
      fingerprint: signalFingerprint("codemode", scriptError),
    });
  }

  return recorded;
}

function assertRecordedSignals(
  recorded: ReadonlyArray<ExpectedSignal>,
  expected: ReadonlyArray<ExpectedSignal>,
  suppressible: ReadonlyArray<NestedCallSpec>,
  hit: Hit<ReachLabel>,
): void {
  assert.deepEqual(recorded, expected);

  for (const signal of recorded) {
    assert.ok(
      signal.fingerprint.startsWith(`${signal.tool}: `),
      `fingerprint "${signal.fingerprint}" missing tool prefix "${signal.tool}: "`,
    );
  }

  for (const call of suppressible) {
    if (call.variant !== call.spec.real) {
      assert.ok(recorded.every((signal) => signal.tool !== call.variant));
      hit("variant name");
    }
  }
}

function recordOutcomeReach(
  suppressible: ReadonlyArray<NestedCallSpec>,
  repeated: boolean,
  expectScriptSignal: boolean,
  hit: Hit<ReachLabel>,
): void {
  if (repeated) {
    hit("script repeats nested error");
  }

  if (expectScriptSignal) {
    hit("script adds new error");
  }

  if (suppressible.length >= 2) {
    hit("multiple nested failures");
  }
}

async function emitCalls(
  pi: ReturnType<typeof fakePi>,
  parentId: string,
  calls: ReadonlyArray<NestedCallSpec>,
): Promise<void> {
  const scriptCode = calls.map((call) => `await tools.${call.variant}({});`).join("\n");
  pi.batch([{ id: parentId, name: "codemode", args: { code: scriptCode } }]);

  for (const call of calls) {
    pi.nestedStart(parentId, call.id, call.spec.real, {});
    await pi.nestedEnd(
      parentId,
      call.id,
      call.spec.real,
      call.failed,
      call.failed ? call.error : "ok",
    );
  }
}

async function runCase(
  root: string,
  caseNumber: number,
  tc: TestCase,
  hit: Hit<ReachLabel>,
): Promise<void> {
  const agentDir = join(root, "agent");
  const ledger = join(root, `ledger-${caseNumber}.jsonl`);
  const pi = fakePi(root, agentDir);
  registerFeedback(pi.pi, {
    ledger,
    packagesDir: root,
    ownPackages: ["pi-claude", "pi-feedback", "pi-skills"],
    agentDir,
    home: root,
    piVersion: "1.10.0",
    clock: fakeClock(),
  });

  const parentId = `cm-${caseNumber}`;
  const calls = drawNestedCalls(tc, parentId);
  const scriptFailed = tc.draw(booleans(), "scriptFailed");
  const repeatNested = tc.draw(booleans(), "repeatNested");
  const suppressible = calls.filter((call) => call.failed && call.spec.real !== FEEDBACK_TOOL);

  await emitCalls(pi, parentId, calls);

  const scriptError = buildScriptError(tc, calls, suppressible, repeatNested);
  await pi.end("codemode", scriptFailed, scriptFailed ? scriptError : "ok", parentId);

  const { events, skipped } = await readLedger(ledger);
  assert.equal(skipped, 0);

  const recorded = events.map((event) => {
    assert.equal(event.type, "signal");

    return { tool: event.tool, owner: event.owner, fingerprint: event.fingerprint };
  });

  const repeated = scriptFailed && repeatNested && suppressible.length > 0;
  const expectScriptSignal = scriptFailed && !repeated;

  assertRecordedSignals(
    recorded,
    expectedSignals(suppressible, expectScriptSignal, scriptError),
    suppressible,
    hit,
  );
  recordOutcomeReach(suppressible, repeated, expectScriptSignal, hit);
}

describe("codemode tool name properties", () => {
  test(
    "records each failed nested call once under its real tool name and suppresses repeated script errors",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "pi-feedback-codemode-names-"));
      let caseNumber = 0;

      try {
        const hits = await reachRun(propertySettings(), REACH_LABELS, async (tc, hit) => {
          caseNumber += 1;
          await runCase(root, caseNumber, tc, hit);
        });

        expect(hits.size).toBe(REACH_LABELS.length);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    propertyTimeout(30_000),
  );
});
