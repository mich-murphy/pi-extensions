import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import type { PostToolBatchHookInput } from "@anthropic-ai/claude-agent-sdk";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, optional, sampledFrom, text } from "@hegeldev/hegel/generators";
import { Type } from "typebox";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import type { BridgeEvent, DeferredCall, TokenUsage } from "../bridge";
import type { CacheUsageMetadata } from "../cache-tracker";
import { models } from "../models";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { ModelObservation, RunnerOptions, RunSdkQuery } from "../sdk/runner";
import {
  deliverToolUse,
  drain,
  installedHook,
  modelFixture,
  requestFixture,
  resultMessage,
  sonnet,
  streamEvent,
  textDelta,
} from "./fixtures";
import type { SdkResultFields } from "./fixtures";

const settings = propertySettings(100);

const AT_REACH = [
  "defer",
  "batch-stop",
  "failed-with-capture",
  "length-with-marker",
  "missing-result",
  "duplicate-start",
  "second-start",
] as const;

type Terminal =
  | "stop"
  | "length"
  | "tool_calls"
  | "SdkResultError"
  | "SdkProtocolError"
  | "SdkMissingResultError"
  | "SdkInternalContinuationError";

type TerminalRow = {
  readonly hook: "none" | "pre" | "batch";
  readonly result: SdkResultFields | undefined;
  readonly expected: Terminal;
};

const TERMINALS: ReadonlyArray<TerminalRow> = [
  { hook: "none", result: { terminal_reason: "completed" }, expected: "stop" },
  { hook: "none", result: { stop_reason: "max_tokens" }, expected: "length" },
  { hook: "pre", result: { stop_reason: "tool_deferred" }, expected: "tool_calls" },
  { hook: "batch", result: { terminal_reason: "hook_stopped" }, expected: "tool_calls" },
  { hook: "pre", result: { terminal_reason: "hook_stopped" }, expected: "SdkProtocolError" },
  { hook: "batch", result: { terminal_reason: "completed" }, expected: "SdkProtocolError" },
  {
    hook: "batch",
    result: { stop_reason: "max_tokens", terminal_reason: "hook_stopped" },
    expected: "SdkProtocolError",
  },
  {
    hook: "batch",
    result: { stop_reason: "model_context_window_exceeded", terminal_reason: "hook_stopped" },
    expected: "SdkProtocolError",
  },
  {
    hook: "pre",
    result: { stop_reason: "tool_deferred", is_error: true },
    expected: "SdkResultError",
  },
  { hook: "pre", result: undefined, expected: "SdkMissingResultError" },
  { hook: "none", result: { stop_reason: "tool_deferred" }, expected: "SdkProtocolError" },
];

function propertyRunner(runSdkQuery: RunSdkQuery, options: RunnerOptions) {
  return createClaudeAgentSdkRunner({
    ...options,
    runSdkQuery,
    claudeExecutable: "/offline/claude",
    sdkEnvironment: {},
  });
}

async function invokeHooks(
  params: Parameters<RunSdkQuery>[0],
  hook: TerminalRow["hook"],
  call: DeferredCall,
) {
  const pre = installedHook(params);
  const batch = params.options?.hooks?.PostToolBatch?.[0]?.hooks?.[0];
  assert.ok(batch, "PostToolBatch hook is installed");

  if (hook === "none") {
    return;
  }

  const toolName = `mcp__pi__${call.name}`;
  const decision = await deliverToolUse(pre, { id: call.id, input: call.arguments, toolName });
  assert.deepEqual(decision, {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "defer",
    },
  });

  if (hook === "batch") {
    const event: PostToolBatchHookInput = {
      hook_event_name: "PostToolBatch",
      session_id: "offline",
      transcript_path: "/dev/null",
      cwd: "/",
      tool_calls: [{ tool_name: toolName, tool_use_id: call.id, tool_input: call.arguments }],
    };
    const stopped = await batch(event, undefined, { signal: new AbortController().signal });
    assert.equal("continue" in stopped && stopped.continue, false);
  }
}

const count = integers({ minValue: 0, maxValue: 200_000 });

function usageReport({ input, output, cacheRead, cacheWrite }: TokenUsage) {
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
  };
}

function drawUsage(tc: TestCase): TokenUsage {
  return {
    input: tc.draw(count),
    output: tc.draw(count),
    cacheRead: tc.draw(count),
    cacheWrite: tc.draw(count),
  };
}

function drawTurn(tc: TestCase) {
  const row = tc.draw(sampledFrom(TERMINALS), "terminal and hook");
  const serial = tc.draw(count, "id");
  const call = {
    id: `toolu_${serial}`,
    name: tc.draw(sampledFrom(["read", "write_file", "echo"]), "tool"),
    arguments: {
      value:
        tc.draw(text({ maxSize: 24 }), "argument") +
        tc.draw(sampledFrom(["", '"\\\n', "\t🚀"]), "escapes"),
    },
  };
  const starts = tc.draw(
    sampledFrom(["none", "single", "duplicate", "distinct"] as const),
    "starts",
  );
  const first = `msg_${serial}`;
  const ids = {
    none: [],
    single: [first],
    duplicate: [first, first],
    distinct: [first, `${first}_next`],
  }[starts];
  const usages = ids.map(() => drawUsage(tc));
  const numTurns = tc.draw(integers({ minValue: 0, maxValue: 12 }), "num_turns");
  const total =
    row.result && tc.draw(booleans(), "result usage present") ? drawUsage(tc) : undefined;
  const result =
    row.result &&
    resultMessage({
      ...row.result,
      num_turns: numTurns,
      ...(total && { usage: usageReport(total) }),
    });

  return { row, call, starts, ids, usages, numTurns, total, result };
}

type Turn = ReturnType<typeof drawTurn>;

function protocol(turn: Turn): RunSdkQuery {
  return async function* (params) {
    await invokeHooks(params, turn.row.hook, turn.call);
    for (const [index, usage] of turn.usages.entries()) {
      if (index === 1 && turn.starts === "distinct") {
        yield streamEvent({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} });
      }
      yield streamEvent({
        type: "message_start",
        message: { id: turn.ids[index] ?? "", usage: usageReport(usage) },
      });
    }
    yield textDelta(turn.call.arguments.value);
    if (turn.result) {
      yield turn.result;
      yield turn.result;
    }
  };
}

type TurnHit = Hit<(typeof AT_REACH)[number]>;

function markHandoff(turn: Turn, terminal: Terminal, hit: TurnHit): void {
  if (turn.row.hook === "pre" && terminal === "tool_calls") {
    hit("defer");
  }
  if (turn.row.hook === "batch" && terminal === "tool_calls") {
    hit("batch-stop");
  }
  if (turn.row.hook !== "none" && terminal === "SdkResultError") {
    hit("failed-with-capture");
  }
}

function markTurn(turn: Turn, terminal: Terminal, hit: TurnHit): void {
  markHandoff(turn, terminal, hit);
  if (turn.row.result?.stop_reason === "max_tokens" && turn.row.hook === "batch") {
    hit("length-with-marker");
  }
  if (terminal === "SdkMissingResultError") {
    hit("missing-result");
  }
  if (turn.starts === "duplicate") {
    hit("duplicate-start");
  }
  if (terminal === "SdkInternalContinuationError") {
    hit("second-start");
  }
}

function expectedTerminal(turn: Turn): Terminal {
  const expected = turn.row.expected;
  return turn.starts === "distinct" &&
    (expected === "stop" || expected === "length" || expected === "tool_calls")
    ? "SdkInternalContinuationError"
    : expected;
}

function assertTerminal(
  events: ReadonlyArray<BridgeEvent>,
  expected: Terminal,
  call: DeferredCall,
) {
  const ends = events.filter(
    (event) => event.type === "done" || event.type === "failed" || event.type === "tool_calls",
  );
  assert.equal(ends.length, 1, "exactly one terminal event");
  const [end] = ends;
  assert.ok(end);
  assert.equal(events.at(-1), end);
  const terminal = end.type === "done" ? end.reason : end.type;
  assert.equal(
    end.type === "failed" ? end.error._tag : terminal,
    expected,
    "terminal authorization",
  );
  if (end.type === "tool_calls") {
    assert.deepEqual(end.calls, [call]);
  }

  return end;
}

function assertUsage(events: ReadonlyArray<BridgeEvent>, turn: Turn): Array<TokenUsage> {
  const { usages, total } = turn;
  const seen = events.flatMap((event) => (event.type === "usage" ? [event.usage] : []));
  const reported = [...usages];
  const firstUsage = usages[0];
  if (turn.starts === "distinct" && firstUsage !== undefined) {
    reported.splice(1, 0, firstUsage);
  }
  if (total !== undefined && !isDeepStrictEqual(total, reported.at(-1))) {
    reported.push(total);
  }
  assert.deepEqual(seen, reported, "usage events contain only reported totals");
  return seen;
}

type Diagnostic = {
  usage: TokenUsage | undefined;
  metadata: CacheUsageMetadata | undefined;
};

function assertDiagnostics(
  diagnostics: ReadonlyArray<Diagnostic>,
  turn: Turn,
  outcome: "failed" | "completed",
  seen: ReadonlyArray<TokenUsage>,
): void {
  const { result, numTurns } = turn;
  assert.equal(diagnostics.length, 1);
  const [record] = diagnostics;
  const query = record?.metadata?.query;
  assert.equal(query?.modelRequests, new Set(turn.ids).size);
  assert.equal(query?.numTurns, result && numTurns);
  assert.equal(query?.outcome, outcome);
  assert.deepEqual(record?.usage, seen.at(-1));
}

async function assertTurn(tc: TestCase, hit: TurnHit): Promise<void> {
  const turn = drawTurn(tc);
  const { call } = turn;
  const diagnostics: Array<Diagnostic> = [];
  const runner = propertyRunner(protocol(turn), {
    cacheDiagnostics: () => (usage, metadata) => {
      diagnostics.push({ usage, metadata });
    },
  });
  const tools = [
    {
      name: call.name,
      description: "Echo a string",
      parameters: Type.Object({ value: Type.String() }),
    },
  ];
  const events = await drain(
    runner(requestFixture({ tools, toolNames: new Set([call.name]) }), sonnet, {}),
  );
  const expected = expectedTerminal(turn);
  tc.note(`expected terminal: ${expected}; request IDs: ${turn.ids.join(", ") || "none"}`);
  const end = assertTerminal(events, expected, call);
  assert.deepEqual(
    events.filter((event) => event.type === "text_delta"),
    [{ type: "text_delta", text: call.arguments.value }],
  );
  const seen = assertUsage(events, turn);
  assertDiagnostics(diagnostics, turn, end.type === "failed" ? "failed" : "completed", seen);
  markTurn(turn, expected, hit);
}

const AO_REACH = [
  "dated-match",
  "different-selector",
  "missing-output",
  "missing-context",
  "no-model",
  "no-result",
] as const;

function drawObservation(tc: TestCase) {
  const selected = tc.draw(sampledFrom(models), "selected model");
  const canonical = tc.draw(
    sampledFrom(["claude-haiku-4-5", "claude-sonnet-5-5", "claude-opus-5-5"]),
    "reported family",
  );
  const dated = tc.draw(booleans(), "dated response");
  const model = dated
    ? `${canonical}-${tc.draw(integers({ minValue: 20_260_101, maxValue: 20_260_131 }))}`
    : canonical;
  const shape = tc.draw(
    sampledFrom(["named", "named-later", "unnamed", "missing-result"] as const),
    "response shape",
  );
  const contextWindow =
    tc.draw(optional(integers({ minValue: 100_000, maxValue: 2_000_000 })), "context limit") ??
    undefined;
  const maxOutputTokens =
    tc.draw(optional(integers({ minValue: 1000, maxValue: 99_999 })), "output limit") ?? undefined;

  return { selected, canonical, dated, model, shape, contextWindow, maxOutputTokens };
}

type Observation = ReturnType<typeof drawObservation>;
const other = "claude-other-1";

function observationProtocol(observation: Observation): RunSdkQuery {
  const { shape, canonical, model, contextWindow, maxOutputTokens } = observation;
  const named = shape !== "unnamed";
  const modelUsage = {
    [other]: { contextWindow: 40, maxOutputTokens: 50 },
    [canonical]: {
      ...(contextWindow !== undefined && { contextWindow }),
      ...(maxOutputTokens !== undefined && { maxOutputTokens }),
    },
  };
  return async function* () {
    yield streamEvent({
      type: "message_start",
      message: { id: "msg_only", usage: {}, ...(named && shape !== "named-later" && { model }) },
    });
    if (shape === "named-later") {
      yield { type: "assistant", message: { usage: {}, model } };
    }
    if (named) {
      yield { type: "assistant", message: { usage: {}, model: other } };
    }
    if (shape !== "missing-result") {
      yield resultMessage({ modelUsage });
    }
  };
}

type ObservationHit = Hit<(typeof AO_REACH)[number]>;

async function assertObservation(tc: TestCase, hit: ObservationHit): Promise<void> {
  const observation = drawObservation(tc);
  const { selected, model, shape, contextWindow, maxOutputTokens } = observation;
  const named = shape !== "unnamed";
  const hasResult = shape !== "missing-result";
  const observations: Array<ModelObservation> = [];
  const runner = propertyRunner(observationProtocol(observation), {
    modelObserver: (observed) => {
      observations.push(observed);
    },
  });
  await drain(runner(requestFixture(), modelFixture({ id: selected.id }), {}));
  const expected =
    named && hasResult
      ? [{ selector: selected.sdkModel, canonicalModel: model, contextWindow, maxOutputTokens }]
      : [];
  tc.note(
    `first model: ${named ? model : "none"}; later decoy: ${other}; result: ${String(hasResult)}`,
  );
  assert.deepEqual(
    observations,
    expected,
    "observe only the first reported model and its own limits",
  );
  markObservation(observation, observations.length, hit);
}

function markObservation(observation: Observation, observationCount: number, hit: ObservationHit) {
  const { selected, dated, model, shape, contextWindow, maxOutputTokens } = observation;
  if (shape === "unnamed") {
    hit("no-model");
  }
  if (shape === "missing-result") {
    hit("no-result");
  }
  if (observationCount === 1) {
    if (dated) {
      hit("dated-match");
    }
    if (selected.sdkModel !== model) {
      hit("different-selector");
    }
    if (maxOutputTokens === undefined) {
      hit("missing-output");
    }
    if (contextWindow === undefined) {
      hit("missing-context");
    }
  }
}

describe("runner protocol properties", () => {
  test(
    "authorises tool handoff only on the matching clean terminal",
    { timeout: propertyTimeout(5000, 100) },
    async () => {
      await reachRun(settings, AT_REACH, assertTurn);
    },
  );

  test(
    "model observation is scoped to the first reported response model",
    { timeout: propertyTimeout(5000, 100) },
    async () => {
      await reachRun(settings, AO_REACH, assertObservation);
    },
  );
});
