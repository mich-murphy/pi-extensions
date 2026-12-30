import assert from "node:assert/strict";
import { Hegel } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import {
  arrays,
  booleans,
  composite,
  floats,
  integers,
  oneOf,
  optional,
  sampledFrom,
} from "@hegeldev/hegel/generators";
import { Effect } from "effect";
import type { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { propertySettings } from "../../../../test-support/hegel-settings";
import { ClaudeUsageQueries, formatClaudeUsageStatus, inspectClaudeUsage } from "../../sdk-usage";

const parseError = {
  _tag: "ClaudeUsageInspectionError",
  operation: "parse",
  message: "Claude returned usage data in a format pi-claude does not recognize.",
};
const reset = "2026-12-19T02:40:00Z";
const validWindow = { utilization: 0, resets_at: reset };

function response(rate_limits: Schema.Json) {
  return { subscription_type: "team", rate_limits_available: true, rate_limits };
}

async function inspect(raw: Schema.Json) {
  return Effect.runPromise(
    inspectClaudeUsage().pipe(
      Effect.provide(
        ClaudeUsageQueries.fromStart(() => ({
          readUsage: async () => raw,
          close: async () => undefined,
        })),
      ),
    ),
  );
}

function row(usedPercent: number | null, resetsAt: string | null) {
  return { name: "Current session", usedPercent, resetsAt };
}

async function withReset(resets_at: Schema.Json) {
  return inspect(response({ five_hour: { utilization: 0, resets_at } }));
}

async function withUtilization(utilization: Schema.Json) {
  return inspect(response({ five_hour: { utilization, resets_at: reset } }));
}

const pad = (number: number, size = 2) => String(number).padStart(size, "0");

function drawCalendarDate(tc: TestCase) {
  const year = tc.draw(
    oneOf(
      integers({ minValue: 0, maxValue: 9999 }),
      sampledFrom([1900, 2000, 2024, 2100, 2023, 1600, 2400, 0]),
    ),
    "year",
  );
  const month = tc.draw(integers({ minValue: 0, maxValue: 13 }), "month");
  const day = tc.draw(
    oneOf(integers({ minValue: 0, maxValue: 32 }), integers({ minValue: 28, maxValue: 31 })),
    "day",
  );
  return { year, month, day };
}

function validCalendarDay(year: number, month: number, day: number) {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= 31 &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() + 1 === month &&
    date.getUTCDate() === day
  );
}

async function assertCalendarDate(tc: TestCase) {
  const { year, month, day } = drawCalendarDate(tc);
  const timestamp = `${pad(year, 4)}-${pad(month)}-${pad(day)}T12:00:00Z`;
  if (validCalendarDay(year, month, day)) {
    const status = await withReset(timestamp);
    assert.deepEqual(status.windows, [row(0, timestamp)]);
  } else {
    await assert.rejects(withReset(timestamp), parseError);
  }
}

function drawOffsetTimestamps(tc: TestCase) {
  const part = (label: string, minValue: number, maxValue: number, size = 2) =>
    pad(tc.draw(integers({ minValue, maxValue }), label), size);
  const date = `${part("year", 1970, 9999, 4)}-${part("month", 1, 12)}-${part("day", 1, 28)}`;
  const time = `${part("hour", 0, 23)}:${part("minute", 0, 59)}:${part("second", 0, 59)}`;
  const offset = `${part("offset hour", 0, 23)}:${part("offset minute", 0, 59)}`;
  const fraction = part("six-digit fraction", 0, 999_999, 6);
  return [`${date}T${time}+${offset}`, `${date}T${time}-${offset}`, `${date}T${time}.${fraction}Z`];
}

const fixedWindows = {
  five_hour: "Current session",
  seven_day: "All models weekly",
  seven_day_oauth_apps: "OAuth apps weekly",
  seven_day_opus: "Opus weekly",
  seven_day_sonnet: "Sonnet weekly",
} as const;

function drawWindow(tc: TestCase) {
  return {
    utilization: tc.draw(optional(integers({ minValue: 0, maxValue: 100 })), "use"),
    resets_at: tc.draw(sampledFrom([null, reset, "2026-12-24T00:00:00Z"]), "reset"),
  };
}

function drawReport(tc: TestCase) {
  const fixed = Object.entries(fixedWindows).map(([key, label]) => ({
    key,
    label,
    window: tc.draw(sampledFrom(["absent", "null", "present"]), key),
    payload: drawWindow(tc),
  }));
  const scoped = tc.draw(
    arrays(
      composite((item) => ({
        display_name: item.draw(
          sampledFrom(["Opus", "opus", "OPUS", "Fable", "fable", "Sonnet", "x", "Current session"]),
          "label",
        ),
        ...drawWindow(item),
      })),
      { maxSize: 6 },
    ),
    "scoped",
  );
  const subscription = tc.draw(sampledFrom(["team", "max", null]), "subscription");
  const available = tc.draw(booleans(), "available");
  const extra = tc.draw(sampledFrom(["absent", "null", "on", "off"] as const), "extra usage");
  return { fixed, scoped, subscription, available, extra };
}

async function assertProjection(tc: TestCase) {
  const { fixed, scoped, subscription, available, extra } = drawReport(tc);
  const raw = {
    subscription_type: subscription,
    rate_limits_available: available,
    rate_limits: {
      ...Object.fromEntries(
        fixed
          .filter(({ window }) => window !== "absent")
          .map(({ key, window, payload }) => [key, window === "present" ? payload : null]),
      ),
      model_scoped: scoped,
      ...{
        absent: {},
        null: { extra_usage: null },
        on: { extra_usage: { is_enabled: true } },
        off: { extra_usage: { is_enabled: false } },
      }[extra],
    },
  };
  const reportedWindows = [
    ...fixed
      .filter(({ window }) => window === "present")
      .map(({ label, payload }) => ({
        name: label,
        usedPercent: payload.utilization,
        resetsAt: payload.resets_at,
      })),
    ...scoped.map(({ display_name, utilization, resets_at }) => ({
      name: `${display_name} weekly`,
      usedPercent: utilization,
      resetsAt: resets_at,
    })),
  ];
  const labels = reportedWindows.map(({ name }) => name.toLowerCase());
  assert.deepEqual(await inspect(raw), {
    subscriptionType: subscription,
    rateLimitsAvailable: available,
    reportedWindows,
    windows: reportedWindows.filter((_, index) => labels.indexOf(labels[index] ?? "") === index),
    extraUsageEnabled: { absent: null, null: null, on: true, off: false }[extra],
  });
}

const settings = propertySettings();

describe("Claude plan usage response", () => {
  test.each([
    ["a non-object report", "PRIVATE"],
    ["a missing subscription", { rate_limits_available: true, rate_limits: {} }],
    ["a non-string subscription", { ...response({}), subscription_type: { private: true } }],
    ["missing availability", { subscription_type: "team", rate_limits: {} }],
    ["non-boolean availability", { ...response({}), rate_limits_available: "PRIVATE" }],
    ["missing limits", { subscription_type: "team", rate_limits_available: true }],
    ["non-object limits", response([])],
    ["an empty five-hour window", response({ five_hour: {} })],
    ["a missing reset", response({ seven_day: { utilization: 12 } })],
    [
      "a missing utilization despite precise usage",
      response({ five_hour: { utilization_precise: 99.9, resets_at: reset } }),
    ],
    ["a non-object fixed window", response({ seven_day_sonnet: "PRIVATE" })],
    ["non-array scoped windows", response({ model_scoped: { private: true } })],
    ["a non-object scoped window", response({ model_scoped: [null] })],
    ["a missing scoped label", response({ model_scoped: [validWindow] })],
    ["an empty scoped label", response({ model_scoped: [{ ...validWindow, display_name: "" }] })],
    [
      "a non-string scoped label",
      response({ model_scoped: [{ ...validWindow, display_name: 7 }] }),
    ],
    ["a non-object extra-usage report", response({ extra_usage: [] })],
    ["a missing extra-usage flag", response({ extra_usage: {} })],
    ["a non-boolean extra-usage flag", response({ extra_usage: { is_enabled: "PRIVATE" } })],
  ] as const)("reports a safe parse failure for %s", async (_name, input) => {
    await expect(inspect(input)).rejects.toMatchObject(parseError);
  });

  test("accepts null limits and ignores unrelated detail fields", async () => {
    await expect(
      inspect({
        subscription_type: null,
        rate_limits_available: false,
        rate_limits: null,
        unknown: true,
      }),
    ).resolves.toStrictEqual({
      subscriptionType: null,
      rateLimitsAvailable: false,
      windows: [],
      reportedWindows: [],
      extraUsageEnabled: null,
    });
    const used = {
      utilization: 64.1,
      resets_at: reset,
      utilization_precise: 99.9,
      other: "PRIVATE",
    };
    const status = await inspect({
      ...response({ five_hour: used, extra_usage: { is_enabled: false, other: [] }, unknown: 7 }),
      unknown: "PRIVATE",
    });
    expect(status).toStrictEqual({
      subscriptionType: "team",
      rateLimitsAvailable: true,
      windows: [row(64.1, reset)],
      reportedWindows: [row(64.1, reset)],
      extraUsageEnabled: false,
    });
    const localReset = new Date(reset).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    });
    expect(formatClaudeUsageStatus(status)).toBe(
      `Current session: 35.9% remaining, resets ${localReset}\nExtra usage: disabled`,
    );
  });

  test.each([0, 100, null])("preserves the utilization value %s", async (used) => {
    await expect(withUtilization(used)).resolves.toMatchObject({ windows: [row(used, reset)] });
  });

  test.each(["0", "100.0", Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY])(
    "rejects the invalid utilization %o without coercion",
    async (used) => {
      await expect(withUtilization(used)).rejects.toMatchObject(parseError);
    },
  );

  test("preserves fractional utilization without rounding", async () => {
    await new Hegel(async (tc) => {
      const used = tc.draw(integers({ minValue: 0, maxValue: 10_000 }), "hundredths") / 100;
      const status = await withUtilization(used);
      assert.deepEqual(status.windows, [row(used, reset)]);
    })
      .settings(settings)
      .run();
  });

  test("rejects an out-of-range utilization even when another window is valid", async () => {
    await new Hegel(async (tc) => {
      const utilization = tc.draw(
        oneOf(
          floats({ minValue: -1e9, maxValue: -0.001, allowNan: false }),
          floats({ minValue: 100.001, maxValue: 1e9, allowNan: false }),
        ),
        "out-of-range use",
      );
      const sibling = {
        ...validWindow,
        utilization: tc.draw(integers({ minValue: 0, maxValue: 10_000 }), "valid hundredths") / 100,
      };
      const bad = { ...validWindow, utilization };
      const limits = tc.draw(
        sampledFrom([
          { five_hour: bad, seven_day: sibling },
          { five_hour: sibling, seven_day_opus: bad },
          { five_hour: sibling, model_scoped: [{ ...bad, display_name: "Opus" }] },
        ]),
        "location of bad window",
      );
      await assert.rejects(inspect(response(limits)), parseError);
    })
      .settings(settings)
      .run();
  });

  test("accepts exactly the real Gregorian calendar dates", async () => {
    await new Hegel(async (tc) => assertCalendarDate(tc)).settings(settings).run();
  });

  test.each(["2000-02-29T12:00:00Z", "0000-02-29T12:00:00Z", null])(
    "preserves the valid reset %s",
    async (timestamp) => {
      await expect(withReset(timestamp)).resolves.toMatchObject({ windows: [row(0, timestamp)] });
    },
  );

  test.each([
    "1900-02-29T12:00:00Z",
    "2023-02-29T12:00:00Z",
    "2024-01-01T12:00:00",
    "2024-01-01T24:00:00Z",
    "2024-01-01T12:60:00Z",
    "2024-01-01T12:00:60Z",
    "2024-01-01T12:00:00+24:00",
    "2024-01-01T12:00:00-00:60",
    "2024-01-01T12:00:00.Z",
    2024,
  ])("rejects the invalid reset %o rather than normalizing it", async (timestamp) => {
    await expect(withReset(timestamp)).rejects.toMatchObject(parseError);
  });

  test.each([
    "1970-01-01T00:00:00+00:00",
    "9999-12-28T23:59:59-23:59",
    "2024-01-01T12:00:00.1Z",
    "2024-01-01T12:00:00.012345678Z",
  ])("keeps the offset and fraction in reset %s", async (timestamp) => {
    await expect(withReset(timestamp)).resolves.toMatchObject({ windows: [row(0, timestamp)] });
  });

  test("preserves original offset timestamps and fractional seconds", async () => {
    await new Hegel(async (tc) => {
      for (const timestamp of drawOffsetTimestamps(tc)) {
        const status = await withReset(timestamp);
        assert.deepEqual(status.windows, [row(0, timestamp)]);
      }
    })
      .settings(settings)
      .run();
  });

  test("keeps fixed windows in display order and shows the first case-insensitive label only", async () => {
    await new Hegel(async (tc) => assertProjection(tc)).settings(settings).run();
  });
});
