import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { AssistantMessage, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { Effect } from "effect";
import { afterEach, assert, beforeEach, describe, expect, test, vi } from "vitest";
import { createAgentSdkStream } from "../bridge";
import type { AgentSdkRun, BridgeEvent } from "../bridge";
import { blockedUntil, ClaudeUsageQueries } from "../sdk-usage";
import type { StartClaudeUsageQuery, UsageLookup } from "../sdk-usage";
import { createPlanLimitedRunner } from "../sdk/plan-limits";
import {
  contextFixture,
  drain,
  modelFixture,
  requestFixture,
  resultMessage,
  sonnet,
  unsettled,
} from "./fixtures";
import { withStderr } from "./support/diagnostics";
import { scriptedQuery } from "./support/sdk";
import type { SdkScript } from "./support/sdk";

const now = Date.parse("2026-12-20T12:00:00Z");
const currentReset = 1_799_996_400_000;
const graceBoundary = 1_797_767_880_000;
const stale = 1_797_767_879_999;
const opus = modelFixture({ id: "claude-opus" });
const billingStop = resultMessage({ is_error: true, terminal_reason: "blocking_limit" });
const blocked = { type: "failed", error: { _tag: "SdkResultError", category: "usage-limit" } };
const overage = { type: "failed", error: { _tag: "SdkOverageError" } };
const cancelled = {
  type: "failed",
  error: { _tag: "SdkQueryError", operation: "start", reason: { _tag: "Cancelled" } },
};
const done = { type: "done", reason: "stop" };
const report = (resetsAt: number) => ({ resetsAt });
const prompt = contextFixture({ messages: [{ role: "user", content: "offline request" }] });
const init = { type: "system", subtype: "init", claude_code_version: "2.1.317" };
const billed = {
  type: "rate_limit_event",
  rate_limit_info: { status: "allowed", isUsingOverage: true, overageResetsAt: 2_000_000_000 },
};
const rejected = (fields: object) => ({
  type: "rate_limit_event",
  rate_limit_info: { status: "rejected", ...fields },
});
const success = { steps: [() => resultMessage()] };
const stop = { steps: [() => billingStop] };
const close = async () => undefined;
const usage = (start: StartClaudeUsageQuery) =>
  blockedUntil(sonnet.id).pipe(Effect.provide(ClaudeUsageQueries.fromStart(start)));
const readFailure = () =>
  usage(() => ({
    readUsage: async () => {
      throw new Error("PRIVATE READ CAUSE");
    },
    close,
  }));
const unavailable = () =>
  usage(() => ({
    readUsage: async () => ({
      rate_limits_available: false,
      subscription_type: null,
      rate_limits: null,
    }),
    close,
  }));
const cannotStart = () =>
  usage(() => {
    throw new Error("PRIVATE START CAUSE");
  });
const cannotParse = () => usage(() => ({ readUsage: async () => "PRIVATE PARSE CAUSE", close }));

const invalidUtilization = (utilization: number) =>
  usage(() => ({
    readUsage: async () => ({
      rate_limits_available: true,
      subscription_type: "max",
      rate_limits: { five_hour: { utilization, resets_at: "2026-12-21T12:00:00Z" } },
    }),
    close,
  }));

function plan(
  scripts: ReadonlyArray<SdkScript>,
  ...answers: ReadonlyArray<ReturnType<UsageLookup>>
) {
  const sdk = scriptedQuery(...scripts);
  const lookup = vi.fn<UsageLookup>(() =>
    Effect.die(new Error("test setup: unexpected plan lookup")),
  );
  for (const answer of answers) {
    lookup.mockReturnValueOnce(answer);
  }
  const publish = vi.fn<(notice: { resetsAt: number }) => void>();
  const state = { extra: false };
  const runPlan = createPlanLimitedRunner({
    claudeExecutable: "/offline/claude",
    sdkEnvironment: {},
    runSdkQuery: sdk.runSdkQuery,
    allowExtraUsage: () => state.extra,
    usageLookup: lookup,
  });
  async function* run(...args: Parameters<AgentSdkRun>): AsyncIterable<BridgeEvent> {
    for await (const event of runPlan(...args)) {
      if (event.type === "failed" && event.resetsAt !== undefined) {
        publish(report(event.resetsAt));
      }
      yield event;
    }
  }
  return {
    sdk,
    lookup,
    publish,
    state,
    run,
    turn: async (model = sonnet, options?: SimpleStreamOptions) =>
      drain(run(requestFixture(), model, options)),
  };
}

function gate() {
  const entered = Promise.withResolvers<undefined>();
  const answer = Promise.withResolvers<number>();
  return {
    entered: entered.promise,
    resolve: answer.resolve,
    effect: Effect.promise(async () => {
      entered.resolve(undefined);
      return answer.promise;
    }),
  };
}

describe("Plan-limited turns", () => {
  beforeEach(() => vi.useFakeTimers({ now }));
  afterEach(() => vi.useRealTimers());

  test.each([
    [
      "the current lookup at the grace boundary over the rejected event",
      [rejected({ resetsAt: 1000, overageResetsAt: 2000 })],
      Effect.succeed(graceBoundary),
      billingStop,
      [report(1_797_767_880_000)],
      blocked,
    ],
    [
      "the rejected event over a stale lookup",
      [rejected({ resetsAt: 1000, overageResetsAt: 2000 })],
      Effect.succeed(stale),
      billingStop,
      [report(1_000_000)],
      blocked,
    ],
    [
      "the rejected event when the lookup read fails",
      [rejected({ resetsAt: 1000, overageResetsAt: 2000 })],
      readFailure(),
      billingStop,
      [report(1_000_000)],
      blocked,
    ],
    [
      "the rejected event when usage is unavailable",
      [rejected({ resetsAt: 1000, overageResetsAt: 2000 })],
      unavailable(),
      billingStop,
      [report(1_000_000)],
      blocked,
    ],
    [
      "the rejected event in milliseconds when the lookup is clear",
      [rejected({ resetsAt: 1_792_548_000 })],
      Effect.succeed(0),
      billingStop,
      [report(1_792_548_000_000)],
      blocked,
    ],
    [
      "a positive stale lookup when no event provides a plan reset",
      [],
      Effect.succeed(stale),
      billingStop,
      [report(1_797_767_879_999)],
      blocked,
    ],
    ["no notice for a negative stale lookup", [], Effect.succeed(-1), billingStop, [], blocked],
    [
      "no notice for a rejected overage window",
      [rejected({ rateLimitType: "overage", resetsAt: 1000, overageResetsAt: 2000 })],
      Effect.succeed(0),
      billingStop,
      [],
      blocked,
    ],
    [
      "no notice for a billed frame with only an overage reset",
      [],
      Effect.succeed(0),
      billed,
      [],
      { type: "failed", error: { _tag: "SdkOverageError", resetsAt: undefined } },
    ],
    [
      "an earlier rejected plan reset when a billed frame stops a clear plan",
      [rejected({ resetsAt: 1_900_000_000 })],
      Effect.succeed(0),
      billed,
      [report(1_900_000_000_000)],
      { type: "failed", error: { _tag: "SdkOverageError", resetsAt: 1_900_000_000_000 } },
    ],
  ] as const)(
    "after stopping, reports %s",
    async (_name, frames, lookup, terminal, notices, failed) => {
      const fixture = plan(
        [{ steps: [...frames.map((frame) => () => frame), () => terminal] }],
        lookup,
      );
      const order: Array<unknown> = [];
      fixture.publish.mockImplementation((data) => {
        order.push(data);
      });
      for await (const event of fixture.run(requestFixture(), sonnet)) {
        order.push(event);
      }
      expect(order).toMatchObject([...notices, failed]);
      expect(fixture.publish.mock.calls).toStrictEqual(notices.map((data) => [data]));
      expect(fixture.lookup.mock.calls).toStrictEqual([["claude-sonnet"]]);
      expect(fixture.sdk.calls).toHaveLength(1);
      expect(fixture.sdk.returns).toStrictEqual([{ query: 0, aborted: true }]);
    },
  );

  test("stops directly billed turns without a plan check or a reset to wait for", async () => {
    const direct = {
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", isUsingOverage: false, overageInUse: true },
    };
    const fixture = plan([
      { steps: [() => rejected({ resetsAt: 1_900_000_000 }), () => direct] },
      success,
    ]);
    await expect(fixture.turn()).resolves.toMatchObject([
      { type: "failed", error: { _tag: "SdkOverageError", resetsAt: undefined, direct: true } },
    ]);
    await expect(fixture.turn()).resolves.toStrictEqual([done]);
    expect(fixture.lookup).not.toHaveBeenCalled();
    expect(fixture.publish).not.toHaveBeenCalled();
    expect(fixture.sdk.calls).toHaveLength(2);
    expect(fixture.sdk.returns[0]).toStrictEqual({ query: 0, aborted: true });
  });

  test("marks a paid stop before abort, refuses an abort-listener sibling, and publishes before failure and close", async () => {
    const order: Array<unknown> = [];
    const siblingCheck = gate();
    const stopCheck = gate();
    const sibling = Promise.withResolvers<Array<BridgeEvent>>();
    const releaseClose = Promise.withResolvers<undefined>();
    const firstLookup = Promise.withResolvers<boolean | undefined>();
    const unexpected = Promise.withResolvers<string>();
    const closeEntered = Promise.withResolvers<undefined>();
    const fixture = plan([
      {
        open: ({ options }) =>
          options?.abortController?.signal.addEventListener(
            "abort",
            () => {
              order.push("abort");
              sibling.resolve(fixture.turn());
            },
            { once: true },
          ),
        steps: [() => billed, () => resultMessage()],
        close: async () => {
          closeEntered.resolve(undefined);
          order.push("close");
          await releaseClose.promise;
        },
      },
      {
        open: () => {
          unexpected.resolve("second request");
        },
        steps: [() => resultMessage()],
      },
    ]);
    fixture.lookup
      .mockImplementationOnce(() => {
        order.push("lookup for sibling");
        firstLookup.resolve(fixture.sdk.calls[0]?.options?.abortController?.signal.aborted);
        return siblingCheck.effect;
      })
      .mockImplementationOnce(() => {
        order.push("lookup for stopped turn");
        return stopCheck.effect;
      });
    fixture.publish.mockImplementation((data) => {
      order.push(data);
    });
    const events = fixture.run(requestFixture(), sonnet)[Symbol.asyncIterator]();
    const terminal = events.next().then((event) => {
      order.push("failed");
      return event;
    });
    try {
      await expect(Promise.race([firstLookup.promise, unexpected.promise, terminal])).resolves.toBe(
        true,
      );
      await expect(
        Promise.race([stopCheck.entered, terminal, closeEntered.promise, unexpected.promise]),
      ).resolves.toBeUndefined();
      expect(order).toStrictEqual(["abort", "lookup for sibling", "lookup for stopped turn"]);
      expect(fixture.sdk.calls).toHaveLength(1);
      stopCheck.resolve(currentReset);
      const first = await Promise.race([terminal, closeEntered.promise]);
      expect(first).toMatchObject({
        value: { type: "failed", error: { _tag: "SdkOverageError", resetsAt: 1_799_996_400_000 } },
        done: false,
      });
      expect(order).toStrictEqual([
        "abort",
        "lookup for sibling",
        "lookup for stopped turn",
        { resetsAt: 1_799_996_400_000 },
        "failed",
      ]);
      siblingCheck.resolve(graceBoundary);
      await expect(sibling.promise).resolves.toMatchObject([blocked]);
      expect(order.at(-1)).toStrictEqual({ resetsAt: 1_797_767_880_000 });
      expect(fixture.lookup.mock.calls).toStrictEqual([["claude-sonnet"], ["claude-sonnet"]]);
      expect(fixture.sdk.calls).toHaveLength(1);
      expect(fixture.sdk.pulls).toStrictEqual([{ query: 0, step: 0 }]);
      expect(fixture.sdk.returns).toStrictEqual([]);
    } finally {
      siblingCheck.resolve(0);
      stopCheck.resolve(0);
      releaseClose.resolve(undefined);
      await events.return?.();
      await sibling.promise;
    }
    expect(fixture.sdk.returns).toStrictEqual([{ query: 0, aborted: true }]);
    expect(order.at(-1)).toBe("close");
  });

  test("cancels a pending after-stop lookup but keeps the original failure and closes the request", async () => {
    const checking = Promise.withResolvers<undefined>();
    const interrupted = vi.fn<() => void>();
    const pending = Effect.callback<number>(() => {
      checking.resolve(undefined);
      return Effect.sync(interrupted);
    });
    const fixture = plan([stop], pending);
    const caller = new AbortController();
    const turn = fixture.turn(sonnet, { signal: caller.signal });
    await checking.promise;
    expect(fixture.sdk.calls[0]?.options?.abortController?.signal.aborted).toBe(true);
    caller.abort();
    await expect(turn).resolves.toMatchObject([blocked]);
    expect(interrupted).toHaveBeenCalledTimes(1);
    expect(fixture.lookup.mock.calls).toStrictEqual([["claude-sonnet"]]);
    expect(fixture.publish).not.toHaveBeenCalled();
    expect(fixture.sdk.returns).toStrictEqual([{ query: 0, aborted: true }]);
  });

  test("aborting the preflight of a blocked model prevents a second request", async () => {
    const checking = Promise.withResolvers<undefined>();
    const interrupted = vi.fn<() => void>();
    const pending = Effect.callback<number>(() => {
      checking.resolve(undefined);
      return Effect.sync(interrupted);
    });
    const fixture = plan([stop, success], Effect.succeed(currentReset), pending);
    await expect(fixture.turn()).resolves.toMatchObject([blocked]);
    const caller = new AbortController();
    const turn = fixture.turn(sonnet, { signal: caller.signal });
    await checking.promise;
    caller.abort();
    await expect(turn).resolves.toMatchObject([cancelled]);
    expect(interrupted).toHaveBeenCalledTimes(1);
    expect(fixture.sdk.calls).toHaveLength(1);
  });

  test("cancels a live SDK pull without waiting for the provider or doing a plan lookup", async () => {
    const pulling = Promise.withResolvers<undefined>();
    const fixture = plan([
      {
        steps: [
          async () => {
            pulling.resolve(undefined);
            return unsettled();
          },
        ],
      },
    ]);
    const caller = new AbortController();
    const turn = fixture.turn(sonnet, { signal: caller.signal });
    await pulling.promise;
    caller.abort();
    expect(fixture.sdk.calls[0]?.options?.abortController?.signal.aborted).toBe(true);
    await expect(turn).resolves.toMatchObject([
      {
        type: "failed",
        error: { _tag: "SdkQueryError", operation: "iterate", reason: { _tag: "Cancelled" } },
      },
    ]);
    expect(fixture.lookup).not.toHaveBeenCalled();
    expect(fixture.publish).not.toHaveBeenCalled();
    expect(fixture.sdk.returns).toStrictEqual([{ query: 0, aborted: true }]);
  });

  test.each([
    {
      behavior: "throws",
      fail: () => {
        throw new Error("synthetic observer failure");
      },
    },
    { behavior: "returns", fail: () => undefined },
  ])("keeps the Pi usage-limit failure when local reset delivery $behavior", async ({ fail }) => {
    const sdk = scriptedQuery(stop, success);
    const notices: Array<{ resetsAt: number; failed: AssistantMessage }> = [];
    const run = createPlanLimitedRunner({
      claudeExecutable: "/offline/claude",
      sdkEnvironment: {},
      runSdkQuery: sdk.runSdkQuery,
      allowExtraUsage: () => false,
      usageLookup: () => Effect.succeed(currentReset),
    });
    const stream = () =>
      createAgentSdkStream({
        model: sonnet,
        context: prompt,
        options: {},
        run,
        publishReset: (resetsAt, failed) => {
          notices.push({ resetsAt, failed });
          fail();
        },
      });
    const results = await withStderr(async () => [
      await stream().result(),
      await stream().result(),
    ]);
    expect(results).toMatchObject(
      Array.from({ length: 2 }, () => ({
        stopReason: "error",
        errorMessage: "Claude usage or billing limit reached; `/claude usage` shows your limits.",
      })),
    );
    expect(notices.map(({ resetsAt }) => resetsAt)).toStrictEqual([currentReset, currentReset]);
    expect(notices[0]?.failed).toBe(results[0]);
    expect(notices[1]?.failed).toBe(results[1]);
    expect(sdk.calls).toHaveLength(1);
  });

  test("remembers separate model decisions across new stops and bypasses without clearing on Extra Usage", async () => {
    const fixture = plan(
      [stop, success, success, success, stop, success, success, success],
      ...[currentReset, now - 30_000, graceBoundary, stale, 0, currentReset, 0, 0].map((reset) =>
        Effect.succeed(reset),
      ),
    );
    await expect(fixture.turn()).resolves.toMatchObject([blocked]);
    await expect(fixture.turn()).resolves.toMatchObject([blocked]);
    fixture.state.extra = true;
    await expect(fixture.turn()).resolves.toStrictEqual([done]);
    fixture.state.extra = false;
    await expect(fixture.turn()).resolves.toMatchObject([blocked]);
    await expect(fixture.turn()).resolves.toStrictEqual([done]);
    await expect(fixture.turn()).resolves.toStrictEqual([done]);
    await expect(fixture.turn(opus)).resolves.toMatchObject([blocked]);
    await expect(fixture.turn()).resolves.toStrictEqual([done]);
    await expect(fixture.turn(opus)).resolves.toStrictEqual([done]);
    await expect(fixture.turn()).resolves.toStrictEqual([done]);
    expect(fixture.lookup.mock.calls).toStrictEqual([
      ["claude-sonnet"],
      ["claude-sonnet"],
      ["claude-sonnet"],
      ["claude-sonnet"],
      ["claude-opus"],
      ["claude-opus"],
      ["claude-sonnet"],
      ["claude-opus"],
    ]);
    expect(fixture.publish.mock.calls).toStrictEqual([
      [report(1_799_996_400_000)],
      [report(1_797_767_970_000)],
      [report(1_797_767_880_000)],
      [report(1_799_996_400_000)],
    ]);
    expect(fixture.sdk.calls.map(({ options }) => options?.model)).toStrictEqual([
      "sonnet",
      "sonnet",
      "sonnet",
      "sonnet",
      "opus",
      "sonnet",
      "opus",
      "sonnet",
    ]);
  });

  test("takes the changed Extra Usage flag into the next Pi stream on the same runner without resending", async () => {
    const billedThenDone = { steps: [() => init, () => billed, () => resultMessage()] };
    const fixture = plan([billedThenDone, billedThenDone], Effect.succeed(currentReset));
    const stream = async () =>
      drain(
        createAgentSdkStream({ model: sonnet, context: prompt, options: {}, run: fixture.run }),
      );
    await withStderr(async (writes) => {
      const first = await stream();
      expect(first.map(({ type }) => type)).toStrictEqual(["start", "error"]);
      expect(first.at(-1)).toMatchObject({ error: { content: [], stopReason: "error" } });
      fixture.state.extra = true;
      const second = await stream();
      expect(second.map(({ type }) => type)).toStrictEqual(["start", "done"]);
      expect(writes).toStrictEqual([
        '[claude-error] {"schemaVersion":1,"kind":"usage-limit","errorTag":"SdkOverageError"}\n',
      ]);
    });
    expect(fixture.lookup.mock.calls).toStrictEqual([["claude-sonnet"]]);
    expect(fixture.publish.mock.calls).toStrictEqual([[report(1_799_996_400_000)]]);
    expect(fixture.sdk.calls).toHaveLength(2);
    expect(fixture.sdk.pulls).toStrictEqual([
      { query: 0, step: 0 },
      { query: 0, step: 1 },
      { query: 1, step: 0 },
      { query: 1, step: 1 },
      { query: 1, step: 2 },
    ]);
  });

  test.each([
    ["read failures", readFailure, 60_000, 0, success, [done], 3, [[report(1_799_996_400_000)]]],
    [
      "read timeouts",
      () => usage(() => ({ readUsage: unsettled, close })),
      70_000,
      10_000,
      { steps: [() => billed] },
      [overage],
      4,
      [[report(1_799_996_400_000)]],
    ],
  ] as const)(
    "waits sixty seconds before retrying %s once and then sends with the guard still active",
    async (_name, temporary, retryAt, readTime, reply, terminal, lookupCount, notices) => {
      const fixture = plan(
        [stop, reply],
        Effect.succeed(currentReset),
        temporary(),
        temporary(),
        Effect.succeed(0),
      );
      await expect(fixture.turn()).resolves.toMatchObject([blocked]);
      const turn = fixture.turn();
      await vi.advanceTimersByTimeAsync(retryAt - 1);
      expect(fixture.lookup.mock.calls).toStrictEqual([["claude-sonnet"], ["claude-sonnet"]]);
      expect(fixture.sdk.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(readTime);
      expect(fixture.sdk.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(turn).resolves.toMatchObject(terminal);
      expect(fixture.lookup.mock.calls).toStrictEqual(
        Array.from({ length: lookupCount }, () => ["claude-sonnet"]),
      );
      expect(fixture.sdk.calls).toHaveLength(2);
      expect(fixture.publish.mock.calls).toStrictEqual(notices);
      expect(fixture.sdk.returns).toStrictEqual([
        { query: 0, aborted: true },
        { query: 1, aborted: true },
      ]);
    },
  );

  test("cancels during the retry pause without retrying or sending even after the deadline", async () => {
    const fixture = plan([stop], Effect.succeed(0), readFailure());
    await expect(fixture.turn()).resolves.toMatchObject([blocked]);
    const caller = new AbortController();
    const turn = fixture.turn(sonnet, { signal: caller.signal });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(fixture.lookup.mock.calls).toStrictEqual([["claude-sonnet"], ["claude-sonnet"]]);
    caller.abort();
    await expect(turn).resolves.toMatchObject([cancelled]);
    await vi.advanceTimersByTimeAsync(60_001);
    expect(fixture.lookup.mock.calls).toStrictEqual([["claude-sonnet"], ["claude-sonnet"]]);
    expect(fixture.sdk.calls).toHaveLength(1);
    expect(fixture.publish).not.toHaveBeenCalled();
  });

  test.each([
    [
      "start failure",
      cannotStart,
      "Could not start a Claude session to read usage. No request was sent.",
    ],
    [
      "parse failure",
      cannotParse,
      "Claude returned usage data in a format pi-claude does not recognize. No request was sent.",
    ],
    ["unavailable usage", unavailable, "Claude plan usage is unavailable. No request was sent."],
  ] as const)(
    "reports a non-retryable %s after a temporary check failure without sending or publishing",
    async (_name, permanent, message) => {
      const fixture = plan([stop, success], Effect.succeed(0), readFailure(), permanent());
      await expect(fixture.turn()).resolves.toMatchObject([blocked]);
      await withStderr(async (writes) => {
        const stream = drain(
          createAgentSdkStream({ model: sonnet, context: prompt, options: {}, run: fixture.run }),
        );
        await vi.advanceTimersByTimeAsync(59_999);
        expect(fixture.lookup).toHaveBeenCalledTimes(2);
        expect(fixture.sdk.calls).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        const events = await stream;
        expect(events.map(({ type }) => type)).toStrictEqual(["start", "error"]);
        const terminal = events.at(-1);
        assert(terminal?.type === "error");
        expect(terminal.error.errorMessage).toBe(message);
        expect(isRetryableAssistantError(terminal.error)).toBe(false);
        expect(writes).toStrictEqual([
          '[claude-error] {"schemaVersion":1,"kind":"provider","errorTag":"SdkResultError"}\n',
        ]);
      });
      expect(fixture.sdk.calls).toHaveLength(1);
      expect(fixture.publish).not.toHaveBeenCalled();
      await expect(fixture.turn()).resolves.toStrictEqual([done]);
      expect(fixture.lookup.mock.calls).toStrictEqual([
        ["claude-sonnet"],
        ["claude-sonnet"],
        ["claude-sonnet"],
      ]);
      expect(fixture.sdk.calls).toHaveLength(2);
    },
  );

  test.each([100.01, 101])(
    "does not send a request when Claude reports %s percent utilisation",
    async (utilization) => {
      const check = invalidUtilization(utilization);
      await expect(Effect.runPromise(check)).rejects.toMatchObject({
        _tag: "ClaudeUsageInspectionError",
        operation: "parse",
      });
      const fixture = plan([stop, success], Effect.succeed(0), check);
      await expect(fixture.turn()).resolves.toMatchObject([blocked]);
      await expect(fixture.turn()).resolves.toMatchObject([
        {
          type: "failed",
          error: {
            _tag: "SdkResultError",
            category: "provider",
            usageCheckProblem:
              "Claude returned usage data in a format pi-claude does not recognize. No request was sent.",
          },
        },
      ]);
      expect(fixture.sdk.calls).toHaveLength(1);
      expect(fixture.publish).not.toHaveBeenCalled();
    },
  );

  test("rechecks an older clear that finishes after a refusal and does not send on it", async () => {
    const old = gate();
    const newer = gate();
    const recheck = gate();
    const fixture = plan([stop], Effect.succeed(0), old.effect, newer.effect, recheck.effect);
    await expect(fixture.turn()).resolves.toMatchObject([blocked]);
    const early = fixture.turn();
    await old.entered;
    const late = fixture.turn();
    await newer.entered;
    try {
      newer.resolve(currentReset);
      await expect(late).resolves.toMatchObject([blocked]);
      expect(fixture.sdk.calls).toHaveLength(1);
      old.resolve(0);
      await expect(Promise.race([recheck.entered, early])).resolves.toBeUndefined();
      expect(fixture.sdk.calls).toHaveLength(1);
      recheck.resolve(currentReset);
      await expect(early).resolves.toMatchObject([blocked]);
      expect(fixture.sdk.calls).toHaveLength(1);
      expect(fixture.lookup.mock.calls).toStrictEqual(
        Array.from({ length: 4 }, () => ["claude-sonnet"]),
      );
      expect(fixture.publish.mock.calls).toStrictEqual([
        [report(1_799_996_400_000)],
        [report(1_799_996_400_000)],
      ]);
    } finally {
      old.resolve(0);
      newer.resolve(0);
      recheck.resolve(0);
      await Promise.all([early, late]);
    }
  });

  test("honors a clear that finishes first but checks again on the next turn after a refusal", async () => {
    const old = gate();
    const newer = gate();
    const fixture = plan(
      [stop, success],
      Effect.succeed(0),
      old.effect,
      newer.effect,
      Effect.succeed(currentReset),
    );
    await expect(fixture.turn()).resolves.toMatchObject([blocked]);
    const early = fixture.turn();
    await old.entered;
    const late = fixture.turn();
    await newer.entered;
    try {
      old.resolve(0);
      await expect(early).resolves.toStrictEqual([done]);
      expect(fixture.sdk.calls).toHaveLength(2);
      newer.resolve(currentReset);
      await expect(late).resolves.toMatchObject([blocked]);
      await expect(fixture.turn()).resolves.toMatchObject([blocked]);
      expect(fixture.sdk.calls).toHaveLength(2);
      expect(fixture.lookup.mock.calls).toStrictEqual(
        Array.from({ length: 4 }, () => ["claude-sonnet"]),
      );
      expect(fixture.publish.mock.calls).toStrictEqual([
        [report(1_799_996_400_000)],
        [report(1_799_996_400_000)],
      ]);
    } finally {
      old.resolve(0);
      newer.resolve(0);
      await Promise.all([early, late]);
    }
  });

  test("rechecks an older lookup after a sibling's real stop even when that stop's lookup has no reset", async () => {
    const old = gate();
    const latest = gate();
    const fixture = plan(
      [stop, stop],
      Effect.succeed(0),
      old.effect,
      latest.effect,
      Effect.succeed(currentReset),
    );
    await expect(fixture.turn()).resolves.toMatchObject([blocked]);
    const early = fixture.turn();
    await old.entered;
    fixture.state.extra = true;
    const late = fixture.turn(opus);
    await latest.entered;
    fixture.state.extra = false;
    try {
      latest.resolve(0);
      await expect(late).resolves.toMatchObject([blocked]);
      old.resolve(0);
      await expect(early).resolves.toMatchObject([blocked]);
      expect(fixture.sdk.calls).toHaveLength(2);
      expect(fixture.lookup.mock.calls).toStrictEqual([
        ["claude-sonnet"],
        ["claude-sonnet"],
        ["claude-opus"],
        ["claude-sonnet"],
      ]);
      expect(fixture.publish.mock.calls).toStrictEqual([[report(1_799_996_400_000)]]);
    } finally {
      old.resolve(0);
      latest.resolve(0);
      await Promise.all([early, late]);
    }
  });

  test("applies a current after-stop lookup even when a sibling cleared the model during it", async () => {
    const lookup = gate();
    const clear = gate();
    const fixture = plan(
      [stop, success],
      lookup.effect,
      clear.effect,
      Effect.succeed(currentReset),
    );
    const stopped = fixture.turn();
    await lookup.entered;
    const sibling = fixture.turn();
    await clear.entered;
    try {
      clear.resolve(0);
      await expect(sibling).resolves.toStrictEqual([done]);
      expect(fixture.publish).not.toHaveBeenCalled();
      lookup.resolve(currentReset);
      await expect(stopped).resolves.toMatchObject([blocked]);
      await expect(fixture.turn()).resolves.toMatchObject([blocked]);
      expect(fixture.sdk.calls).toHaveLength(2);
      expect(fixture.lookup.mock.calls).toStrictEqual(
        Array.from({ length: 3 }, () => ["claude-sonnet"]),
      );
      expect(fixture.publish.mock.calls).toStrictEqual([
        [report(1_799_996_400_000)],
        [report(1_799_996_400_000)],
      ]);
    } finally {
      lookup.resolve(0);
      clear.resolve(0);
      await Promise.all([stopped, sibling]);
    }
  });

  test("does not invalidate a different model's pending or recorded clear on refusal", async () => {
    const older = gate();
    const newer = gate();
    const fixture = plan(
      [stop, success, success],
      Effect.succeed(0),
      older.effect,
      newer.effect,
      Effect.succeed(currentReset),
    );
    await expect(fixture.turn()).resolves.toMatchObject([blocked]);
    const early = fixture.turn(opus);
    await older.entered;
    const other = fixture.turn();
    await newer.entered;
    try {
      newer.resolve(currentReset);
      await expect(other).resolves.toMatchObject([blocked]);
      older.resolve(0);
      await expect(early).resolves.toStrictEqual([done]);
      await expect(fixture.turn()).resolves.toMatchObject([blocked]);
      await expect(fixture.turn(opus)).resolves.toStrictEqual([done]);
      expect(fixture.sdk.calls.map(({ options }) => options?.model)).toStrictEqual([
        "sonnet",
        "opus",
        "opus",
      ]);
      expect(fixture.lookup.mock.calls).toStrictEqual([
        ["claude-sonnet"],
        ["claude-opus"],
        ["claude-sonnet"],
        ["claude-sonnet"],
      ]);
      expect(fixture.publish.mock.calls).toStrictEqual([
        [report(1_799_996_400_000)],
        [report(1_799_996_400_000)],
      ]);
    } finally {
      older.resolve(0);
      newer.resolve(0);
      await Promise.all([early, other]);
    }
  });

  test("lets a retry begun after a sibling refusal clear the current block", async () => {
    const retry = gate();
    const refusal = gate();
    const fixture = plan(
      [stop, success, success],
      Effect.succeed(0),
      readFailure(),
      refusal.effect,
      retry.effect,
    );
    await expect(fixture.turn()).resolves.toMatchObject([blocked]);
    const early = fixture.turn();
    await vi.advanceTimersByTimeAsync(59_999);
    const late = fixture.turn();
    await refusal.entered;
    try {
      refusal.resolve(currentReset);
      await expect(late).resolves.toMatchObject([blocked]);
      expect(fixture.sdk.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await retry.entered;
      retry.resolve(0);
      await expect(early).resolves.toStrictEqual([done]);
      await expect(fixture.turn()).resolves.toStrictEqual([done]);
      expect(fixture.lookup.mock.calls).toStrictEqual(
        Array.from({ length: 4 }, () => ["claude-sonnet"]),
      );
      expect(fixture.sdk.calls).toHaveLength(3);
      expect(fixture.publish.mock.calls).toStrictEqual([[report(1_799_996_400_000)]]);
    } finally {
      refusal.resolve(0);
      retry.resolve(0);
      await vi.advanceTimersByTimeAsync(60_000);
      await Promise.all([early, late]);
    }
  });

  test("reports a late permanent failure without undoing a newer clearance", async () => {
    const old = gate();
    const refusal = gate();
    const clear = gate();
    const fixture = plan(
      [stop, success, success],
      Effect.succeed(0),
      old.effect.pipe(Effect.andThen(cannotParse())),
      refusal.effect,
      clear.effect,
    );
    await expect(fixture.turn()).resolves.toMatchObject([blocked]);
    const early = fixture.turn();
    await old.entered;
    const middle = fixture.turn();
    await refusal.entered;
    try {
      refusal.resolve(currentReset);
      await expect(middle).resolves.toMatchObject([blocked]);
      const late = fixture.turn();
      await clear.entered;
      clear.resolve(0);
      await expect(late).resolves.toStrictEqual([done]);
      old.resolve(0);
      await expect(early).resolves.toMatchObject([
        {
          type: "failed",
          error: {
            _tag: "SdkResultError",
            message:
              "Claude returned usage data in a format pi-claude does not recognize. No request was sent.",
          },
        },
      ]);
      expect(fixture.sdk.calls).toHaveLength(2);
      await expect(fixture.turn()).resolves.toStrictEqual([done]);
      expect(fixture.lookup.mock.calls).toStrictEqual(
        Array.from({ length: 4 }, () => ["claude-sonnet"]),
      );
      expect(fixture.sdk.calls).toHaveLength(3);
      expect(fixture.publish.mock.calls).toStrictEqual([[report(1_799_996_400_000)]]);
    } finally {
      old.resolve(0);
      refusal.resolve(0);
      clear.resolve(0);
      await Promise.all([early, middle]);
    }
  });
});
