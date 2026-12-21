import assert from "node:assert/strict";
import { Hegel } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import {
  arrays,
  floats,
  integers,
  oneOf,
  optional,
  sampledFrom,
  tuples,
} from "@hegeldev/hegel/generators";
import type { Schema } from "effect";
import { Effect } from "effect";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import { blockedUntil, ClaudeUsageQueries, inspectClaudeUsage } from "../sdk-usage";
import type { ClaudeUsageStatus } from "../sdk-usage";

const settings = propertySettings(200);

const FIXED = [
  ["five_hour", "Current session"],
  ["seven_day", "All models weekly"],
  ["seven_day_oauth_apps", "OAuth apps weekly"],
  ["seven_day_opus", "Opus weekly"],
  ["seven_day_sonnet", "Sonnet weekly"],
] as const;

const SCOPED_NAMES = ["Opus", "opus", "OPUS", "Fable", "fable", "Sonnet", "x", "Current session"];

type Window = { utilization: number | null; resets_at: string | null };

type Candidate = { name: string; usedPercent: number | null };

type Outcome = { status: ClaudeUsageStatus } | { failed: string };

async function inspect(rateLimits: Schema.Json): Promise<Outcome> {
  const response = {
    subscription_type: null,
    rate_limits_available: true,
    rate_limits: rateLimits,
  };

  const layer = ClaudeUsageQueries.fromStart(() => ({
    readUsage: async () => response,
    close: async () => undefined,
  }));

  return Effect.runPromise(
    inspectClaudeUsage().pipe(
      Effect.provide(layer),
      Effect.match({
        onSuccess: (status): Outcome => ({ status }),
        onFailure: (error): Outcome => ({
          failed: "operation" in error ? error.operation : "undefined",
        }),
      }),
    ),
  );
}

function drawWindow(tc: TestCase): Window | null | undefined {
  const kind = tc.draw(integers({ minValue: 0, maxValue: 2 }));

  if (kind === 0) {
    return undefined;
  }

  if (kind === 1) {
    return null;
  }

  const utilization = tc.draw(optional(integers({ minValue: 0, maxValue: 100 })));

  return { utilization, resets_at: null };
}

async function assertDedupe(tc: TestCase): Promise<void> {
  const rateLimits: Partial<Record<(typeof FIXED)[number][0], Window | null>> & {
    model_scoped?: Array<{ display_name: string; utilization: number | null; resets_at: null }>;
  } = {};

  const candidates: Array<Candidate> = [];

  for (const [key, name] of FIXED) {
    const window = drawWindow(tc);

    if (window !== undefined) {
      rateLimits[key] = window;
    }

    if (window) {
      candidates.push({ name, usedPercent: window.utilization });
    }
  }

  const scoped = tc.draw(
    arrays(tuples(sampledFrom(SCOPED_NAMES), optional(integers({ minValue: 0, maxValue: 100 }))), {
      maxSize: 6,
    }),
  );

  rateLimits.model_scoped = scoped.map(([display_name, utilization]) => ({
    display_name,
    utilization,
    resets_at: null,
  }));

  for (const [display, usedPercent] of scoped) {
    candidates.push({ name: `${display} weekly`, usedPercent });
  }

  const outcome = await inspect(rateLimits);
  assert.ok("status" in outcome);
  const keys = outcome.status.windows.map((w) => w.name.toLowerCase());
  assert.equal(new Set(keys).size, keys.length);
  const expectedKeys = new Set(candidates.map((c) => c.name.toLowerCase()));
  assert.deepEqual(new Set(keys), expectedKeys);
  let previous = -1;

  for (const window of outcome.status.windows) {
    const first = candidates.findIndex((c) => c.name.toLowerCase() === window.name.toLowerCase());
    assert.equal(candidates[first]?.name, window.name);
    assert.equal(candidates[first]?.usedPercent, window.usedPercent);
    assert.ok(first > previous);
    previous = first;
  }
}

async function assertUtilizationBounds(tc: TestCase): Promise<void> {
  const bad = tc.draw(
    oneOf(
      floats({ minValue: 100.001, maxValue: 1e9 }),
      floats({ minValue: -1e9, maxValue: -0.001 }),
    ),
  );

  const where = tc.draw(sampledFrom(["five_hour", "seven_day_opus", "model_scoped"]));
  const good = tc.draw(integers({ minValue: 0, maxValue: 100 }));
  const window = { utilization: bad, resets_at: null };
  const goodWindow = { utilization: good, resets_at: null };

  const limits =
    where === "model_scoped"
      ? {
          model_scoped: [
            { ...goodWindow, display_name: "ok" },
            { ...window, display_name: "m" },
          ],
        }
      : { seven_day: goodWindow, [where]: window };

  assert.deepEqual(await inspect(limits), { failed: "parse" });
  const edge = tc.draw(sampledFrom([0, 100]));
  const accepted = await inspect({ five_hour: { utilization: edge, resets_at: null } });
  assert.ok("status" in accepted);
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

function isRealDate(year: number, month: number, day: number): boolean {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);

  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

async function assertResetDate(tc: TestCase): Promise<void> {
  const year = tc.draw(
    oneOf(
      integers({ minValue: 0, maxValue: 9999 }),
      sampledFrom([1900, 2000, 2024, 2100, 2023, 1600, 2400, 0]),
    ),
  );

  const month = tc.draw(oneOf(integers({ minValue: 0, maxValue: 13 }), sampledFrom([2, 2, 4, 12])));

  const day = tc.draw(
    oneOf(integers({ minValue: 0, maxValue: 32 }), integers({ minValue: 28, maxValue: 31 })),
  );

  const resets = `${pad(year, 4)}-${pad(month)}-${pad(day)}T12:00:00Z`;
  const outcome = await inspect({ five_hour: { utilization: null, resets_at: resets } });
  const valid = month >= 1 && month <= 12 && day >= 1 && isRealDate(year, month, day);
  assert.equal("status" in outcome, valid, resets);
}

const resetVariants = [
  "positive offset",
  "negative offset",
  "fraction",
  "null",
  "no zone",
  "24 hour",
  "minute 60",
  "second 60",
  "offset hour 24",
  "offset minute 60",
  "empty fraction",
  "wrong type",
] as const;
const utilizationVariants = [
  "finite",
  "null utilization",
  "nonfinite",
  "wrong utilization type",
] as const;
const timestampReach = [...resetVariants, ...utilizationVariants] as const;

function drawTimestamp(tc: TestCase) {
  const year = tc.draw(integers({ minValue: 1970, maxValue: 9999 }));
  const month = tc.draw(integers({ minValue: 1, maxValue: 12 }));
  const day = tc.draw(integers({ minValue: 1, maxValue: 28 }));
  const hour = tc.draw(integers({ minValue: 0, maxValue: 23 }));
  const minute = tc.draw(integers({ minValue: 0, maxValue: 59 }));
  const second = tc.draw(integers({ minValue: 0, maxValue: 59 }));
  const offsetHour = tc.draw(integers({ minValue: 0, maxValue: 23 }));
  const offsetMinute = tc.draw(integers({ minValue: 0, maxValue: 59 }));
  const fraction = tc.draw(integers({ minValue: 0, maxValue: 999_999 }));
  const date = `${year}-${pad(month)}-${pad(day)}T`;
  const time = `${pad(hour)}:${pad(minute)}:${pad(second)}`;
  const offset = `${pad(offsetHour)}:${pad(offsetMinute)}`;
  const variant = tc.draw(sampledFrom(resetVariants), "reset variant");
  const resets = {
    "positive offset": [`${date}${time}+${offset}`, true],
    "negative offset": [`${date}${time}-${offset}`, true],
    fraction: [`${date}${time}.${pad(fraction, 6)}Z`, true],
    null: [null, true],
    "no zone": [`${date}${time}`, false],
    "24 hour": [`${date}24:${pad(minute)}:${pad(second)}Z`, false],
    "minute 60": [`${date}${pad(hour)}:60:${pad(second)}Z`, false],
    "second 60": [`${date}${pad(hour)}:${pad(minute)}:60Z`, false],
    "offset hour 24": [`${date}${time}+24:${pad(offsetMinute)}`, false],
    "offset minute 60": [`${date}${time}-${pad(offsetHour)}:60`, false],
    "empty fraction": [`${date}${time}.Z`, false],
    "wrong type": [year, false],
  } as const;
  const [reset, valid] = resets[variant];
  return { reset, valid, variant, goodReset: `${date}${time}Z` };
}

function drawUtilization(tc: TestCase) {
  const finite = tc.draw(integers({ minValue: 0, maxValue: 10_000 })) / 100;
  const nonfinite = tc.draw(
    sampledFrom([Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]),
  );
  const variant = tc.draw(sampledFrom(utilizationVariants), "utilization variant");
  const values = {
    finite: [finite, true],
    "null utilization": [null, true],
    nonfinite: [nonfinite, false],
    "wrong utilization type": [`${finite}`, false],
  } as const;
  const [value, valid] = values[variant];
  return { value, valid, variant };
}

async function checkUsageFields(reset: Schema.Json, utilization: Schema.Json, valid: boolean) {
  const withFields = await inspect({ five_hour: { utilization, resets_at: reset } });
  if (!valid) {
    assert.deepEqual(withFields, { failed: "parse" });
    return;
  }
  assert.ok("status" in withFields);
  assert.deepEqual(withFields.status.windows, [
    { name: "Current session", usedPercent: utilization, resetsAt: reset },
  ]);
}

async function assertTimestamp(
  tc: TestCase,
  hit: (label: (typeof timestampReach)[number]) => void,
) {
  const reset = drawTimestamp(tc);
  const utilization = drawUtilization(tc);
  tc.note(`reset=${String(reset.reset)} utilization=${String(utilization.value)}`);
  await checkUsageFields(reset.reset, 0, reset.valid);
  await checkUsageFields(reset.goodReset, utilization.value, utilization.valid);
  hit(reset.variant);
  hit(utilization.variant);
}

const FAMILIES = ["opus", "sonnet", "fable", "haiku"];

async function lookUp(modelId: string, rate_limits: Schema.Json, rate_limits_available = true) {
  const layer = ClaudeUsageQueries.fromStart(() => ({
    readUsage: async () => ({ subscription_type: null, rate_limits_available, rate_limits }),
    close: async () => undefined,
  }));
  return Effect.runPromise(
    blockedUntil(modelId).pipe(
      Effect.catch(({ message }) => Effect.succeed(message)),
      Effect.provide(layer),
    ),
  );
}

async function assertBlockedUntil(tc: TestCase): Promise<void> {
  const family = tc.draw(sampledFrom(FAMILIES));
  const available = tc.draw(sampledFrom([true, true, true, false]));
  const scoped = tc.draw(arrays(sampledFrom(SCOPED_NAMES), { maxSize: 5 }));
  const draw = (rank: number) => ({
    utilization: tc.draw(sampledFrom([null, 50, 99, 100, 100])),
    utilization_precise: 99.9,
    resets_at: tc.draw(sampledFrom([true, true, true, false]))
      ? new Date(tc.draw(integers({ minValue: 0, maxValue: 100 })) * 1000 + rank).toISOString()
      : null,
  });
  const fixed = FIXED.map(([key, name], index) => ({ key, name, window: draw(index) }));
  const model_scoped = scoped.map((display_name, index) => ({ display_name, ...draw(index + 5) }));
  const actual = await lookUp(
    `claude-5.5-${family}`,
    { ...Object.fromEntries(fixed.map(({ key, window }) => [key, window])), model_scoped },
    available,
  );
  const blocking = [
    ...fixed,
    ...model_scoped.map((window) => ({ name: window.display_name, window })),
  ].filter(({ name, window }) => {
    const owner = FAMILIES.find((candidate) => name.toLowerCase().startsWith(candidate));
    return window.utilization === 100 && (owner === undefined || owner === family);
  });
  if (!available || blocking.some(({ window }) => window.resets_at === null)) {
    assert.equal(actual, "Claude plan usage is unavailable.");
    return;
  }
  assert.equal(
    actual,
    Math.max(0, ...blocking.map(({ window }) => Date.parse(window.resets_at ?? ""))),
  );
}

describe("usage response parsing properties", () => {
  test("waits for the latest exhausted window that applies to the model", async () => {
    await new Hegel(async (tc) => assertBlockedUntil(tc)).settings(settings).run();
  });

  test("an exhausted Fable week does not delay an Opus session", async () => {
    const limits = {
      five_hour: { utilization: 100, resets_at: "2026-12-19T02:40:00Z" },
      model_scoped: [
        { display_name: "Fable", utilization: 100, resets_at: "2026-12-24T00:00:00Z" },
      ],
    };
    assert.equal(await lookUp("claude-5.5-opus", limits), Date.parse("2026-12-19T02:40:00Z"));
    assert.equal(await lookUp("claude-5.2-fable", limits), Date.parse("2026-12-24T00:00:00Z"));
  });

  test("missing plan data is unavailable, not unblocked", async () => {
    assert.equal(await lookUp("claude-5.5-opus", null), "Claude plan usage is unavailable.");
  });

  test("window names are unique case-insensitively, first wins, model-scoped last", async () => {
    await new Hegel(async (tc) => assertDedupe(tc)).settings(settings).run();
  });

  test("utilization outside 0..100 is a parse error", async () => {
    await new Hegel(async (tc) => assertUtilizationBounds(tc)).settings(settings).run();
  });

  test("reset dates are accepted exactly when they are real calendar dates", async () => {
    await new Hegel(async (tc) => assertResetDate(tc)).settings(settings).run();
  });

  test("validates clock, offset, fractional syntax and utilization types without rewriting resets", async () => {
    await reachRun(propertySettings(100), timestampReach, async (tc, hit) =>
      assertTimestamp(tc, hit),
    );
  });
});
