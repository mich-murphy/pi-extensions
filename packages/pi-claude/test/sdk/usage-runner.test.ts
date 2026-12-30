import { Effect } from "effect";
import { describe, expect, test, vi } from "vitest";
import type { BridgeEvent } from "../../bridge";
import models from "../../model-ids.json" with { type: "json" };
import { blockedUntil, ClaudeUsageQueries } from "../../sdk-usage";
import type { StartClaudeUsageQuery, UsageLookup } from "../../sdk-usage";
import { SdkOverageError } from "../../sdk/errors";
import { createPlanLimitedRunner } from "../../sdk/plan-limits";
import type { RunSdkQuery, UsageLimitObservation } from "../../sdk/runner";
import { drain, requestFixture, resultMessage, sonnet as sonnetFixture } from "../fixtures";
import { expectResultFailure, failureOf } from "../runner-fixture";

const sonnet = { ...sonnetFixture, id: models.sonnet };
const reset = Date.parse("2026-12-20T12:34:01Z");
const now = Date.parse("2026-12-20T12:00:00Z");
const limit = resultMessage({ is_error: true, terminal_reason: "blocking_limit" });
const close = async () => undefined;
const rejectedPlan = {
  type: "rate_limit_event",
  rate_limit_info: { status: "rejected", resetsAt: 1000 },
};

function startFailure(): never {
  throw new Error("PRIVATE");
}

const readBad = async () => "PRIVATE";
const readUnavailable = async () => ({
  rate_limits_available: false,
  subscription_type: null,
  rate_limits: null,
});

describe("Claude plan runner stops", () => {
  test("records and aborts a usage-limit result before lookup and reports it before closing the stopped query", async () => {
    vi.useFakeTimers({ now });
    const closed = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const sibling = Promise.withResolvers<Array<BridgeEvent>>();
    const ledger: Array<string> = [];
    const query = vi.fn<RunSdkQuery>().mockImplementation(async function* () {
      yield resultMessage();
    });
    const lookup = vi.fn<UsageLookup>(() => {
      ledger.push("lookup");
      return Effect.succeed(reset);
    });
    const run = createPlanLimitedRunner({
      sdkEnvironment: {},
      claudeExecutable: "/offline/claude",
      runSdkQuery: query,
      allowExtraUsage: () => false,
      usageLookup: lookup,
      usageLimitObserver: ({ resetsAt }) => {
        ledger.push(`notice:${resetsAt}`);
      },
    });
    query.mockImplementationOnce(async function* (params: Parameters<RunSdkQuery>[0]) {
      params.options?.abortController?.signal.addEventListener(
        "abort",
        () => {
          ledger.push("abort");
          sibling.resolve(drain(run(requestFixture(), sonnet)));
        },
        { once: true },
      );
      try {
        yield limit;
      } finally {
        closed.resolve(undefined);
        await release.promise;
      }
    });
    const events = run(requestFixture(), sonnet)[Symbol.asyncIterator]();
    try {
      await expect(Promise.race([events.next(), closed.promise])).resolves.toMatchObject({
        value: { type: "failed", error: { _tag: "SdkResultError", category: "usage-limit" } },
      });
      expect(ledger[0]).toBe("abort");
      expectResultFailure(failureOf(await sibling.promise), { category: "usage-limit" });
      expect(ledger).toStrictEqual([
        "abort",
        "lookup",
        "lookup",
        `notice:${reset}`,
        `notice:${reset}`,
      ]);
      expect(lookup.mock.calls).toHaveLength(2);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve(undefined);
      await events.return?.();
      vi.useRealTimers();
    }
    await expect(closed.promise).resolves.toBeUndefined();
  });

  test.each([
    [
      "an API rate limit without a rejected plan window",
      [],
      "rate_limit",
      undefined,
      "Claude hit a rate limit: too many requests in a short time.",
      [],
    ],
    [
      "an API rate limit with a rejected plan window",
      [rejectedPlan],
      "rate_limit",
      undefined,
      "Claude usage or billing limit reached; `/claude usage` shows your limits.",
      [sonnet.id],
    ],
    [
      "an authentication failure despite a rejected plan window",
      [rejectedPlan],
      "authentication_failed",
      "blocking_limit",
      "Claude could not verify your account or cloud credentials. Run `claude auth login` to sign in.",
      [],
    ],
    [
      "a cancellation despite a rejected plan window",
      [rejectedPlan],
      "rate_limit",
      "aborted_streaming",
      "The request was cancelled before Claude finished.",
      [],
    ],
  ] as const)(
    "looks up the plan only for an actual plan stop: %s",
    async (_name, frames, apiError, terminalReason, message, checkedModels) => {
      vi.useFakeTimers({ now });
      try {
        const lookup = vi.fn<UsageLookup>(() => Effect.succeed(reset));
        const notice = vi.fn<(notice: UsageLimitObservation) => void>();
        const query = vi.fn<RunSdkQuery>(async function* () {
          yield* frames;
          yield { type: "assistant", message: { usage: {} }, error: apiError };
          yield resultMessage({ is_error: true, terminal_reason: terminalReason });
        });
        const run = createPlanLimitedRunner({
          sdkEnvironment: {},
          claudeExecutable: "/offline/claude",
          runSdkQuery: query,
          usageLookup: lookup,
          usageLimitObserver: notice,
          allowExtraUsage: () => false,
        });
        await expect(drain(run(requestFixture(), sonnet))).resolves.toMatchObject([
          { type: "usage" },
          { type: "failed", error: { _tag: "SdkResultError", message } },
        ]);
        expect(query).toHaveBeenCalledTimes(1);
        expect(lookup.mock.calls).toStrictEqual(checkedModels.map((id) => [id]));
        expect(notice.mock.calls).toStrictEqual(checkedModels.map(() => [{ resetsAt: reset }]));
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test.each([
    ["start", startFailure, "Could not start a Claude session to read usage."],
    [
      "parse",
      () => ({ readUsage: readBad, close }),
      "Claude returned usage data in a format pi-claude does not recognize.",
    ],
    [
      "unavailable",
      () => ({ readUsage: readUnavailable, close }),
      "Claude plan usage is unavailable.",
    ],
  ] satisfies ReadonlyArray<readonly [string, StartClaudeUsageQuery, string]>)(
    "says no request was sent after a permanent %s failure",
    async (_stage, start, message) => {
      vi.useFakeTimers({ now });
      try {
        const queries = ClaudeUsageQueries.fromStart(start);
        const lookup = vi
          .fn<UsageLookup>((id) => blockedUntil(id).pipe(Effect.provide(queries)))
          .mockReturnValueOnce(Effect.succeed(reset));
        const query = vi
          .fn<RunSdkQuery>()
          .mockImplementationOnce(async function* () {
            yield limit;
          })
          .mockImplementation(async function* () {
            yield resultMessage();
          });
        const notice = vi.fn<(notice: UsageLimitObservation) => void>();
        const run = createPlanLimitedRunner({
          sdkEnvironment: {},
          claudeExecutable: "/offline/claude",
          runSdkQuery: query,
          allowExtraUsage: () => false,
          usageLookup: lookup,
          usageLimitObserver: notice,
        });
        const turn = async () => drain(run(requestFixture(), sonnet));
        expectResultFailure(failureOf(await turn()), { category: "usage-limit" });
        notice.mockClear();
        const error = failureOf(await turn());
        expectResultFailure(error, { category: "provider" });
        expect(error.message).toBe(`${message} No request was sent.`);
        expect(query).toHaveBeenCalledTimes(1);
        expect(notice).not.toHaveBeenCalled();
        await expect(turn()).resolves.toMatchObject([{ type: "done" }]);
        expect(lookup.mock.calls).toStrictEqual([[sonnet.id], [sonnet.id]]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test.each([
    ["without a reset", undefined, ""],
    [
      "with a reset",
      reset,
      `; resets ${new Date("2026-12-20T12:35:00Z").toLocaleString(undefined, {
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      })}`,
    ],
  ] as const)("explains exactly how to continue on Extra Usage %s", (_name, resetsAt, suffix) => {
    expect(new SdkOverageError({ resetsAt }).message).toBe(
      `Plan limit reached${suffix}. Stopped to avoid Extra Usage: run /claude extra-usage on and send a message to continue now.`,
    );
  });
});
