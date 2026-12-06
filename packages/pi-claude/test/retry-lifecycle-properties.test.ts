import type { TestCase } from "@hegeldev/hegel";
import { arrays, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import type { Hit } from "../../../test-support/hegel-reach";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import type { BridgeEvent } from "../bridge";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { RunSdkQuery } from "../sdk/runner";
import {
  deliverToolUse,
  drain,
  installedHook,
  requestFixture,
  resultMessage,
  sonnet,
  streamEvent,
  textDelta,
} from "./fixtures";

const cases = [
  "pre-start",
  "duplicate",
  "notice",
  "new-attempt",
  "stopped",
  "untyped",
  "typed",
] as const;

function drawTrace(tc: TestCase) {
  const branch = tc.draw(sampledFrom(cases), "lifecycle transition");
  const id = `msg_${tc.draw(integers({ minValue: 0, maxValue: 10_000 }), "request id")}`;
  const noise = tc.draw(
    arrays(sampledFrom(["duplicate", "message_stop", "block_stop", "empty_reason"] as const), {
      maxSize: 6,
    }),
    "partial frames",
  );
  const pieces = tc
    .draw(
      arrays(integers({ minValue: 0, maxValue: 10_000 }), { minSize: 1, maxSize: 5 }),
      "visible prefix",
    )
    .map((n) => `part-${n}`);
  return { branch, id, noise, pieces };
}

type Trace = ReturnType<typeof drawTrace>;

function start(id: string) {
  return streamEvent({ type: "message_start", message: { id, usage: {} } });
}

function stopDelta(reason: string) {
  return streamEvent({ type: "message_delta", usage: {}, delta: { stop_reason: reason } });
}

const retry = { type: "system", subtype: "api_retry" };
const failure = resultMessage({ is_error: true, terminal_reason: "api_error" });
const planted = textDelta("post-retry");

function beforeTransition({ branch, id, noise, pieces }: Trace) {
  const frames = {
    duplicate: start(id),
    message_stop: streamEvent({ type: "message_stop" }),
    block_stop: streamEvent({ type: "content_block_stop", index: 0 }),
    empty_reason: stopDelta(""),
  };
  return [
    ...(branch === "pre-start" ? [retry] : []),
    start(id),
    ...pieces.map((piece) => textDelta(piece)),
    ...noise.map((kind) => frames[kind]),
  ];
}

function afterTransition({ branch, id }: Trace) {
  return {
    "pre-start": [resultMessage()],
    duplicate: [start(id), planted, resultMessage()],
    notice: [retry, planted, resultMessage()],
    "new-attempt": [start(`${id}-next`), planted, resultMessage()],
    stopped: [stopDelta("end_turn"), retry, resultMessage()],
    untyped: [{ type: "assistant", error: "unknown", message: { usage: {} } }, failure, planted],
    typed: [{ type: "assistant", error: "server_error", message: { usage: {} } }, failure, planted],
  }[branch];
}

const outcomes = {
  "pre-start": { evidence: undefined, terminal: "done", tag: undefined, planted: false },
  duplicate: { evidence: undefined, terminal: "done", tag: undefined, planted: true },
  notice: {
    evidence: "api-retry",
    terminal: "failed",
    tag: "SdkStreamInterruptedError",
    planted: false,
  },
  "new-attempt": {
    evidence: "new-attempt",
    terminal: "failed",
    tag: "SdkStreamInterruptedError",
    planted: false,
  },
  stopped: { evidence: undefined, terminal: "done", tag: undefined, planted: false },
  untyped: {
    evidence: "api-error",
    terminal: "failed",
    tag: "SdkStreamInterruptedError",
    planted: false,
  },
  typed: { evidence: undefined, terminal: "failed", tag: "SdkResultError", planted: false },
} as const;

async function play(trace: Trace) {
  let closed = 0;
  let signal: AbortSignal | undefined;
  const observed: Array<unknown> = [];
  async function* query(params: Parameters<RunSdkQuery>[0]) {
    signal = params.options?.abortController?.signal;
    try {
      yield* beforeTransition(trace);
      if (outcomes[trace.branch].terminal === "failed") {
        await deliverToolUse(installedHook(params), { id: "held", input: { path: "/offline" } });
      }
      yield* afterTransition(trace);
    } finally {
      closed++;
    }
  }
  const run = createClaudeAgentSdkRunner({
    runSdkQuery: query,
    claudeExecutable: "/offline/claude",
    sdkEnvironment: {},
  });
  const events = await drain(
    run(requestFixture(), sonnet, {
      onProviderStreamEvent: (event) => {
        observed.push(event);
      },
    }),
  );
  expect(closed).toBe(1);
  expect(signal?.aborted).toBe(true);
  return { events, observed };
}

async function assertTrace(tc: TestCase, hit: Hit<(typeof cases)[number]>) {
  const trace = drawTrace(tc);
  const { events, observed } = await play(trace);
  const expected = outcomes[trace.branch];
  const outputs = events.filter((event) => event.type !== "usage" && event.type !== "text_delta");
  expect(outputs).toHaveLength(1);
  expect(outputs[0]?.type).toBe(expected.terminal);
  const text = events.flatMap((event) => (event.type === "text_delta" ? [event.text] : []));
  expect(text).toStrictEqual(expected.planted ? [...trace.pieces, "post-retry"] : trace.pieces);
  expect(observed.includes(planted)).toBe(expected.planted);
  assertLifecycleError(events.at(-1), trace.branch);
  hit(trace.branch);
}

function assertLifecycleError(last: BridgeEvent | undefined, branch: Trace["branch"]) {
  const expected = outcomes[branch];
  const error = last?.type === "failed" ? last.error : undefined;
  expect(error?._tag).toBe(expected.tag);
  expect(error?._tag === "SdkResultError" ? error.apiError : undefined).toBe(
    branch === "typed" ? "server_error" : undefined,
  );
  expect(error?._tag === "SdkStreamInterruptedError" ? error.evidence : undefined).toBe(
    expected.evidence,
  );
}

describe("SDK retry lifecycle properties", () => {
  test(
    "consumes only the legal prefix of a lifecycle with potential SDK resends",
    { timeout: propertyTimeout(5000, 125) },
    async () => {
      await reachRun(propertySettings(125), cases, assertTrace);
    },
  );
});
