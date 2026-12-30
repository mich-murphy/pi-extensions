import assert from "node:assert/strict";
import { Cause, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, test } from "vitest";
import models from "../../model-ids.json" with { type: "json" };
import { blockedUntil, ClaudeUsageQueries, inspectClaudeUsage } from "../../sdk-usage";
import type { StartClaudeUsageQuery } from "../../sdk-usage";

const reset = "2026-08-31T14:50:00.000Z";
const teamUsage = {
  subscription_type: "team",
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 100, resets_at: reset },
    seven_day: { utilization: 29, resets_at: reset },
    model_scoped: [{ display_name: "Fable", utilization: 49, resets_at: null }],
    extra_usage: { is_enabled: false },
  },
};

const read = async () => teamUsage;
const close = async () => undefined;

function fail(message: string): never {
  throw new Error(message);
}

function inspect(start: StartClaudeUsageQuery, timeout?: number) {
  return inspectClaudeUsage(timeout).pipe(Effect.provide(ClaudeUsageQueries.fromStart(start)));
}

function plan(start: StartClaudeUsageQuery) {
  return blockedUntil(models.opus.split("-", 2).join("-")).pipe(
    Effect.provide(ClaudeUsageQueries.fromStart(start)),
  );
}

const readFailure = {
  _tag: "ClaudeUsageInspectionError",
  operation: "read",
  message: "Claude did not return usage data.",
};
const closeFailure = {
  _tag: "ClaudeUsageInspectionError",
  operation: "close",
  message: "Could not close the Claude usage session. Restart Pi if `claude` keeps running.",
};
const closeRejects = async () => fail("offline close failure");

function timeoutFailure(duration: string) {
  return {
    _tag: "ClaudeUsageTimeoutError",
    message: `Timed out after ${duration} waiting for Claude usage.`,
  };
}

async function checkDeadline<Success, Failure>(
  operation: Effect.Effect<Success, Failure>,
  events: ReadonlyArray<string>,
  checkpoints: ReadonlyArray<readonly [number, ReadonlyArray<string>]>,
) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const request = yield* Effect.forkChild(operation);
      for (const [elapsed, expected] of checkpoints) {
        yield* TestClock.adjust(elapsed);
        assert.deepEqual(events, expected);
        assert.equal(request.pollUnsafe(), undefined, "settled before the deadline");
      }
      yield* TestClock.adjust(1);
      return yield* Fiber.join(request);
    }).pipe(Effect.provide(TestClock.layer())),
  );
}

function pendingQuery(
  readUsage: ReturnType<StartClaudeUsageQuery>["readUsage"],
  closeQuery: () => Promise<void>,
) {
  const events: Array<string> = [];
  const start: StartClaudeUsageQuery = ({ signal }) => {
    events.push("start");
    signal.addEventListener("abort", () => events.push("abort"), { once: true });
    return {
      readUsage: async () => {
        events.push("read");
        return readUsage();
      },
      close: async () => {
        events.push("close");
        return closeQuery();
      },
    };
  };
  return { start, events };
}

const never = async (): Promise<never> => Promise.withResolvers<never>().promise;

describe("Claude usage session failures and deadlines", () => {
  test.each([
    [
      "session start throws",
      () => fail("spawn failed"),
      {
        _tag: "ClaudeUsageInspectionError",
        operation: "start",
        message: "Could not start a Claude session to read usage.",
      },
    ],
    [
      "the usage read rejects",
      () => ({ readUsage: async () => fail("request failed"), close }),
      readFailure,
    ],
    [
      "closing a successful read rejects",
      () => ({ readUsage: read, close: async () => fail("close failed") }),
      closeFailure,
    ],
  ] as const)("reports a safe operation-specific error when %s", async (_name, start, expected) => {
    await expect(Effect.runPromise(inspect(start))).rejects.toMatchObject(expected);
  });

  test("aborts and closes exactly once when the read reaches its one-millisecond deadline", async () => {
    const { start, events } = pendingQuery(never, close);
    await expect(
      checkDeadline(inspect(start, 1), events, [[0, ["start", "read"]]]),
    ).rejects.toMatchObject(timeoutFailure("1ms"));
    expect(events).toStrictEqual(["start", "read", "abort", "close"]);
  });

  test("gives close a separate budget and keeps the original plan read timeout", async () => {
    const { start, events } = pendingQuery(never, never);
    await expect(
      checkDeadline(plan(start), events, [
        [9999, ["start", "read"]],
        [1, ["start", "read", "abort", "close"]],
        [9999, ["start", "read", "abort", "close"]],
      ]),
    ).rejects.toMatchObject(timeoutFailure("10s"));
    expect(events).toStrictEqual(["start", "read", "abort", "close"]);
  });

  test("finishes bounded cleanup when the caller interrupts a pending usage read", async () => {
    const closing = Promise.withResolvers<undefined>();
    const { start, events } = pendingQuery(never, async () => closing.promise);
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const reading = yield* Effect.forkChild(inspect(start, 10));
        yield* TestClock.adjust(0);
        assert.deepEqual(events, ["start", "read"]);
        yield* Effect.forkChild(Fiber.interrupt(reading));
        yield* TestClock.adjust(9);
        assert.deepEqual(events, ["start", "read", "abort", "close"]);
        assert.equal(reading.pollUnsafe(), undefined);
        yield* TestClock.adjust(1);
        return reading.pollUnsafe();
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            closing.resolve(undefined);
          }),
        ),
        Effect.provide(TestClock.layer()),
      ),
    );
    assert.ok(exit);
    assert.ok(Exit.isFailure(exit));
    expect(Cause.hasInterrupts(exit.cause)).toBe(true);
    expect(events).toStrictEqual(["start", "read", "abort", "close"]);
  });

  test("reports a close timeout after a successful usage read", async () => {
    const { start, events } = pendingQuery(read, never);
    await expect(
      checkDeadline(inspect(start, 10), events, [[9, ["start", "read", "abort", "close"]]]),
    ).rejects.toMatchObject(closeFailure);
    expect(events).toStrictEqual(["start", "read", "abort", "close"]);
  });

  test("keeps the applicable plan reset when closing the usage session fails", async () => {
    await expect(
      Effect.runPromise(plan(() => ({ readUsage: read, close: closeRejects }))),
    ).resolves.toBe(Date.parse(reset));
  });

  test("ignoring a close failure does not erase a plan read failure", async () => {
    await expect(
      Effect.runPromise(
        plan(() => ({ readUsage: async () => fail("request failed"), close: closeRejects })),
      ),
    ).rejects.toMatchObject(readFailure);
  });
});
