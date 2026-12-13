import assert from "node:assert/strict";
import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { Hegel } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Option } from "effect";
import type { Schema } from "effect";
import { describe, test } from "vitest";
import type { Hit } from "../../../test-support/hegel-reach";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import {
  VALIDATION_ERROR_TOOL,
  blockValidationRecovery,
  decodeValidationInput,
  normalizeValidationResult,
} from "../validation-recovery";
import type { ValidationInput } from "../validation-recovery";
import type { MessageFixture } from "./fixtures";
import { transcriptFixture } from "./fixtures";

const settings = propertySettings(200);
const MAX_REASON_LENGTH = 400;

const VALIDATION_REASONS = [
  "invalid_tool_input",
  "unexpected_sdk_tool",
  "uncaptured_tool_batch",
  "sdk_input_rejected",
  "printed_tool_call",
] as const;

function recoveryReason(input: ValidationInput | undefined): string {
  const result = blockValidationRecovery(VALIDATION_ERROR_TOOL, input);
  assert.equal(result?.block, true);
  assert.ok(typeof result?.reason === "string");

  return result.reason;
}

function drawMarker(tc: TestCase): string {
  return `ZQ${tc.draw(integers({ minValue: 1e9, maxValue: 9e15 }))}QZ`;
}

function drawInput(tc: TestCase, marker: string): Schema.Json | undefined {
  const reason = tc.draw(sampledFrom([...VALIDATION_REASONS, marker, "", 7]));

  const inputs: Array<Schema.Json | undefined> = [
    marker,
    [marker, { error: marker }],
    { error: marker },
    { error: reason, [marker]: marker, nested: { error: marker } },
    { error: reason, message: marker },
    { error: reason, message: marker },
    { error: [marker], message: marker },
    { error: { toString: marker } },
    null,
    undefined,
    tc.draw(integers()),
  ];

  return inputs[tc.draw(integers({ minValue: 0, maxValue: inputs.length - 1 }))];
}

function assertTotalBoundedValueFree(tc: TestCase): void {
  const marker = drawMarker(tc);

  for (const error of VALIDATION_REASONS) {
    const reason = recoveryReason(
      Option.getOrUndefined(decodeValidationInput({ error, message: marker, [marker]: marker })),
    );

    assert.ok(!reason.includes(marker), reason);
  }

  const reason = recoveryReason(
    Option.getOrUndefined(decodeValidationInput(drawInput(tc, marker))),
  );

  assert.ok(typeof reason === "string");
  assert.ok(reason.length > 0 && reason.length <= MAX_REASON_LENGTH, reason);
  assert.ok(!reason.includes(marker), reason);
}

function assertReasonsDistinct(tc: TestCase): void {
  const marker = drawMarker(tc);
  const noise = tc.draw(sampledFrom([{}, { extra: marker }, { nested: { error: marker } }]));

  const messages = new Map(
    VALIDATION_REASONS.map((error) => [error, recoveryReason({ ...noise, error })]),
  );

  const fallback = recoveryReason(
    Option.getOrUndefined(decodeValidationInput({ ...noise, error: marker })),
  );

  const shared = messages.get("invalid_tool_input");
  assert.equal(shared, fallback);
  assert.equal(shared, recoveryReason(undefined));

  const others = VALIDATION_REASONS.flatMap((reason) =>
    reason === "invalid_tool_input" ? [] : [messages.get(reason)],
  );

  assert.equal(new Set(others).size, others.length);
  assert.ok(!others.includes(shared));
}

describe("validation recovery reason properties", () => {
  test("is total, bounded and never echoes input values", () => {
    new Hegel((tc) => {
      assertTotalBoundedValueFree(tc);
    })
      .settings(settings)
      .runSync();
  });

  test("each reason has its own message except the default-sharing one", () => {
    new Hegel((tc) => {
      assertReasonsDistinct(tc);
    })
      .settings(settings)
      .runSync();
  });
});

const correlationRows = {
  current: {},
  legacy: { provider: "claude-sdk" },
  foreign: { provider: "anthropic" },
  "not a tool turn": { stopReason: "stop" },
  "earlier match only": { callId: "earlier-only" },
  "wrong call name": { callName: "other-tool" },
  "unknown reason": { arguments: { error: "unknown" } },
  "extra argument": { extra: true },
  "wrong reason type": { arguments: { error: 0 } },
  "wrong result ID": { resultId: "not-in-history" },
  "wrong result name": { resultName: "other-tool" },
  cancelled: { resultText: "Tool execution was cancelled" },
  typo: { resultText: `Tool ${VALIDATION_ERROR_TOOL} not found!` },
  successful: { isError: false },
  "multiple blocks": { extraBlock: true },
} satisfies Record<
  string,
  {
    provider?: string;
    stopReason?: "stop";
    callId?: string;
    callName?: string;
    arguments?: Readonly<Record<string, string | number>>;
    extra?: boolean;
    resultId?: string;
    resultName?: string;
    resultText?: string;
    isError?: boolean;
    extraBlock?: boolean;
  }
>;

type CorrelationRow = keyof typeof correlationRows;
const correlationLabels = Object.keys(correlationRows).filter((key): key is CorrelationRow =>
  Object.hasOwn(correlationRows, key),
);
type CorrelationEdits = (typeof correlationRows)[CorrelationRow];

function correlatedAssistant(
  id: string,
  error: (typeof VALIDATION_REASONS)[number],
  row: CorrelationEdits = {},
): MessageFixture {
  return {
    role: "assistant",
    stopReason: "stopReason" in row ? row.stopReason : "toolUse",
    provider: "provider" in row ? row.provider : "claude",
    content: [
      { type: "toolCall", id: `${id}-sibling`, name: "other-tool", arguments: {} },
      {
        type: "toolCall",
        id: "callId" in row ? row.callId : id,
        name: "callName" in row ? row.callName : VALIDATION_ERROR_TOOL,
        arguments:
          "arguments" in row ? row.arguments : { error, ...("extra" in row && { extra: id }) },
      },
    ],
  };
}

function correlatedResult(
  id: string,
  stamp: number,
  text: string,
  row: CorrelationEdits,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: "resultId" in row ? row.resultId : id,
    toolName: "resultName" in row ? row.resultName : VALIDATION_ERROR_TOOL,
    isError: !("isError" in row),
    content: [
      { type: "text", text: "resultText" in row ? row.resultText : text },
      ...("extraBlock" in row ? [{ type: "text" as const, text: id }] : []),
    ],
    timestamp: stamp,
    durationMs: stamp / 2,
    details: { marker: id },
    nestedCalls: { calls: [], complete: true },
  };
}

function checkCorrelation(tc: TestCase, hit: Hit<CorrelationRow>) {
  const label = tc.draw(sampledFrom(correlationLabels), "history or result variant");
  const error = tc.draw(sampledFrom(VALIDATION_REASONS), "canonical reason");
  const stamp = tc.draw(integers({ minValue: 0, maxValue: 50_000 }), "execution metadata");
  const id = drawMarker(tc);
  const reason = recoveryReason({ error });
  const original = tc.draw(
    sampledFrom([reason, `Tool ${VALIDATION_ERROR_TOOL} not found`]),
    "Pi rejection text",
  );
  const row = correlationRows[label];
  const result = correlatedResult(id, stamp, original, row);
  const history: ReadonlyArray<Message> = transcriptFixture([
    correlatedAssistant(id, error),
    correlatedAssistant(id, error, row),
    { role: "user", content: "later non-assistant frame" },
  ]).messages;
  const snapshot = structuredClone([result, history]);
  const expected =
    label === "current" || label === "legacy"
      ? { message: { ...result, content: [{ type: "text", text: reason }] } }
      : undefined;
  assert.deepStrictEqual(normalizeValidationResult(result, history), expected);
  assert.deepStrictEqual([result, history], snapshot);
  hit(label);
}

describe("validation recovery correlation", () => {
  test("normalizes only recognized results correlated with the latest Claude call", async () => {
    await reachRun(propertySettings(), correlationLabels, checkCorrelation);
  });
});
