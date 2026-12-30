import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers } from "@hegeldev/hegel/generators";
import type { Section14 } from "./section14-case.ts";

const payload = (tc: TestCase) => tc.draw(integers({ minValue: 0, maxValue: 999 }));

export const section14Generators = [
  ...(["stop", "saved-archive", "failed-archive", "failed-read", "cached-read"] as const).map(
    (request) =>
      [
        `cutoff/${request}`,
        (tc: TestCase): Section14 => ({
          kind: "cutoff",
          request,
          retries: tc.draw(integers({ minValue: 0, maxValue: 3 })),
          waited: tc.draw(booleans()),
          schema: tc.draw(booleans()),
        }),
      ] as const,
  ),
  ...(["failed-archive", "failed-read", "cached-read"] as const).map(
    (request) =>
      [
        `cutoff/${request}/wake`,
        (tc: TestCase): Section14 => ({
          kind: "cutoff",
          request,
          retries: tc.draw(integers({ minValue: 1, maxValue: 3 })),
          waited: tc.draw(booleans()),
          schema: tc.draw(booleans()),
          wake: true,
        }),
      ] as const,
  ),
  ...(["before-exit", "after-exit", "failed-archive"] as const).flatMap((timing) =>
    [false, true].map(
      (once) =>
        [
          `intermediate/${timing}/once:${once}`,
          (tc: TestCase): Section14 => ({
            kind: "intermediate",
            timing,
            once,
            waited: tc.draw(booleans()),
          }),
        ] as const,
    ),
  ),
  ...([1, 2] as const).flatMap((parts) =>
    [false, true].map(
      (sibling) =>
        [
          `schema/${parts}-part/sibling:${sibling}`,
          (tc: TestCase): Section14 => ({
            kind: "schema",
            parts,
            sibling,
            value: payload(tc),
          }),
        ] as const,
    ),
  ),
  ...(["live", "cancelled"] as const).map(
    (helperWait) =>
      [
        `schema/1-part/helper-wait:${helperWait}`,
        (tc: TestCase): Section14 => ({
          kind: "schema",
          parts: 1,
          sibling: true,
          value: payload(tc),
          helperWait,
        }),
      ] as const,
  ),
  ...(["async-no-pid", "launcher-throws", "before-ack"] as const).map(
    (transport) =>
      [
        `startup/${transport}`,
        (tc: TestCase): Section14 => ({
          kind: "startup",
          transport,
          schema: tc.draw(booleans()),
        }),
      ] as const,
  ),
  ...(
    [
      "archive",
      "reopen",
      "retry",
      "held-order",
      "held-order-reopen",
      "active-retry",
      "reopen-save-fails",
      "retry-save-fails",
    ] as const
  ).map(
    (decision) =>
      [
        `sibling/${decision}`,
        (tc: TestCase): Section14 => ({
          kind: "sibling",
          decision,
          extra: tc.draw(integers({ minValue: 0, maxValue: 2 })),
        }),
      ] as const,
  ),
];
