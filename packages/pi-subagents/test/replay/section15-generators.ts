import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import type { Section15 } from "./section15-case.ts";
import { scheduleKinds } from "./section15-schedule.ts";

export const section15Generators = [
  [
    "two clearing retries and Restore",
    (tc: TestCase): Section15 => ({
      kind: "overlap",
      reverse: tc.draw(booleans()),
      stagger: tc.draw(integers({ minValue: 1, maxValue: 50 })),
      retry: tc.draw(booleans()),
      reopen: tc.draw(booleans()),
      reportWake: tc.draw(booleans()),
      stopAgain: tc.draw(booleans()),
      schedule: tc.draw(arrays(sampledFrom(scheduleKinds), { maxSize: 6 })),
    }),
  ],
  ...(["retry", "close", "crash", "save-close", "save-crash"] as const).flatMap((boundary) =>
    [false, true].map(
      (first) =>
        [
          `taken report, ${boundary}, first: ${first}`,
          (tc: TestCase): Section15 => ({
            kind: "report-recovery",
            first,
            boundary,
            retryFailures: tc.draw(integers({ minValue: 0, maxValue: 2 })),
          }),
        ] as const,
    ),
  ),
  ...(["wrong", "missing", "read-once", "none"] as const).map(
    (fault) =>
      [
        `held report, waiting questions, transcript ${fault}`,
        (tc: TestCase): Section15 => ({
          kind: "progress",
          fault,
          waiters: tc.draw(integers({ minValue: 0, maxValue: 4 })),
        }),
      ] as const,
  ),
  ...(["before-ack", "launcher-throws", "async-no-pid"] as const).map(
    (transport) =>
      [
        `rejected failure save before close: ${transport}`,
        (tc: TestCase): Section15 => ({
          kind: "known-failure",
          transport,
          retry: tc.draw(booleans()),
        }),
      ] as const,
  ),
  ...(["none", "failed", "saved"] as const).map(
    (restore) =>
      [
        `name reuse, restore: ${restore}`,
        (tc: TestCase): Section15 => ({ kind: "name", restore, late: tc.draw(booleans()) }),
      ] as const,
  ),
  [
    "reports to an exited reservation",
    (tc: TestCase): Section15 => ({
      kind: "exited",
      retries: tc.draw(integers({ minValue: 0, maxValue: 3 })),
      reopen: tc.draw(booleans()),
    }),
  ],
  ...(["quiet", "user"] as const).map(
    (first) =>
      [
        `overlapping Stops, ${first} first`,
        (tc: TestCase): Section15 => ({
          kind: "stops",
          first,
          failSecond: tc.draw(booleans()),
          wake: tc.draw(booleans()),
        }),
      ] as const,
  ),
  ...(["send", "settlement"] as const).map(
    (during) =>
      [
        `post-save notification during ${during}`,
        (): Section15 => ({ kind: "notification", during }),
      ] as const,
  ),
] as const;

export const section15Regressions = [
  [
    "older timer duplicates the newer report",
    { kind: "overlap", reverse: false, stagger: 1, retry: false, reopen: false },
  ],
  [
    "wrong transcript cannot strand a wake waiter",
    { kind: "progress", fault: "wrong", waiters: 0 },
  ],
  [
    "unsaved no-PID launch failure is an interruption on reopen",
    { kind: "known-failure", transport: "async-no-pid", retry: false },
  ],
  ["latest archived generation receives the wake", { kind: "name", restore: "none" }],
  [
    "a later report is not steered to the exited helper",
    { kind: "exited", retries: 0, reopen: false },
  ],
] as const satisfies ReadonlyArray<readonly [string, Section15]>;
