import assert from "node:assert/strict";
import { Hegel } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, oneOf, sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import { ceilMinute, formatLocalTime, readUsageLimitNotice } from "../usage-limit";

const MAX = 8_640_000_000_000_000;
const REQUIRED = [
  "date-max",
  "date-min",
  "just-outside",
  "fraction-preserved",
  "non-string-provider",
] as const;
type Label = (typeof REQUIRED)[number];

type WireEpoch =
  | number
  | string
  | null
  | undefined
  | boolean
  | ReadonlyArray<never>
  | { ms: number };

function drawEpoch(tc: TestCase): WireEpoch {
  const kind = tc.draw(sampledFrom(["edge", "fraction", "interior", "misTyped"] as const));
  const generate = {
    edge: () =>
      tc.draw(
        sampledFrom([
          -MAX - 1,
          -MAX,
          -0,
          0,
          MAX,
          MAX + 1,
          Number.NaN,
          Number.POSITIVE_INFINITY,
          Number.NEGATIVE_INFINITY,
        ]),
      ),
    fraction: () => tc.draw(integers({ minValue: -100_000, maxValue: 100_000 })) + 0.25,
    interior: () => tc.draw(integers({ minValue: -MAX, maxValue: MAX })),
    misTyped: () => tc.draw(sampledFrom(["0", `${MAX}`, null, undefined, true, [], { ms: 0 }])),
  };
  return generate[kind]();
}

function markEpoch(epoch: number, provider: unknown, hit: Hit<Label>): void {
  if (epoch === MAX) {
    hit("date-max");
  }
  if (epoch === -MAX) {
    hit("date-min");
  }
  if (!Number.isInteger(epoch)) {
    hit("fraction-preserved");
  }
  if (provider !== undefined && typeof provider !== "string") {
    hit("non-string-provider");
  }
}

function drawNotice(tc: TestCase) {
  const resetsAt = drawEpoch(tc);
  const name = tc.draw(text({ maxSize: 32 }));
  const provider: unknown = tc.draw(sampledFrom([name, "", null, false, 1, { id: name }]));
  return tc.draw(booleans()) ? { resetsAt, provider } : { resetsAt };
}

function assertEpoch(tc: TestCase, hit: Hit<Label>): void {
  const notice = drawNotice(tc);
  const { resetsAt, provider } = notice;
  tc.note(`reset type=${typeof resetsAt}, notice=${JSON.stringify(notice)}`);
  const decoded = readUsageLimitNotice(notice);
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || Math.abs(resetsAt) > MAX) {
    assert.equal(decoded, undefined);
    if (resetsAt === MAX + 1 || resetsAt === -MAX - 1) {
      hit("just-outside");
    }
    return;
  }
  assert.deepEqual(decoded, {
    resetsAt,
    provider: typeof provider === "string" ? provider : undefined,
  });
  markEpoch(resetsAt, provider, hit);
}

describe("usage-limit notices", () => {
  test("ignores a reset timestamp sent without a notice object", () => {
    assert.equal(readUsageLimitNotice(1_792_548_000_000), undefined);
  });

  test("SH04 preserves valid Date-range resets and normalizes the provider", async () => {
    await reachRun(propertySettings(), REQUIRED, (tc, hit) => {
      assertEpoch(tc, hit);
    });
  });
});

const minute = 60_000;
const instants = [
  "2026-04-04T16:00:00Z",
  "2026-10-03T16:00:00Z",
  "2026-10-04T13:00:00Z",
  "2026-10-05T00:00:00Z",
].map((iso) => Date.parse(iso));

function assertReset(tc: TestCase): void {
  const zone = tc.draw(sampledFrom(["Australia/Melbourne", "Etc/UTC"]));
  const anchor = tc.draw(sampledFrom(instants));
  const offset = tc.draw(
    oneOf(
      integers({ minValue: -120 * minute, maxValue: 120 * minute }),
      sampledFrom([-minute, -1, 0, 1]),
    ),
  );
  const reset = anchor + offset;
  vi.stubEnv("TZ", zone);
  try {
    const shown = formatLocalTime(ceilMinute(reset)).replaceAll(/\s/gu, " ");
    const clock = new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    });
    const before = reset - (reset % minute);
    const parsed = [before, before + minute].find((epoch) =>
      shown.includes(clock.format(epoch).replaceAll(/\s/gu, " ")),
    );
    assert.ok(parsed !== undefined && parsed >= reset && parsed < reset + minute, shown);
    const dates = new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
    });
    assert.ok(shown.includes(dates.format(parsed)), shown);
  } finally {
    vi.unstubAllEnvs();
  }
}

describe("reset time formatting", () => {
  test("formats the rounded minute including its own date and zone across DST", async () => {
    await new Hegel((tc) => {
      assertReset(tc);
    })
      .settings(propertySettings())
      .run();
  });
});
