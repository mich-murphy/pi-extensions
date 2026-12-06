import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Cause, Effect, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import { ClaudeUsageQueries, decodeUsageResponse, inspectClaudeUsage } from "../sdk-usage";
import type { StartClaudeUsageQuery } from "../sdk-usage";

const stages = ["start", "read", "parse", "close", "success", "timeout"] as const;
type Stage = (typeof stages)[number] | "interrupt";

const validResponse = decodeUsageResponse({
  subscription_type: "team",
  rate_limits_available: true,
  rate_limits: {},
});
const invalidResponse = decodeUsageResponse({ rate_limits_available: "not a boolean" });
const sdkFailure = new Error("synthetic SDK failure");

function usageFixture(stage: Stage) {
  const ledger: Array<string> = [];
  const reading = Promise.withResolvers<undefined>();
  const blocked = Promise.withResolvers<typeof validResponse>();
  const start: StartClaudeUsageQuery = ({ signal }) => {
    ledger.push("start");
    if (stage === "start") {
      throw sdkFailure;
    }
    signal.addEventListener("abort", () => ledger.push("abort"));
    return {
      readUsage: async () => {
        ledger.push("read");
        reading.resolve(undefined);
        const outcome = {
          start: () => validResponse,
          read: () => {
            throw sdkFailure;
          },
          parse: () => invalidResponse,
          close: () => validResponse,
          success: () => validResponse,
          timeout: async () => blocked.promise,
          interrupt: async () => blocked.promise,
        };
        return outcome[stage]();
      },
      close: async () => {
        ledger.push(signal.aborted ? "close after abort" : "close before abort");
        if (stage === "close") {
          throw sdkFailure;
        }
      },
    };
  };
  return { ledger, reading, blocked, layer: ClaudeUsageQueries.fromStart(start) };
}

function exerciseUsage(stage: Stage, ms: number, fixture: ReturnType<typeof usageFixture>) {
  return Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(
      inspectClaudeUsage(ms).pipe(Effect.provide(fixture.layer)),
    );
    if (stage === "timeout" || stage === "interrupt") {
      yield* Effect.promise(async () => fixture.reading.promise);
      yield* TestClock.adjust(ms - 1);
      assert.deepEqual(fixture.ledger, ["start", "read"]);
      if (stage === "interrupt") {
        yield* Fiber.interrupt(fiber);
      } else {
        yield* TestClock.adjust(1);
      }
    }
    return yield* Fiber.await(fiber);
  }).pipe(Effect.provide(TestClock.layer()));
}

type UsageExit = Effect.Success<ReturnType<typeof exerciseUsage>>;

function assertUsageExit(stage: Stage, exit: UsageExit) {
  if (stage === "success") {
    assert.equal(exit._tag, "Success");
    assert.equal(exit.value.subscriptionType, "team");
    return;
  }
  assert.equal(exit._tag, "Failure");
  if (stage === "interrupt") {
    assert.ok(Cause.hasInterruptsOnly(exit.cause));
    return;
  }
  const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  if (stage === "timeout") {
    assert.equal(failure?._tag, "ClaudeUsageTimeoutError");
    return;
  }
  assert.equal(failure?._tag, "ClaudeUsageInspectionError", Cause.pretty(exit.cause));
  assert.equal(failure.operation, stage);
}

async function assertLifecycle(stage: Stage, timeout: number) {
  const fixture = usageFixture(stage);
  try {
    const exit = await Effect.runPromise(exerciseUsage(stage, timeout, fixture));
    assert.deepEqual(
      fixture.ledger,
      stage === "start" ? ["start"] : ["start", "read", "abort", "close after abort"],
    );
    assertUsageExit(stage, exit);
  } finally {
    fixture.blocked.resolve(validResponse);
  }
}

async function checkLifecycle(tc: TestCase, hit: (label: Stage) => void) {
  const stage = tc.draw(sampledFrom(stages), "usage outcome");
  const timeout = tc.draw(integers({ minValue: 2, maxValue: 1000 }), "virtual timeout ms");
  await assertLifecycle(stage, timeout);
  hit(stage);
}

describe("usage query lifecycle properties", () => {
  test("releases every acquired usage query exactly once, abort before close", async () => {
    await reachRun(propertySettings(95), stages, checkLifecycle);
  });

  test.fails("interrupting a pending usage read still aborts then closes the query", async () => {
    await assertLifecycle("interrupt", 2);
  });
});
