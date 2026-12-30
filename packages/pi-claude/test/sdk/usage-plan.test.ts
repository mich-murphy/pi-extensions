import assert from "node:assert/strict";
import { Hegel } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import {
  arrays,
  booleans,
  composite,
  integers,
  optional,
  sampledFrom,
} from "@hegeldev/hegel/generators";
import { Effect } from "effect";
import type { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { propertySettings } from "../../../../test-support/hegel-settings";
import models from "../../model-ids.json" with { type: "json" };
import { blockedUntil, ClaudeUsageQueries } from "../../sdk-usage";

const unavailable = {
  _tag: "ClaudeUsageInspectionError",
  operation: "unavailable",
  message: "Claude plan usage is unavailable.",
};

async function lookup(model: string, limits: Schema.Json, available = true) {
  return Effect.runPromise(
    blockedUntil(model).pipe(
      Effect.provide(
        ClaudeUsageQueries.fromStart(() => ({
          readUsage: async () => ({
            subscription_type: "team",
            rate_limits_available: available,
            rate_limits: limits,
          }),
          close: async () => undefined,
        })),
      ),
    ),
  );
}

const families = ["opus", "sonnet", "fable", "haiku"] as const;
const fixed = [
  ["five_hour", null],
  ["seven_day", null],
  ["seven_day_oauth_apps", null],
  ["seven_day_opus", "opus"],
  ["seven_day_sonnet", "sonnet"],
] as const;

function drawWindow(tc: TestCase) {
  return {
    usage: tc.draw(sampledFrom([100, 100, 99, 50, null]), "used percent"),
    reset: tc.draw(optional(integers({ minValue: 0, maxValue: 100 })), "reset seconds since epoch"),
  };
}

function wireWindow({ usage, reset }: ReturnType<typeof drawWindow>, index: number) {
  return {
    utilization: usage,
    utilization_precise: 99.9,
    resets_at: reset === null ? null : new Date(reset * 1000 + index).toISOString(),
  };
}

function drawPlan(tc: TestCase) {
  const present = fixed.flatMap(([key, family]) =>
    tc.draw(booleans(), `${key} present`) ? [{ key, family, ...drawWindow(tc) }] : [],
  );
  const scoped = tc.draw(
    arrays(
      composite((item) => {
        const family = item.draw(sampledFrom(families), "scoped family");
        const upper = item.draw(booleans(), "uppercase label");
        return { family, display_name: upper ? family.toUpperCase() : family, ...drawWindow(item) };
      }),
      { maxSize: 5 },
    ),
    "scoped windows",
  );
  return {
    present,
    scoped,
    family: tc.draw(sampledFrom(families), "requested family"),
    available: tc.draw(booleans(), "report available"),
  };
}

async function assertBlocking(tc: TestCase) {
  const { present, scoped, family, available } = drawPlan(tc);
  const limits = {
    ...Object.fromEntries(present.map((window, index) => [window.key, wireWindow(window, index)])),
    model_scoped: scoped.map((window, index) => ({
      display_name: window.display_name,
      ...wireWindow(window, present.length + index),
    })),
  };
  const all = [...present, ...scoped];
  const exhausted = all.flatMap((window, index) =>
    window.usage === 100 && (window.family === null || window.family === family)
      ? [window.reset === null ? null : window.reset * 1000 + index]
      : [],
  );
  const actual = lookup(models[family], limits, available);
  if (!available || all.length === 0 || exhausted.includes(null)) {
    await assert.rejects(actual, unavailable);
  } else {
    assert.equal(await actual, Math.max(0, ...exhausted.map((value) => value ?? 0)));
  }
}

const sessionReset = "2026-12-19T02:40:00Z";
const fableReset = "2026-12-24T00:00:00Z";
const full = { utilization: 100, resets_at: sessionReset };
const noReset = { utilization: 100, resets_at: null };

describe("Claude plan blocking windows", () => {
  test.each([
    ["Opus", models.opus.split("-", 2).join("-"), sessionReset],
    ["Fable", models.fable.split("-", 2).join("-"), fableReset],
  ])(
    "uses the latest applicable reset for %s, not another family's later reset",
    async (_family, model, reset) => {
      await expect(
        lookup(model, {
          five_hour: full,
          model_scoped: [{ display_name: "Fable", utilization: 100, resets_at: fableReset }],
        }),
      ).resolves.toBe(Date.parse(reset));
    },
  );

  test("uses an exhausted duplicate even though the displayed Opus window is not exhausted", async () => {
    await expect(
      lookup(models.opus, {
        seven_day_opus: { utilization: 50, resets_at: sessionReset },
        model_scoped: [{ display_name: "OPUS", utilization: 100, resets_at: fableReset }],
      }),
    ).resolves.toBe(Date.parse(fableReset));
  });

  test.each([
    ["availability is false", { five_hour: full }, false],
    ["limits are null", null, true],
    ["no windows are reported", { five_hour: null, model_scoped: [] }, true],
    [
      "an exhausted applicable window lacks a reset",
      { five_hour: full, seven_day_opus: noReset },
      true,
    ],
  ] as const)("reports usage unavailable when %s", async (_reason, limits, available) => {
    await expect(lookup(models.opus, limits, available)).rejects.toMatchObject(unavailable);
  });

  test.each([
    ["an exhausted window for another family has no reset", { seven_day_sonnet: noReset }],
    [
      "an applicable window at 99 percent has no reset",
      { five_hour: { utilization: 99, utilization_precise: 99.9, resets_at: null } },
    ],
    [
      "an applicable window with unknown usage has no reset",
      { five_hour: { utilization: null, resets_at: null } },
    ],
  ] as const)("reports no block when %s", async (_reason, limits) => {
    await expect(lookup(models.opus, limits)).resolves.toBe(0);
  });

  test("uses every exhausted applicable window to decide whether and until when to block", async () => {
    await new Hegel(async (tc) => assertBlocking(tc)).settings(propertySettings()).run();
  });
});
