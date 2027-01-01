import { describe, expect, expectTypeOf, test } from "vitest";
import { isOneOf } from "../is-one-of.ts";

const ACTIONS = ["status", "usage", "extra-usage"] as const;

type Action = (typeof ACTIONS)[number];

const narrowed = (value: string): Action | undefined =>
  isOneOf(ACTIONS, value) ? value : undefined;

describe("isOneOf", () => {
  test.each([
    ["status", true],
    ["extra-usage", true],
    ["unknown", false],
    ["", false],
  ])("reports whether %j is one of the literal actions", (value, expected) => {
    expect(isOneOf(ACTIONS, value)).toBe(expected);
  });

  test("accepts undefined as a candidate without matching a string list", () => {
    const layers: ReadonlyArray<string | undefined> = ["lint"];

    expect(isOneOf(layers, undefined)).toBe(false);
    expect(isOneOf(["lint", undefined], undefined)).toBe(true);
  });

  test("matches NaN the way Array.prototype.includes does", () => {
    expect(isOneOf([Number.NaN], Number.NaN)).toBe(true);
    expect(isOneOf([1], Number.NaN)).toBe(false);
  });

  test("narrows a wider value to the element type", () => {
    expectTypeOf(narrowed).returns.toEqualTypeOf<Action | undefined>();
    expect(narrowed("usage")).toBe("usage");
    expect(narrowed("other")).toBeUndefined();
  });
});
