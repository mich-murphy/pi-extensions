import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Context, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import { createCommandRunner } from "../command-runtime";
import type { CommandNotice, CommandRunner } from "../command-runtime";

class Generation extends Context.Service<Generation, number>()("test/CommandGeneration") {}

function runtimeFixture() {
  const acquired: Array<number> = [];
  const released: Array<number> = [];
  const releasingOld = Promise.withResolvers<undefined>();
  const releaseOld = Promise.withResolvers<undefined>();
  const service = Layer.effect(
    Generation,
    Effect.acquireRelease(
      Effect.sync(() => {
        const id = acquired.length + 1;
        acquired.push(id);
        return id;
      }),
      (id) =>
        Effect.promise(async () => {
          if (id === 1) {
            releasingOld.resolve(undefined);
            await releaseOld.promise;
          }
          released.push(id);
        }),
    ),
  );
  const runtime = createCommandRunner(Layer.merge(service, TestClock.layer()));
  return { runtime, acquired, released, releaseOld, releasingOld };
}

type Runner = ReturnType<typeof runtimeFixture>["runtime"];

const info = (text: string): CommandNotice => ({ text, level: "info" });

function holdReports(runtime: Runner, count: number) {
  const ready = Promise.withResolvers<undefined>();
  const rendered: Array<string> = [];
  let waiting = 0;
  const report = (index: number) =>
    Effect.gen(function* () {
      const generation = yield* Generation;
      waiting += 1;
      if (waiting === count) {
        ready.resolve(undefined);
      }
      yield* Effect.sleep("1 hour");
      return `${generation}/${index}`;
    });
  const results = Promise.all(
    Array.from({ length: count }, async (_, index) =>
      runtime.report(report(index), (value) => {
        rendered.push(value);
        return info(value);
      }),
    ),
  );
  return { ready, rendered, results };
}

function freshReport(delay: number) {
  return Effect.gen(function* () {
    const generation = yield* Generation;
    const fiber = yield* Effect.forkChild(Effect.sleep(delay));
    yield* TestClock.adjust(delay);
    yield* Fiber.join(fiber);
    return `generation ${generation}`;
  });
}

const errors = ["typed failure", "defect"] as const;

async function checkReportedError(
  runtime: CommandRunner<Generation>,
  kind: (typeof errors)[number],
  message: string,
) {
  const error = new Error(message);
  if (kind === "typed failure") {
    assert.deepEqual(await runtime.report(Effect.fail(error), info), {
      text: message,
      level: "error",
    });
  } else {
    await assert.rejects(
      runtime.report(Effect.die(error), info),
      (cause: unknown) => cause === error,
    );
  }
}

async function checkRollover(tc: TestCase, hit: (label: (typeof errors)[number]) => void) {
  const count = tc.draw(integers({ minValue: 1, maxValue: 4 }), "concurrent old reports");
  const delay = tc.draw(integers({ minValue: 1, maxValue: 500 }), "new report virtual delay");
  const kind = tc.draw(sampledFrom(errors), "new report outcome");
  const { runtime, acquired, released, releaseOld, releasingOld } = runtimeFixture();
  const old = holdReports(runtime, count);
  await old.ready.promise;
  const disposedOld = runtime.dispose();
  try {
    await releasingOld.promise;
    assert.deepEqual(await runtime.report(freshReport(delay), info), info("generation 2"));
    assert.deepEqual(acquired, [1, 2]);
    assert.deepEqual(released, []);
    await checkReportedError(runtime, kind, `synthetic error for ${delay}`);
  } finally {
    releaseOld.resolve(undefined);
    await disposedOld;
    await runtime.dispose();
    await runtime.dispose();
  }
  assert.deepEqual(await old.results, Array.from({ length: count }));
  assert.deepEqual(old.rendered, []);
  assert.deepEqual(released, [1, 2]);
  hit(kind);
}

describe("command runtime properties", () => {
  test("interrupts held reports and starts a fresh generation before the old scope finishes releasing", async () => {
    await reachRun(propertySettings(100), errors, checkRollover);
  });
});
