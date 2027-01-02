import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { UsageLookup } from "../../sdk-usage";
import { createPlanLimitedRunner } from "../../sdk/plan-limits";
import { drain, requestFixture, resultMessage, sonnet } from "../fixtures";
import { planResets } from "../runner-fixture";
import { scriptedQuery } from "../support/sdk";

function pendingLookup() {
  const entered = Promise.withResolvers<undefined>();
  const value = Promise.withResolvers<number>();
  return {
    entered: entered.promise,
    resolve: value.resolve,
    lookup: Effect.promise(async () => {
      entered.resolve(undefined);
      return value.promise;
    }),
  };
}

const blocked = { type: "failed", error: { _tag: "SdkResultError", category: "usage-limit" } };
const done = { type: "done", reason: "stop" };

function plan() {
  const sdk = scriptedQuery(
    { steps: [() => resultMessage({ is_error: true, terminal_reason: "blocking_limit" })] },
    { steps: [() => resultMessage()] },
  );
  const lookup = vi.fn<UsageLookup>(() => Effect.succeed(0));
  const run = createPlanLimitedRunner({
    claudeExecutable: "/offline/claude",
    sdkEnvironment: {},
    runSdkQuery: sdk.runSdkQuery,
    allowExtraUsage: () => false,
    usageLookup: lookup,
  });
  return {
    sdk,
    lookup,
    turn: async (options?: { signal: AbortSignal }) =>
      drain(run(requestFixture(), sonnet, options)),
  };
}

describe("overlapping plan checks", () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_797_768_000_000 }));
  afterEach(() => vi.useRealTimers());
  const resetsAt = 1_797_771_600_000;
  test.each([
    { reset: 0, sibling: done, lookups: 2, queries: 2, resets: [[], []] },
    {
      reset: resetsAt,
      sibling: blocked,
      lookups: 3,
      queries: 1,
      resets: [[resetsAt], [resetsAt]],
    },
  ])("requires a fresh result after a concurrent lookup reports reset $reset", async (expected) => {
    const stop = pendingLookup();
    const clear = pendingLookup();
    const fixture = plan();
    fixture.lookup
      .mockReturnValueOnce(stop.lookup)
      .mockReturnValueOnce(clear.lookup)
      .mockReturnValueOnce(Effect.succeed(resetsAt));
    const stopping = fixture.turn();
    await stop.entered;
    const sibling = fixture.turn();
    await clear.entered;
    try {
      stop.resolve(expected.reset);
      await expect(stopping).resolves.toMatchObject([blocked]);
      clear.resolve(0);
      await expect(sibling).resolves.toMatchObject([expected.sibling]);
      expect(fixture.lookup).toHaveBeenCalledTimes(expected.lookups);
      expect(fixture.sdk.calls).toHaveLength(expected.queries);
      expect([planResets(await stopping), planResets(await sibling)]).toStrictEqual(
        expected.resets,
      );
    } finally {
      stop.resolve(0);
      clear.resolve(0);
      await Promise.allSettled([stopping, sibling]);
    }
  });

  test("a blocked sibling cancelled during lookup never opens a query or observes a late reset", async () => {
    const stop = pendingLookup();
    const clear = pendingLookup();
    const fixture = plan();
    fixture.lookup.mockReturnValueOnce(stop.lookup).mockReturnValueOnce(clear.lookup);
    const stopping = fixture.turn();
    await stop.entered;
    const caller = new AbortController();
    const sibling = fixture.turn({ signal: caller.signal });
    await clear.entered;
    try {
      caller.abort(new Error("offline sibling stopped"));
      await expect(sibling).resolves.toMatchObject([
        {
          type: "failed",
          error: {
            operation: "start",
            reason: { _tag: "Cancelled" },
            cause: { message: "All fibers interrupted without error" },
          },
        },
      ]);
      clear.resolve(resetsAt);
      stop.resolve(0);
      await expect(stopping).resolves.toMatchObject([blocked]);
      expect([planResets(await stopping), planResets(await sibling)]).toStrictEqual([[], []]);
      expect(fixture.sdk.calls).toHaveLength(1);
    } finally {
      stop.resolve(0);
      clear.resolve(0);
      await Promise.allSettled([stopping, sibling]);
    }
  });
});
