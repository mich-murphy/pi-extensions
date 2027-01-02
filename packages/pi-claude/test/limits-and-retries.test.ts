import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { assert, describe, expect, test, vi } from "vitest";
import { createAgentSdkStream } from "../bridge";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { QueryUsageMetadata } from "../sdk/runner";
import { subscriptionEnvironment } from "../sdk/subscription-environment";
import {
  contextFixture,
  drain,
  requestFixture,
  resultMessage,
  sonnet,
  textDelta,
  deliverToolUse,
  installedHook,
  streamEvent,
} from "./fixtures";
import { capturedParameters, runTurn } from "./runner-fixture";
import { withStderr } from "./support/diagnostics";
import { deliverToolBatch, scriptedQuery } from "./support/sdk";
import { withOfflineSession } from "./support/session";
import { withWorkspace } from "./support/workspace";
import { expectPiEvents, piTurn, sdkRunner } from "./turn-fixture";

const installed = { claudeExecutable: "/offline/claude", sdkEnvironment: {} };
const notice = { resetsAt: 1_792_548_000_000 };
const usageMessage = "Claude usage or billing limit reached; `/claude usage` shows your limits.";
const rateMessage = "Claude hit a rate limit: too many requests in a short time.";
const prompt = contextFixture({ messages: [{ role: "user", content: "offline request" }] });

function status(rate_limit_info: unknown) {
  return { type: "rate_limit_event", rate_limit_info };
}

const rejected = status({ status: "rejected", resetsAt: 1_792_548_000 });
const billedFlag = status({
  status: "allowed",
  isUsingOverage: true,
  overageResetsAt: 1_800_000_000,
});
const billedType = status({
  status: "allowed",
  rateLimitType: "overage",
  overageResetsAt: 1_800_000_000,
});
const warningOverage = status({ status: "allowed_warning", isUsingOverage: true });
const typedOverageWithoutFlag = status({
  status: "allowed",
  rateLimitType: "overage",
  isUsingOverage: false,
});
const fableOnCredits = status({
  status: "allowed",
  rateLimitType: "five_hour",
  overageStatus: "allowed",
  isUsingOverage: false,
  overageInUse: true,
});
const usageBilledSeat = status({
  status: "allowed_warning",
  resetsAt: 1_793_491_200,
  rateLimitType: "overage",
  utilization: 0.84,
  overageStatus: "allowed_warning",
  overageResetsAt: 1_793_491_200,
  isUsingOverage: false,
  overageInUse: true,
  surpassedThreshold: 0.75,
});
const rejectedOverage = status({
  status: "rejected",
  rateLimitType: "overage",
  resetsAt: 1_800_000_000,
});
const ordinary = status({ status: "allowed", isUsingOverage: false, resetsAt: 1_800_000_000 });

function apiError(error: string) {
  return { type: "assistant", message: { usage: {} }, error };
}

function assistantOrInit(error: string | undefined) {
  return error === undefined
    ? { type: "system", subtype: "init", claude_code_version: "2.1.317" }
    : apiError(error);
}

function isNotice(event: unknown) {
  return typeof event === "object" && event !== null && "resetsAt" in event;
}

const updates = [
  [
    "a newer reset",
    status({ status: "rejected", resetsAt: 1_800_000_000 }),
    [{ resetsAt: 1_800_000_000_000 }],
    usageMessage,
  ],
  ["a missing reset", status({ status: "rejected" }), [], usageMessage],
  ...[0, -1, Number.NaN, Number.POSITIVE_INFINITY, 8_640_000_000_001, "1800000000"].map(
    (resetsAt) =>
      [
        `invalid reset ${String(resetsAt)}`,
        status({ status: "rejected", resetsAt }),
        [],
        usageMessage,
      ] as const,
  ),
  ["allowed", ordinary, [], rateMessage],
  ["allowed with a warning", status({ status: "allowed_warning" }), [], rateMessage],
  ["an unknown status", status({ status: "future_status" }), [], rateMessage],
  ["malformed info", status("bad"), [], rateMessage],
] as const;

function resetSuffix(roundedMinute: string | undefined, timeZone: string) {
  return roundedMinute === undefined
    ? ""
    : `; resets ${new Intl.DateTimeFormat(undefined, {
        timeZone,
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      }).format(new Date(roundedMinute))}`;
}

describe("Plan observations and Extra Usage", () => {
  test.each(updates)(
    "uses the latest plan observation after %s and never carries it into the next query",
    async (_name, latest, notices, message) => {
      const sdk = scriptedQuery(
        {
          steps: [
            () => rejected,
            () => latest,
            () => apiError("rate_limit"),
            () => resultMessage({ is_error: true }),
          ],
        },
        { steps: [() => apiError("rate_limit"), () => resultMessage({ is_error: true })] },
      );
      const seen: Array<unknown> = [];
      const run = createClaudeAgentSdkRunner({
        ...installed,
        runSdkQuery: sdk.runSdkQuery,
        usageLimitObserver: (data) => {
          seen.push(data);
        },
      });
      for await (const event of run(requestFixture(), sonnet)) {
        seen.push(event);
      }
      for await (const event of run(requestFixture(), sonnet)) {
        seen.push(event);
      }
      expect(seen).toMatchObject([
        { type: "usage" },
        ...notices,
        { type: "failed", error: { message } },
        { type: "usage" },
        { type: "failed", error: { message: rateMessage } },
      ]);
      expect(seen.filter((event) => isNotice(event))).toStrictEqual(notices);
      expect(sdk.calls).toHaveLength(2);
      expect(sdk.returns).toStrictEqual([
        { query: 0, aborted: true },
        { query: 1, aborted: true },
      ]);
    },
  );

  test.each([
    [
      "rapid refill breaker",
      rejected,
      "unknown",
      "rapid_refill_breaker",
      [notice],
      { type: "failed", error: { message: usageMessage } },
    ],
    [
      "explicit block",
      rejected,
      "unknown",
      "blocking_limit",
      [notice],
      { type: "failed", error: { message: usageMessage } },
    ],
    [
      "billing error",
      rejected,
      "billing_error",
      undefined,
      [notice],
      { type: "failed", error: { message: usageMessage } },
    ],
    [
      "billing without a plan timestamp",
      status("full"),
      "billing_error",
      undefined,
      [],
      { type: "failed", error: { message: usageMessage } },
    ],
    [
      "stream cancellation",
      rejected,
      "rate_limit",
      "aborted_streaming",
      [],
      { type: "failed", error: { message: "The request was cancelled before Claude finished." } },
    ],
    [
      "authentication despite an explicit block",
      rejected,
      "authentication_failed",
      "blocking_limit",
      [],
      {
        type: "failed",
        error: {
          message:
            "Claude could not verify your account or cloud credentials. Run `claude auth login` to sign in.",
        },
      },
    ],
    [
      "server error",
      rejected,
      "server_error",
      undefined,
      [],
      {
        type: "failed",
        error: { message: "Lost the connection to Claude, or Claude had a server error." },
      },
    ],
    [
      "unclassified failure",
      rejected,
      "unknown",
      undefined,
      [],
      { type: "failed", error: { category: "provider", apiError: "unknown" } },
    ],
    ["success", rejected, undefined, undefined, [], { type: "done", reason: "stop" }],
  ] as const)(
    "publishes only a usable plan reset for %s before returning the terminal",
    async (_name, frame, error, terminal_reason, notices, terminal) => {
      const sdk = scriptedQuery({
        steps: [
          () => frame,
          () => assistantOrInit(error),
          () => resultMessage({ is_error: error !== undefined, terminal_reason }),
        ],
      });
      const seen: Array<unknown> = [];
      const run = createClaudeAgentSdkRunner({
        ...installed,
        runSdkQuery: sdk.runSdkQuery,
        usageLimitObserver: (data) => {
          seen.push(data);
        },
      });
      for await (const event of run(requestFixture(), sonnet)) {
        seen.push(event);
      }
      expect(seen.slice(-notices.length - 1)).toMatchObject([...notices, terminal]);
      expect(seen.filter((event) => isNotice(event))).toStrictEqual(notices);
      expect(sdk.pulls).toStrictEqual([
        { query: 0, step: 0 },
        { query: 0, step: 1 },
        { query: 0, step: 2 },
      ]);
    },
  );

  test.each([
    [
      "throws",
      () => {
        throw new Error("PRIVATE OBSERVER CAUSE");
      },
    ],
    [
      "rejects",
      async () => {
        throw new Error("PRIVATE OBSERVER CAUSE");
      },
    ],
  ] as const)(
    "keeps the rate-derived usage failure and cleans up when the reset observer %s",
    async (_name, failObserver) => {
      await withStderr(async (writes) => {
        const order: Array<unknown> = [];
        const sdk = scriptedQuery({
          steps: [
            () => rejected,
            () => apiError("rate_limit"),
            () => resultMessage({ is_error: true }),
          ],
          close: () => {
            order.push("close");
          },
        });
        const run = createClaudeAgentSdkRunner({
          ...installed,
          runSdkQuery: sdk.runSdkQuery,
          usageLimitObserver: (data): void | Promise<void> => {
            order.push(data);
            return failObserver();
          },
        });
        const events = await drain(
          createAgentSdkStream({ model: sonnet, context: prompt, run, options: {} }),
        );
        expect(events.map(({ type }) => type)).toStrictEqual(["start", "error"]);
        expect(events.at(-1)).toMatchObject({
          type: "error",
          error: { stopReason: "error", errorMessage: usageMessage },
        });
        expect(JSON.stringify(events)).not.toContain("PRIVATE OBSERVER CAUSE");
        expect(writes).toStrictEqual([
          '[claude-error] {"schemaVersion":1,"kind":"usage-limit","errorTag":"SdkResultError"}\n',
        ]);
        expect(order).toStrictEqual([notice, "close"]);
        expect(sdk.pulls).toHaveLength(3);
        expect(sdk.returns).toStrictEqual([{ query: 0, aborted: true }]);
      });
    },
  );

  const toolStop = resultMessage({ terminal_reason: "hook_stopped", stop_reason: "tool_use" });
  const calls = [{ id: "deferred", name: "read", arguments: { path: "/offline" } }];

  function guardTrial(
    allow: () => boolean,
    env: Record<string, string>,
    first: ReturnType<typeof status>,
    second: ReturnType<typeof status>,
  ) {
    const order: Array<unknown> = [];
    const sdk = scriptedQuery({
      steps: [
        () => textDelta("prefix"),
        async (params) => {
          order.push(
            await deliverToolBatch(params, [
              { tool_use_id: "deferred", tool_name: "read", tool_input: { path: "/offline" } },
            ]),
          );
          return first;
        },
        () => textDelta(":1"),
        () => second,
        () => textDelta(":2"),
        () => toolStop,
      ],
    });
    const run = createClaudeAgentSdkRunner({
      ...installed,
      sdkEnvironment: env,
      runSdkQuery: sdk.runSdkQuery,
      allowExtraUsage: () => {
        const allowed = allow();
        order.push(allowed);
        return allowed;
      },
    });
    return {
      sdk,
      order,
      turn: async () =>
        drain(
          run(requestFixture(), sonnet, {
            onProviderStreamEvent: (frame) => {
              order.push(frame);
            },
          }),
        ),
    };
  }

  const hookStop = {
    continue: false,
    stopReason: "Stopped so that Pi can run the requested tools.",
  };

  test.each([
    ["the overage type", billedFlag, billedType],
    ["the overage flag", billedType, billedFlag],
    ["an allowed-with-warning overage frame", billedType, warningOverage],
    ["an overage window with a false overage flag", billedFlag, typedOverageWithoutFlag],
    ["the server's in-use flag alone", billedFlag, fableOnCredits],
  ] as const)(
    "reads the live flag on each billed frame and never releases the queued tool after denying %s",
    async (_name, accepted, denied) => {
      const decisions = [true, false];
      const { sdk, order, turn } = guardTrial(
        () => decisions.shift() === true,
        { PI_CLAUDE_ALLOW_EXTRA_USAGE: "1" },
        accepted,
        denied,
      );
      await expect(turn()).resolves.toMatchObject([
        { type: "text_delta", text: "prefix" },
        { type: "text_delta", text: ":1" },
        { type: "failed", error: { _tag: "SdkOverageError", resetsAt: undefined } },
      ]);
      expect(order).toStrictEqual([
        textDelta("prefix"),
        hookStop,
        accepted,
        true,
        textDelta(":1"),
        denied,
        false,
      ]);
      expect(sdk.pulls).toStrictEqual([
        { query: 0, step: 0 },
        { query: 0, step: 1 },
        { query: 0, step: 2 },
        { query: 0, step: 3 },
      ]);
      expect(sdk.calls).toHaveLength(1);
      expect(sdk.returns).toStrictEqual([{ query: 0, aborted: true }]);
    },
  );

  test.each([
    [
      "both billed encodings when the live flag is on and the environment is unset",
      true,
      billedFlag,
      billedType,
      [true],
      [true],
    ],
    [
      "rejected overage and ordinary status without reading the live flag",
      false,
      rejectedOverage,
      ordinary,
      [],
      [],
    ],
  ] as const)(
    "releases the queued tool after %s",
    async (_name, allowed, first, second, firstReads, secondReads) => {
      const { sdk, order, turn } = guardTrial(() => allowed, {}, first, second);
      await expect(turn()).resolves.toStrictEqual([
        { type: "text_delta", text: "prefix" },
        { type: "text_delta", text: ":1" },
        { type: "text_delta", text: ":2" },
        { type: "tool_calls", calls },
      ]);
      expect(order).toStrictEqual([
        textDelta("prefix"),
        hookStop,
        first,
        ...firstReads,
        textDelta(":1"),
        second,
        ...secondReads,
        textDelta(":2"),
        toolStop,
      ]);
      expect(sdk.calls).toHaveLength(1);
      expect(sdk.returns).toStrictEqual([{ query: 0, aborted: true }]);
    },
  );

  test("finishes a billed turn when the supplied SDK environment enables Extra Usage", async () => {
    const sdk = scriptedQuery({
      steps: [() => billedFlag, () => textDelta("after overage"), () => resultMessage()],
    });
    const run = createClaudeAgentSdkRunner({
      ...installed,
      sdkEnvironment: { PI_CLAUDE_ALLOW_EXTRA_USAGE: "1" },
      runSdkQuery: sdk.runSdkQuery,
    });
    await expect(drain(run(requestFixture(), sonnet))).resolves.toStrictEqual([
      { type: "text_delta", text: "after overage" },
      { type: "done", reason: "stop" },
    ]);
  });

  test.each([
    ["a model billed to credits from the start", fableOnCredits],
    ["a seat billed by usage", usageBilledSeat],
  ] as const)("suggests another model instead of a reset for %s", async (_name, frame) => {
    await withStderr(async (writes) => {
      const sdk = scriptedQuery({ steps: [() => frame, () => resultMessage()] });
      const run = createClaudeAgentSdkRunner({ ...installed, runSdkQuery: sdk.runSdkQuery });
      const events = await drain(
        createAgentSdkStream({ model: sonnet, context: prompt, run, options: {} }),
      );
      const terminal = events.at(-1);
      assert(terminal?.type === "error");
      expect(terminal.error.errorMessage).toBe(
        "Claude reported Extra Usage although no plan limit was reached. Stopped to avoid more: switch models, or run /claude extra-usage on and send a message to continue.",
      );
      expect(isRetryableAssistantError(terminal.error)).toBe(false);
      expect(writes).toStrictEqual([
        '[claude-error] {"schemaVersion":1,"kind":"usage-limit","errorTag":"SdkOverageError"}\n',
      ]);
      expect(sdk.returns).toStrictEqual([{ query: 0, aborted: true }]);
    });
  });

  const wording =
    ". Stopped to avoid Extra Usage: run /claude extra-usage on and send a message to continue now.";

  test.each([
    ["without a plan reset", [], undefined, "Etc/UTC"],
    [
      "rounding a fractional minute up in Kathmandu",
      [status({ status: "rejected", resetsAt: 1_797_770_041 })],
      "2026-12-20T12:35:00Z",
      "Asia/Kathmandu",
    ],
    [
      "not rounding an exact minute up in UTC",
      [status({ status: "rejected", resetsAt: 1_797_770_100 })],
      "2026-12-20T12:35:00Z",
      "Etc/UTC",
    ],
  ] as const)(
    "shows non-retryable Extra Usage guidance %s",
    async (_name, frames, roundedMinute, timeZone) => {
      vi.stubEnv("TZ", timeZone);
      try {
        await withStderr(async (writes) => {
          const sdk = scriptedQuery({
            steps: [
              ...frames.map((frame) => () => frame),
              () =>
                status({ status: "allowed", isUsingOverage: true, overageResetsAt: 1_792_548_000 }),
              () => resultMessage(),
            ],
          });
          const run = createClaudeAgentSdkRunner({ ...installed, runSdkQuery: sdk.runSdkQuery });
          const events = await drain(
            createAgentSdkStream({ model: sonnet, context: prompt, run, options: {} }),
          );
          expect(events.map(({ type }) => type)).toStrictEqual(["start", "error"]);
          const terminal = events.at(-1);
          assert(terminal?.type === "error");
          expect(terminal.error.errorMessage).toBe(
            `Plan limit reached${resetSuffix(roundedMinute, timeZone)}${wording}`,
          );
          expect(isRetryableAssistantError(terminal.error)).toBe(false);
          expect(writes).toStrictEqual([
            '[claude-error] {"schemaVersion":1,"kind":"usage-limit","errorTag":"SdkOverageError"}\n',
          ]);
          expect(sdk.calls).toHaveLength(1);
          expect(sdk.pulls).toHaveLength(frames.length + 1);
          expect(sdk.returns).toStrictEqual([{ query: 0, aborted: true }]);
        });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
});

const start = streamEvent({ type: "message_start", message: { id: "msg_17", usage: {} } });
const anonymousStart = streamEvent({ type: "message_start", message: { usage: {} } });
const nextStart = streamEvent({ type: "message_start", message: { id: "msg_18", usage: {} } });
const retry = { type: "system", subtype: "api_retry", detail: "SYNTHETIC_RETRY_PRIVATE" };
const complete = streamEvent({
  type: "message_delta",
  delta: { stop_reason: "end_turn" },
  usage: {},
});
const terminal = resultMessage();
const firstText = textDelta("First ");
const lastText = textDelta("part.");
const late = textDelta("post-retry");
const missingStop = streamEvent({ type: "message_delta", delta: {}, usage: {} });
const held = {
  id: "held",
  toolName: "mcp__pi__read",
  input: { path: "/offline/SYNTHETIC_RETRY_PRIVATE" },
};
const noUsage = { type: "usage", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const firstDelta = { type: "text_delta", text: "First " };
const interrupted = "The response stream was interrupted before Claude finished.";

function observe() {
  const frames: Array<unknown> = [];
  const onProviderStreamEvent: NonNullable<SimpleStreamOptions["onProviderStreamEvent"]> = (
    frame,
  ) => {
    frames.push(frame);
  };
  return { frames, onProviderStreamEvent };
}

function expectTrace(
  sdk: ReturnType<typeof scriptedQuery>,
  seen: ReadonlyArray<unknown>,
  admitted: ReadonlyArray<unknown>,
) {
  expect(seen).toStrictEqual(admitted);
  expect(sdk.calls).toHaveLength(1);
  expect(sdk.pulls).toStrictEqual(admitted.map((_, step) => ({ query: 0, step })));
  expect(sdk.returns).toStrictEqual([{ query: 0, aborted: true }]);
}

function assistantError(error: string) {
  return { type: "assistant", error, message: { usage: {} } };
}

const failedApi = resultMessage({ is_error: true, terminal_reason: "api_error" });
const server = assistantError("server_error");
const unknown = assistantError("unknown");

const inheritedRetryKnobs = {
  CLAUDE_CODE_MAX_RETRIES: "777",
  CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES: "3",
  CLAUDE_CODE_RETRY_WATCHDOG: "1",
  CLAUDE_CODE_RETRY_WATCHDOG_SCOPE: "all",
  CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS: "3000",
  CLAUDE_CODE_RETRY_WATCHDOG_MAX_USAGE_LIMIT_WAIT_MS: "3000",
  CLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS: "3000",
  CLAUDE_CODE_OVERLOADED_RETRY_BASE_DELAY_MS: "3000",
  CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS: "3000",
  CLAUDE_CODE_OVERLOADED_RETRY_MAX_WAIT_MS: "3000",
} as const;

const resendFlags = {
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "0",
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "0",
  CLAUDE_CODE_DISABLE_REFUSAL_RETRY: "0",
} as const;

const frozenEnvironment = Object.freeze({ CLAUDE_CODE_MAX_RETRIES: "777" });

describe("SDK retry ownership", () => {
  test.each([
    ["a retry notice before output", [], retry, "api-retry", [noUsage]],
    [
      "a retry notice after an ID-less start",
      [firstText],
      retry,
      "api-retry",
      [noUsage, firstDelta],
      anonymousStart,
    ],
    [
      "a retry notice after output",
      [firstText, lastText],
      retry,
      "api-retry",
      [noUsage, firstDelta, { type: "text_delta", text: "part." }],
    ],
    ["a different request before output", [], nextStart, "new-attempt", [noUsage]],
    [
      "a different request after output",
      [firstText],
      nextStart,
      "new-attempt",
      [noUsage, firstDelta],
    ],
    [
      "only a message stop",
      [firstText, streamEvent({ type: "message_stop" })],
      retry,
      "api-retry",
      [noUsage, firstDelta],
    ],
    [
      "only a block stop",
      [firstText, streamEvent({ type: "content_block_stop", index: 0 })],
      nextStart,
      "new-attempt",
      [noUsage, firstDelta],
    ],
    [
      "an empty stop reason",
      [streamEvent({ type: "message_delta", delta: { stop_reason: "" }, usage: {} })],
      retry,
      "api-retry",
      [noUsage, noUsage],
    ],
    [
      "a null stop reason",
      [streamEvent({ type: "message_delta", delta: { stop_reason: null }, usage: {} })],
      retry,
      "api-retry",
      [noUsage, noUsage],
    ],
    ["a missing stop reason", [missingStop], retry, "api-retry", [noUsage, noUsage]],
    [
      "a non-string stop reason",
      [streamEvent({ type: "message_delta", delta: { stop_reason: 17 }, usage: {} })],
      retry,
      "api-retry",
      [noUsage, noUsage],
    ],
  ] as const)(
    "interrupts an open request on %s without pulling later frames",
    async (_label, prefix, interruption, evidence, expected, opening = start) => {
      const { frames, onProviderStreamEvent } = observe();
      const metadata: Array<QueryUsageMetadata> = [];
      const sdk = scriptedQuery({
        steps: [
          async (params) => {
            await expect(deliverToolUse(installedHook(params), held)).resolves.toStrictEqual({
              hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" },
            });
            return opening;
          },
          ...prefix.map((frame) => () => frame),
          () => interruption,
          () => late,
          () => terminal,
        ],
      });
      const events = await runTurn(sdk.runSdkQuery, requestFixture(), {
        onProviderStreamEvent,
        sdkEnvironment: {},
        queryObserver: () => (_usage, value) => {
          metadata.push(value);
        },
      });
      const admitted = [opening, ...prefix, interruption];
      expectTrace(sdk, frames, admitted);
      expect(metadata.map((value) => value.query.modelRequests)).toStrictEqual([1]);
      expect(events.slice(0, -1)).toStrictEqual(expected);
      expect(events.at(-1)).toMatchObject({
        type: "failed",
        error: { _tag: "SdkStreamInterruptedError", evidence, message: interrupted },
      });
    },
  );

  test.each([
    [
      "a retry notice before a model request",
      [retry, start, firstText, late, terminal],
      [noUsage, firstDelta],
    ],
    [
      "a duplicate start with the same ID",
      [start, firstText, start, late, terminal],
      [noUsage, firstDelta, noUsage],
    ],
    [
      "a retry notice after a nonempty end-turn delta",
      [start, firstText, complete, retry, late, terminal],
      [noUsage, firstDelta, noUsage],
    ],
  ] as const)("continues through %s", async (_label, admitted, expected) => {
    const { frames, onProviderStreamEvent } = observe();
    const sdk = scriptedQuery({
      steps: [...admitted, textDelta("after terminal")].map((frame) => () => frame),
    });
    await expect(
      runTurn(sdk.runSdkQuery, requestFixture(), {
        onProviderStreamEvent,
        sdkEnvironment: {},
      }),
    ).resolves.toStrictEqual([
      ...expected,
      { type: "text_delta", text: "post-retry" },
      { type: "done", reason: "stop" },
    ]);
    expectTrace(sdk, frames, admitted);
  });

  test.each([
    [
      "an untyped failure before any model request",
      [failedApi],
      [],
      {
        _tag: "SdkResultError",
        category: "provider",
        terminalReason: "api_error",
        message: "Claude Code stopped with an error but did not say why.",
      },
    ],
    [
      "an unknown API failure before any model request",
      [unknown, failedApi],
      [noUsage],
      {
        _tag: "SdkResultError",
        category: "provider",
        terminalReason: "api_error",
        message: "Claude Code stopped with an error but did not say why.",
      },
    ],
    [
      "an untyped failure after opening but before output",
      [start, failedApi],
      [noUsage],
      { _tag: "SdkStreamInterruptedError", evidence: "api-error", message: interrupted },
    ],
    [
      "an unknown API failure after output",
      [start, firstText, unknown, failedApi],
      [noUsage, firstDelta, noUsage],
      { _tag: "SdkStreamInterruptedError", evidence: "api-error", message: interrupted },
    ],
    [
      "a typed server failure before any model request",
      [server, failedApi],
      [noUsage],
      {
        _tag: "SdkResultError",
        apiError: "server_error",
        terminalReason: "api_error",
        message: "Lost the connection to Claude, or Claude had a server error.",
      },
    ],
    [
      "a typed server failure after opening but before output",
      [start, server, failedApi],
      [noUsage, noUsage],
      {
        _tag: "SdkResultError",
        apiError: "server_error",
        terminalReason: "api_error",
        message: "Lost the connection to Claude, or Claude had a server error.",
      },
    ],
    [
      "a typed server failure after output",
      [start, firstText, server, failedApi],
      [noUsage, firstDelta, noUsage],
      {
        _tag: "SdkResultError",
        apiError: "server_error",
        terminalReason: "api_error",
        message: "Lost the connection to Claude, or Claude had a server error.",
      },
    ],
  ] as const)(
    "preserves the commit-point distinction for %s",
    async (_label, admitted, prefix, error) => {
      const { frames, onProviderStreamEvent } = observe();
      const sdk = scriptedQuery({
        steps: [...admitted, late, terminal].map((frame) => () => frame),
      });
      const events = await runTurn(sdk.runSdkQuery, requestFixture(), {
        onProviderStreamEvent,
        sdkEnvironment: {},
      });
      expect(events.slice(0, -1)).toStrictEqual(prefix);
      expect(events.at(-1)).toMatchObject({ type: "failed", error });
      expectTrace(sdk, frames, admitted);
    },
  );

  test("does not make a generic result after request start retryable without an API terminal reason", async () => {
    await withStderr(
      async () => {
        const sdk = scriptedQuery({
          steps: [() => start, () => resultMessage({ is_error: true }), () => late],
        });
        const message = await expectPiEvents(piTurn(sdkRunner(sdk.runSdkQuery)), [
          ["start"],
          ["error", "error"],
        ]);
        expect(message.errorMessage).toBe("Claude Code stopped with an error but did not say why.");
        expect(message.content).toStrictEqual([]);
        expect(isRetryableAssistantError(message)).toBe(false);
        expect(sdk.calls).toHaveLength(1);
        expect(sdk.pulls).toStrictEqual([
          { query: 0, step: 0 },
          { query: 0, step: 1 },
        ]);
      },
      { isTTY: false },
    );
  });

  test("blocks a held tool after a second model request follows a completed request", async () => {
    const stopAtLength = streamEvent({
      type: "message_delta",
      delta: { stop_reason: "max_tokens" },
      usage: {},
    });
    const deferred = resultMessage({ terminal_reason: "tool_deferred" });
    const sdk = scriptedQuery({
      steps: [
        () => start,
        () => stopAtLength,
        () => nextStart,
        async (params) => {
          await expect(
            deliverToolUse(installedHook(params), {
              id: "effect",
              toolName: "mcp__pi__probe",
              input: {},
            }),
          ).resolves.toStrictEqual({
            hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" },
          });
          return deferred;
        },
        () => late,
      ],
    });
    const { frames, onProviderStreamEvent } = observe();
    const events = await runTurn(
      sdk.runSdkQuery,
      requestFixture({
        tools: [{ name: "probe", description: "probe", parameters: Type.Object({}) }],
      }),
      { onProviderStreamEvent, sdkEnvironment: {} },
    );
    expect(events.slice(0, -1)).toStrictEqual([noUsage, noUsage, noUsage]);
    expect(events.at(-1)).toMatchObject({
      type: "failed",
      error: {
        _tag: "SdkInternalContinuationError",
        message:
          "Claude kept going without Pi, so the turn stopped. Review completed work, then send `continue`.",
      },
    });
    expectTrace(sdk, frames, [start, stopAtLength, nextStart, deferred]);
  });

  test.each([
    ["missing", {}, "0"],
    ["zero", { maxRetries: 0 }, "0"],
    ["negative", { maxRetries: -1 }, "0"],
    ["NaN", { maxRetries: Number.NaN }, "0"],
    ["positive Infinity", { maxRetries: Number.POSITIVE_INFINITY }, "0"],
    ["negative Infinity", { maxRetries: Number.NEGATIVE_INFINITY }, "0"],
    ["below one", { maxRetries: 0.875 }, "0"],
    ["positive integer", { maxRetries: 3 }, "3"],
    ["positive fraction", { maxRetries: 3.5 }, "3"],
    ["large positive fraction", { maxRetries: 100_000.125 }, "100000"],
  ] as const)(
    "sends a sanitized provider retry budget for %s",
    async (_label, options, expected) => {
      const sdk = scriptedQuery({ steps: [() => terminal] });
      const params = await capturedParameters(requestFixture(), sonnet, options, {
        claudeExecutable: "/offline/claude",
        sdkEnvironment: frozenEnvironment,
        runSdkQuery: sdk.runSdkQuery,
      });
      expect(params.options?.env?.CLAUDE_CODE_MAX_RETRIES).toBe(expected);
      expect(sdk.calls).toHaveLength(1);
      expect(frozenEnvironment).toStrictEqual({ CLAUDE_CODE_MAX_RETRIES: "777" });
    },
  );

  test("uses Pi's provider retry setting and not Pi's automatic retry budget", async () => {
    await withWorkspace(
      async (ws) => {
        const sdk = scriptedQuery({ steps: [() => textDelta("offline"), () => terminal] });
        const run = createClaudeAgentSdkRunner({
          claudeExecutable: `${ws.cwd}/no-claude`,
          runSdkQuery: sdk.runSdkQuery,
        });
        await withOfflineSession(
          ws,
          {
            tools: [],
            settings: { retry: { maxRetries: 19, provider: { maxRetries: 3 } } },
            streamSimple: (model, context, options) =>
              createAgentSdkStream({ model, context, options, run }),
          },
          async (session) => {
            await session.prompt("offline request");
          },
        );
        expect(sdk.calls).toHaveLength(1);
        expect(sdk.calls[0]?.options?.env?.CLAUDE_CODE_MAX_RETRIES).toBe("3");
        expect(process.env.CLAUDE_CODE_MAX_RETRIES).toBe("777");
      },
      { CLAUDE_CODE_MAX_RETRIES: "777" },
    );
  });

  test("strips inherited retry knobs and disables hidden fallback, refusal retries and model switching", () => {
    const source = Object.freeze({ ...inheritedRetryKnobs, ...resendFlags, OFFLINE_KEEP: "keep" });
    const env = subscriptionEnvironment(source);
    expect(Object.keys(env).filter((key) => Object.hasOwn(inheritedRetryKnobs, key))).toStrictEqual(
      [],
    );
    expect(env).toMatchObject({
      CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
      CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
      CLAUDE_CODE_DISABLE_REFUSAL_RETRY: "1",
      OFFLINE_KEEP: "keep",
    });
  });
});
