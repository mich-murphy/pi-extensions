import { describe, expect, test } from "vitest";
import { lifecycleCase } from "./settlement-case.ts";
import type { Lifecycle, LifecycleEvent } from "./settlement-case.ts";

type LifecycleRegression = readonly [string, Partial<Lifecycle>, LifecycleEvent];
const lifecycleRegressions: ReadonlyArray<LifecycleRegression> = [
  ...(
    [
      ["reported", { queued: [false, true] }],
      ["waited", { wait: true, queued: [false, true] }],
      ["once", { task: "once", queued: [false, true] }],
    ] as const
  ).map(([mode, config]): LifecycleRegression => [
    `unacknowledged ${mode} start fails with queued followers`,
    config,
    { kind: "boundary", event: "refused" },
  ]),
  [
    "unheld reporting and structured once questions interrupt silently only for the wait",
    { task: "both", queued: [false, true] },
    { kind: "boundary", event: "quit" },
  ],
  [
    "held structured once stays waited and archives after its wake",
    { task: "both", queued: [false, true] },
    { kind: "wake", event: "normal", wait: false },
  ],
  [
    "one-time startup followed by quit",
    { task: "once", queued: [false] },
    { kind: "boundary", event: "quit" },
  ],
  [
    "one-time wake with no offered model",
    { task: "once" },
    { kind: "wake", event: "model-missing", wait: false },
  ],
  [
    "one-time wake with throwing launcher",
    { task: "once" },
    { kind: "wake", event: "launcher-throws", wait: false },
  ],
  [
    "waited start failure with two rejected saves and Stop",
    { wait: true },
    { kind: "save-race", failures: 2, event: "stop" },
  ],
  [
    "provider abort recorded before quiet Stop",
    {},
    { kind: "end", event: "provider", stop: true, take: false },
  ],
  [
    "a recorded answer stays latest through quiet Stop",
    {},
    { kind: "end", event: "answer", stop: true, take: false },
  ],
  [
    "a recorded failure stays latest through quiet Stop",
    {},
    { kind: "end", event: "failure", stop: true, take: false },
  ],
  [
    "an unread question remains held when a recorded one-time answer wins Stop",
    { task: "once", queued: [false] },
    { kind: "end", event: "answer", stop: true, take: false },
  ],
  [
    "a one-time task does not delete an unread reporting question",
    { task: "once", queued: [false] },
    { kind: "end", event: "answer", stop: false, take: false },
  ],
  [
    "a structured held wait and its live wake waiter owe no report",
    { task: "schema" },
    { kind: "wake", event: "normal", wait: true },
  ],
];

describe("section 13 lifecycle regressions", () => {
  test.each(lifecycleRegressions)("%s", async (_name, overrides, event) => {
    const result = await lifecycleCase(
      { task: "plain", wait: false, queued: [], cancel: false, ...overrides },
      event,
    );
    expect(result.defects).toStrictEqual([]);
  });
});
