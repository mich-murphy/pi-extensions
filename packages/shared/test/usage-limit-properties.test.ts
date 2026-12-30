import { integers, oneOf, sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings.ts";
import { ceilMinute, readUsageLimitNotice, USAGE_LIMIT_CHANNEL } from "../usage-limit.ts";

const max = 8_640_000_000_000_000;

describe("usage limit", () => {
  test("the usage-limit channel carries a reset object, not a bare epoch", () => {
    expect(USAGE_LIMIT_CHANNEL).toBe("usage-limit");
    expect(readUsageLimitNotice(1_792_548_000_000)).toBeUndefined();
    expect(readUsageLimitNotice(null)).toBeUndefined();
    expect(readUsageLimitNotice({ provider: "claude" })).toBeUndefined();
    expect(readUsageLimitNotice({ resetsAt: 1_792_548_000_000, provider: "claude" })).toStrictEqual(
      {
        resetsAt: 1_792_548_000_000,
        provider: "claude",
      },
    );
  });

  test.each([
    ["positive limit", max],
    ["negative limit", -max],
    ["zero", 0],
    ["negative zero", -0],
    ["negative interior", -12_345_678],
    ["positive interior", 12_345_678],
    ["positive fraction", 42.25],
    ["negative fraction", -41.75],
  ])("preserves the exact epoch for %s and drops unrelated fields", (_name, resetsAt) => {
    expect(readUsageLimitNotice({ resetsAt, provider: "", ignored: true })).toStrictEqual({
      resetsAt,
      provider: "",
    });
  });

  test.each([
    ["past positive limit", max + 1],
    ["past negative limit", -max - 1],
    ["NaN", Number.NaN],
    ["positive infinity", Infinity],
    ["negative infinity", -Infinity],
    ["string zero", "0"],
    ["string limit", "8640000000000000"],
    ["null", null],
    ["undefined", undefined],
    ["true", true],
    ["array", [0]],
    ["object", { ms: 0 }],
  ])("rejects %s as an epoch", (_name, resetsAt) => {
    expect(readUsageLimitNotice({ resetsAt })).toBeUndefined();
  });

  test.each([
    ["undefined", undefined],
    ["null", null],
    ["false", false],
    ["number", 4],
    ["object", {}],
  ])("normalizes a %s provider to an explicit undefined", (_name, provider) => {
    expect(readUsageLimitNotice({ resetsAt: 0, provider })).toStrictEqual({
      resetsAt: 0,
      provider: undefined,
    });
  });

  test("adds an explicit undefined for a missing provider", () => {
    expect(readUsageLimitNotice({ resetsAt: 0 })).toStrictEqual({
      resetsAt: 0,
      provider: undefined,
    });
  });

  test.each([
    [60_000, 60_000],
    [59_999, 60_000],
    [60_001, 120_000],
    [-60_001, -60_000],
    [0, 0],
    [-60_000, -60_000],
    [122_021, 180_000],
  ])("rounds epoch %s up to minute %s without advancing an exact minute", (epoch, expected) => {
    const rounded = ceilMinute(epoch);
    expect(rounded).toBe(expected);
    expect(rounded - epoch).toBeGreaterThanOrEqual(0);
    expect(rounded - epoch).toBeLessThan(60_000);
  });
});

const resets = oneOf(
  integers({ minValue: -8_640_000_000_000_010, maxValue: 8_640_000_000_000_010 }),
  integers({ minValue: -100_000, maxValue: 100_000 }).map((epoch) => epoch + 0.25),
  sampledFrom<unknown>([
    -Infinity,
    Infinity,
    Number.NaN,
    "0",
    null,
    undefined,
    true,
    [0],
    { ms: 0 },
  ]),
);
const providers = oneOf(
  text({ maxSize: 32 }),
  sampledFrom<unknown>([null, undefined, false, 4, {}]),
);

function expectedNotice(resetsAt: unknown, provider: unknown) {
  return typeof resetsAt === "number" &&
    Number.isFinite(resetsAt) &&
    Math.abs(resetsAt) <= 8_640_000_000_000_000
    ? { resetsAt, provider: typeof provider === "string" ? provider : undefined }
    : undefined;
}

describe("usage limit properties", () => {
  test("valid epochs and string providers survive decoding without coercion", () => {
    assertHegel(propertySettings(120), (tc) => {
      const resetsAt = tc.draw(resets, "epoch");
      const provider = tc.draw(providers, "provider");
      expect(readUsageLimitNotice({ resetsAt, provider, detail: "ignored" })).toStrictEqual(
        expectedNotice(resetsAt, provider),
      );
    });
  });
});
