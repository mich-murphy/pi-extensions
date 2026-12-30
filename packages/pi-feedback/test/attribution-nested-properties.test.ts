import assert from "node:assert/strict";
import { arrays, booleans, integers, tuples } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings.ts";
import { createNestedTracker } from "../nested.ts";

const children = arrays(
  tuples(
    integers({ minValue: 0, maxValue: 20 }),
    integers({ minValue: 0, maxValue: 20 }),
    booleans(),
    booleans(),
  ),
  { minSize: 1, maxSize: 6 },
);

function assertIntervals(sample: ReadonlyArray<readonly [number, number, boolean, boolean]>) {
  const trace = sample
    .flatMap(([start, end, failed, foreign], index) => {
      const event = {
        toolCallId: `child-${index}`,
        parentToolCallId: foreign ? "foreign" : "root",
        toolName: "read",
        args: { index },
        isError: failed,
      };
      return [
        { at: Math.min(start, end), phase: "start", event },
        { at: Math.max(start, end) + 1, phase: "end", event },
      ] as const;
    })
    .toSorted((a, b) => a.at - b.at);
  const tracker = createNestedTracker();
  const starts = trace.filter(({ phase }) => phase === "start");
  const windows = starts.map((entry) => ({
    event: entry.event,
    start: trace.indexOf(entry),
    end: trace.findIndex(({ phase, event }) => phase === "end" && event === entry.event),
  }));
  const play = {
    start: (event: (typeof trace)[number]["event"]) => {
      tracker.start(event);
    },
    end: (event: (typeof trace)[number]["event"], index: number) => {
      const target = windows.find(({ end }) => end === index);
      assert.ok(target);
      const overlapping = windows.filter(
        (window) =>
          window.event.parentToolCallId === event.parentToolCallId &&
          Math.max(window.start, target.start) < Math.min(window.end, target.end),
      );
      const expected = overlapping.map(({ event: sibling }) => ({
        id: sibling.toolCallId,
        name: "read",
        args: sibling.args,
      }));
      assert.deepEqual(tracker.end(event, `Diagnostic ${event.toolCallId}`), {
        batch: expected,
        suppressed: false,
      });
    },
  };
  for (const [index, { phase, event }] of trace.entries()) {
    play[phase](event, index);
  }
}

describe("nested batch intervals", () => {
  test("returns exactly the siblings whose recorded intervals overlap", () => {
    assertHegel(propertySettings(60), (tc) => {
      assertIntervals(tc.draw(children));
    });
  });
});
