import { Effect } from "effect";
import { assert, describe, expect, test } from "vitest";
import type { BridgeEvent } from "../bridge";
import type { CacheDiagnostic } from "../cache-tracker";
import { createCacheDiagnosticTracker } from "../cache-tracker";
import { effectiveResultCategory } from "../sdk/result-failure";
import type { RunSdkQuery, UsageLimitObservation } from "../sdk/runner";
import {
  deliverToolUse,
  installedHook,
  requestFixture,
  resultMessage,
  streamEvent,
} from "./fixtures";
import { expectResultFailure, failureOf, queryWith, runTurn } from "./runner-fixture";

const INVALID_CALL = { name: "pi_call", arguments: {} };

type QueryFailure = "start" | "iterate" | "protocol" | "missing-result";

function failingQuery(failure: QueryFailure): RunSdkQuery {
  return () => {
    if (failure === "start") {
      throw new Error("private start error");
    }

    return (async function* () {
      if (failure === "iterate") {
        throw new Error("private iteration error");
      }

      if (failure === "protocol") {
        yield streamEvent({ type: "message_delta", usage: { input_tokens: "private usage" } });
      }

      if (failure === "missing-result") {
        yield { type: "system", private: "ignored" };
      }
    })();
  };
}

async function diagnose(...messages: ReadonlyArray<unknown>): Promise<Array<CacheDiagnostic>> {
  return diagnoseQuery(queryWith([], ...messages));
}

async function diagnoseQuery(runSdkQuery: RunSdkQuery): Promise<Array<CacheDiagnostic>> {
  const diagnostics: Array<CacheDiagnostic> = [];
  await runTurn(runSdkQuery, requestFixture({ cacheBreakpoints: [0] }), {
    cacheDiagnostics: Effect.runSync(
      createCacheDiagnosticTracker((diagnostic) => {
        diagnostics.push(diagnostic);
      }),
    ),
  });

  return diagnostics;
}

async function observeUsageLimits(...messages: ReadonlyArray<unknown>) {
  const observations: Array<UsageLimitObservation> = [];

  const events = await runTurn(queryWith([], ...messages), requestFixture(), {
    usageLimitObserver: (observation) => {
      observations.push(observation);
    },
  });

  return { events, observations };
}

function rateLimitEvent(info: {
  readonly status: string;
  readonly resetsAt?: number;
  readonly rateLimitType?: string;
}) {
  return { type: "rate_limit_event", rate_limit_info: info, uuid: "u", session_id: "s" };
}

const usageLimitResult = resultMessage({ is_error: true, terminal_reason: "blocking_limit" });

function throwUsageObserver(): void {
  throw new Error("private observer failure");
}

async function rejectUsageObserver(): Promise<void> {
  throw new Error("private observer rejection");
}

function failedOf(events: ReadonlyArray<BridgeEvent>) {
  const failed = events.filter((event) => event.type === "failed");
  expect(failed).toHaveLength(1);
  const [event] = failed;
  assert(event?.type === "failed");

  return event.error;
}

describe("usage limit observation", () => {
  test.each([
    ["throws", throwUsageObserver],
    ["rejects", rejectUsageObserver],
  ] as const)(
    "isolates an observer that %s and still closes the query",
    async (_name, usageLimitObserver) => {
      let closed = false;
      let signal: AbortSignal | undefined;

      const events = await runTurn(
        (params) => {
          signal = params.options?.abortController?.signal;

          return (async function* () {
            try {
              yield rateLimitEvent({ status: "rejected", resetsAt: 1_792_548_000 });
              yield usageLimitResult;
              throw new Error("must not read after result");
            } finally {
              closed = true;
            }
          })();
        },
        requestFixture(),
        { usageLimitObserver },
      );

      expectResultFailure(failureOf(events), { category: "usage-limit" });
      expect(events.filter((event) => event.type === "failed")).toHaveLength(1);
      expect(closed).toBe(true);
      expect(signal?.aborted).toBe(true);
    },
  );

  test.each([["a malformed event", [{ type: "rate_limit_event", rate_limit_info: "full" }]]])(
    "reports nothing for %s",
    async (_name, preamble) => {
      const { events, observations } = await observeUsageLimits(...preamble, usageLimitResult);

      expect(failureOf(events)).toMatchObject({ category: "usage-limit" });
      expect(observations).toStrictEqual([]);
    },
  );

  test.each([
    ["rapid-refill terminal", "rapid_refill_breaker", "unknown", true],
    ["billing API error", undefined, "billing_error", true],

    ["cancellation over earlier rate limit", "aborted_streaming", "rate_limit", false],

    ["unclassified terminal", undefined, "unknown", false],
  ])("uses effective error classification: %s", async (_name, terminalReason, apiError, notify) => {
    const { observations } = await observeUsageLimits(
      rateLimitEvent({ status: "rejected", resetsAt: 1_792_548_000 }),
      { type: "assistant", message: { usage: {} }, error: apiError },
      resultMessage({ is_error: true, terminal_reason: terminalReason }),
    );

    expect(observations).toHaveLength(Number(notify));
    expect(observations.every(({ resetsAt }) => resetsAt === 1_792_548_000_000)).toBe(true);
  });
});

describe("rate-limit classification", () => {
  const rateLimitError = { type: "assistant", message: { usage: {} }, error: "rate_limit" };

  test("a rate_limit error without a rejected window is a transient rate-limit", async () => {
    const { events, observations } = await observeUsageLimits(
      rateLimitError,
      resultMessage({ is_error: true }),
    );

    const error = failedOf(events);
    assert(error._tag === "SdkResultError");
    expect(error).toMatchObject({ apiError: "rate_limit" });
    expect(effectiveResultCategory(error.category, error.apiError)).toBe("rate-limit");
    expect(error.message).toBe("Claude hit a rate limit: too many requests in a short time.");
    expect(observations).toStrictEqual([]);
  });

  test("a rejected window with a reset time is usage-limit and published", async () => {
    const { events, observations } = await observeUsageLimits(
      rateLimitEvent({ status: "rejected", resetsAt: 1_792_548_000 }),
      rateLimitError,
      resultMessage({ is_error: true }),
    );

    const error = failedOf(events);
    assert(error._tag === "SdkResultError");
    expect(error).toMatchObject({ category: "usage-limit", apiError: "rate_limit" });
    expect(effectiveResultCategory(error.category, error.apiError)).toBe("usage-limit");
    expect(error.message).toBe(
      "Claude usage or billing limit reached; `/claude usage` shows your limits.",
    );
    expect(observations).toStrictEqual([{ resetsAt: 1_792_548_000_000 }]);
  });
});

describe("cache diagnostics", () => {
  const usage = streamEvent({
    type: "message_delta",
    usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 95 },
  });

  test("records the request and the final usage of a completed turn", async () => {
    await expect(diagnose(usage, resultMessage())).resolves.toMatchObject([
      { type: "request", turn: 1, model: "claude/claude-5.5-sonnet", breakpoints: [0] },
      { type: "usage", turn: 1, input: 5, cacheRead: 95, cacheReadPercent: 95 },
    ]);
  });

  test("records internal round-trips, side-model totals and error results without any payloads", async () => {
    const diagnostics = await diagnoseQuery(async function* fakeQuery(params) {
      const hook = installedHook(params);
      await deliverToolUse(hook, { id: "private denied id", input: INVALID_CALL });
      await deliverToolUse(hook, {
        id: "private top id",
        toolName: "private tool",
        input: { secret: true },
      });
      yield streamEvent({
        type: "content_block_start",
        content_block: { type: "tool_use", name: "private tool" },
      });
      yield {
        type: "assistant",
        message: {
          usage: { input_tokens: 5 },
          content: [
            { type: "tool_use", name: "private name", input: { secret: true } },
            { type: "tool_use", name: "private name2", input: {} },
          ],
        },
        error: "rate_limit",
      };
      yield {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              is_error: true,
              content: "private error",
              tool_use_id: "private id",
            },
            { type: "tool_result", is_error: false, content: "private success" },
          ],
        },
        tool_use_result: { private: "output" },
      };
      yield {
        type: "assistant",
        message: {
          usage: { input_tokens: 8 },
          content: [{ type: "tool_use", input: { private: true } }],
        },
        error: "authentication_failed",
      };
      yield resultMessage({
        num_turns: 3,
        usage: { input_tokens: 20, cache_read_input_tokens: 100 },
        modelUsage: {
          sonnet: { inputTokens: 20, cacheReadInputTokens: 100, cacheCreationInputTokens: 0 },
          "private custom routing": {
            inputTokens: 7,
            cacheReadInputTokens: 8,
            cacheCreationInputTokens: 9,
          },
        },
      });
    });

    expect(diagnostics.at(-1)).toMatchObject({
      type: "usage",
      input: 20,
      cacheRead: 100,
      promptTokens: 120,
      query: {
        outcome: "failed",
        numTurns: 3,
        models: [
          { model: "sonnet", promptTokens: 120 },
          { model: "unknown-2", promptTokens: 24 },
        ],
        apiError: "authentication_failed",
        assistantToolUses: 3,
        maxAssistantToolUses: 2,
        errorToolResults: 1,
        invalidGatewayCalls: 0,
        unexpectedToolCalls: 2,
        fallbackCalls: 0,
      },
    });
    expect(JSON.stringify(diagnostics)).not.toContain("private");
  });

  test.each(["missing-result"] as const)(
    "records safe diagnostics even when failure at %s has no usage",
    async (failure) => {
      const diagnostics = await diagnoseQuery(failingQuery(failure));
      expect(diagnostics).toMatchObject([
        { type: "request" },
        { type: "query", query: { outcome: "failed" } },
      ]);
      expect(JSON.stringify(diagnostics)).not.toContain("private");
    },
  );

  test("malformed optional query metadata cannot fail an otherwise valid turn", async () => {
    const diagnostics = await diagnose(
      resultMessage({
        num_turns: "private",
        modelUsage: {
          "private model": {
            inputTokens: -1,
            cacheReadInputTokens: "private count",
            cacheCreationInputTokens: null,
            canonicalModel: { private: true },
          },
        },
        usage: { input_tokens: 12 },
      }),
    );

    expect(diagnostics.at(-1)).toMatchObject({
      type: "usage",
      input: 12,
      query: {
        outcome: "completed",
        models: [{ model: "unknown-1" }],
      },
    });
    expect(diagnostics.at(-1)).not.toHaveProperty("query.numTurns");
    expect(JSON.stringify(diagnostics)).not.toContain("private");
  });
});
