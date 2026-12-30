import assert from "node:assert/strict";
import { Hegel } from "@hegeldev/hegel";
import { arrays, booleans, integers, tuples } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { propertySettings } from "../../../test-support/hegel-settings.ts";
import { createRunFailures } from "../run-failures.ts";
import type { RunFailure } from "../run-failures.ts";

const timelines = arrays(
  tuples(
    integers({ minValue: 0, maxValue: 19 }),
    integers({ minValue: 1, maxValue: 11 }),
    booleans(),
  ),
  { minSize: 2, maxSize: 12 },
);

function inRun(tick: number): number {
  return Math.floor(tick / 10);
}

function orderedIds(failures: ReadonlyArray<RunFailure>) {
  return failures.map(({ toolCallId }) => toolCallId).toSorted();
}

async function observeTimeline(specs: ReadonlyArray<readonly [number, number, boolean]>) {
  const tracker = createRunFailures();
  const writes = specs.map(([accepted, delay, landed], i) => {
    const failure = {
      session: "session-a",
      toolCallId: `read-${i}`,
      tool: "read",
      area: "pi",
      owner: "unattributed",
      group: "a342c7c6a354",
    };
    return {
      accepted,
      settled: accepted + delay,
      landed,
      failure,
      pending: Promise.withResolvers<RunFailure | undefined>(),
    };
  });
  const comparisons: Array<{ actual: Array<string>; expected: Array<string>; label: string }> = [];
  const snapshots: Array<{ tick: number; pending: Promise<ReadonlyArray<RunFailure>> }> = [];
  const take = new Map(
    [0, 4, 9, 10, 14, 19].map((tick) => [
      tick,
      () => snapshots.push({ tick, pending: tracker.snapshot()() }),
    ]),
  );
  const reset = new Map([
    [10, tracker.start],
    [20, tracker.start],
  ]);
  for (let tick = 0; tick <= 30; tick += 1) {
    reset.get(tick)?.();
    for (const item of writes.filter(({ accepted }) => accepted === tick)) {
      void tracker.track(item.pending.promise);
    }
    for (const item of writes.filter(({ settled }) => settled === tick)) {
      item.pending.resolve(item.landed ? item.failure : undefined);
    }
    await Promise.resolve();
    take.get(tick)?.();
    const confirmed = writes.filter(
      (w) => w.landed && w.settled <= tick && inRun(w.accepted) === inRun(tick),
    );
    comparisons.push({
      actual: orderedIds(tracker.current()),
      expected: orderedIds(confirmed.map(({ failure }) => failure)),
      label: `current at tick ${tick}`,
    });
  }
  for (const { tick, pending } of snapshots) {
    const accepted = writes.filter(
      (w) => w.landed && w.accepted <= tick && inRun(w.accepted) === inRun(tick),
    );
    comparisons.push({
      actual: orderedIds(await pending),
      expected: orderedIds(accepted.map(({ failure }) => failure)),
      label: `snapshot taken at tick ${tick}`,
    });
  }
  return comparisons;
}

describe("Run failure snapshots", () => {
  test("run snapshots track only their own accepted writes across reordered settlements and resets", async () => {
    await new Hegel(async (tc) => {
      const comparisons = await observeTimeline(tc.draw(timelines));
      for (const { actual, expected, label } of comparisons) {
        assert.deepEqual(actual, expected, label);
      }
    })
      .settings(propertySettings(16))
      .run();
  });
});
