import { describe, expect, test } from "vitest";
import { ceilMinute } from "../usage-limit.ts";

describe("usage limit", () => {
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
