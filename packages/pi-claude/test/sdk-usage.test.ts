import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import type { Duration, Schema } from "effect";
import { TestClock } from "effect/testing";
import { blockedUntil, ClaudeUsageQueries, inspectClaudeUsage } from "../sdk-usage";
import type { ClaudeUsageQuery, StartClaudeUsageQuery } from "../sdk-usage";
import { unsettled } from "./fixtures";

const withStart = (start: StartClaudeUsageQuery, timeout?: number) =>
  inspectClaudeUsage(timeout).pipe(Effect.provide(ClaudeUsageQueries.fromStart(start)));

const failureOf = (start: StartClaudeUsageQuery, timeout?: number) =>
  Effect.flip(withStart(start, timeout));

const afterAdvancing = Effect.fnUntraced(function* <A, E>(
  effect: Effect.Effect<A, E>,
  steps: ReadonlyArray<Duration.Input>,
) {
  const fiber = yield* Effect.forkChild(effect);

  for (const step of steps) {
    yield* TestClock.adjust(step);
  }

  return yield* Fiber.join(fiber);
});

function usageQuery(response: Schema.Json): ClaudeUsageQuery {
  return {
    readUsage: async () => response,
    close: async () => undefined,
  };
}

const usageResponse = {
  subscription_type: "team",
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 12, resets_at: "2026-08-31T14:50:00.000Z" },
    seven_day: { utilization: 29, resets_at: "2026-09-02T09:00:00.000Z" },
    model_scoped: [{ display_name: "Fable", utilization: 49, resets_at: null }],
    extra_usage: {
      is_enabled: false,
      monthly_limit: null,
      used_credits: null,
      utilization: null,
      currency: "AUD",
    },
  },
};

describe("claude SDK usage", () => {
  it.effect("rejects malformed experimental SDK responses", () =>
    Effect.gen(function* () {
      const error = yield* failureOf(() =>
        usageQuery({
          subscription_type: "team",
          rate_limits_available: true,
          rate_limits: { five_hour: {} },
        }),
      );

      expect(error._tag).toBe("ClaudeUsageInspectionError");
      expect(error).toMatchObject({ operation: "parse" });
      expect(error.message).toBe(
        "Claude returned usage data in a format pi-claude does not recognize.",
      );
    }),
  );

  it.effect("classifies startup, read, and cleanup failures with specific messages", () =>
    Effect.gen(function* () {
      const startup = yield* failureOf(() => {
        throw new Error("spawn failed");
      });

      const read = yield* failureOf(() => ({
        readUsage: async () => {
          throw new Error("request failed");
        },
        close: async () => undefined,
      }));

      const close = yield* failureOf(() => ({
        readUsage: async () => usageResponse,
        close: async () => {
          throw new Error("close failed");
        },
      }));

      expect(startup).toMatchObject({ operation: "start" });
      expect(startup.message).toBe("Could not start a Claude session to read usage.");
      expect(read).toMatchObject({ operation: "read" });
      expect(read.message).toBe("Claude did not return usage data.");
      expect(close).toMatchObject({ operation: "close" });
      expect(close.message).toBe(
        "Could not close the Claude usage session. Restart Pi if `claude` keeps running.",
      );
    }),
  );

  it.effect("keeps a blocked result when closing the inspection fails", () =>
    Effect.gen(function* () {
      const limits = {
        ...usageResponse.rate_limits,
        five_hour: { ...usageResponse.rate_limits.five_hour, utilization: 100 },
      };
      const resetsAt = yield* blockedUntil("claude-5.5-opus").pipe(
        Effect.provide(
          ClaudeUsageQueries.fromStart(() => ({
            readUsage: async () => ({ ...usageResponse, rate_limits: limits }),
            close: async () => {
              throw new Error("offline close failure");
            },
          })),
        ),
      );
      expect(resetsAt).toBe(Date.parse(limits.five_hour.resets_at));
    }),
  );

  it.effect("bounds read and cleanup by the existing timeouts", () =>
    Effect.gen(function* () {
      const lookup = blockedUntil("claude-5.5-opus").pipe(
        Effect.provide(
          ClaudeUsageQueries.fromStart(() => ({
            readUsage: async () => unsettled(),
            close: async () => unsettled(),
          })),
        ),
        Effect.flip,
      );
      const fiber = yield* Effect.forkChild(lookup);
      yield* TestClock.adjust("10 seconds");
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("10 seconds");
      expect(fiber.pollUnsafe()).toMatchObject({
        _tag: "Success",
        value: { _tag: "ClaudeUsageTimeoutError" },
      });
    }),
  );

  it.effect("times out a usage request that never responds", () =>
    Effect.gen(function* () {
      const error = yield* afterAdvancing(
        failureOf(
          () => ({
            readUsage: async () => unsettled(),
            close: async () => undefined,
          }),
          1,
        ),
        [1],
      );

      expect(error._tag).toBe("ClaudeUsageTimeoutError");
      expect(error.message).toBe("Timed out after 1ms waiting for Claude usage.");
    }),
  );
});
