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

const ACTION_SET: ReadonlySet<Action> = new Set(ACTIONS);

const narrowedFromSet = (value: unknown): Action | undefined =>
  isOneOf(ACTION_SET, value) ? value : undefined;

describe("isOneOf with Sets", () => {
  test.each<[string, unknown, boolean]>([
    ["a member", "status", true],
    ["another member", "extra-usage", true],
    ["a non-member", "unknown", false],
    ["undefined", undefined, false],
    ["null", null, false],
    ["a number", 1, false],
    ["an object", { toString: () => "status" }, false],
  ])("reports whether %s belongs to a literal Set", (_name, value, expected) => {
    expect(isOneOf(ACTION_SET, value)).toBe(expected);
  });

  test("matches NaN and signed zero the way Set.prototype.has does", () => {
    const numbers = new Set([Number.NaN, 0] as const);

    expect(isOneOf(numbers, Number.NaN)).toBe(true);
    expect(isOneOf(numbers, -0)).toBe(true);
    expect(isOneOf(new Set([1]), Number.NaN)).toBe(false);
    expect(isOneOf(new Set<string>(), "status")).toBe(false);
  });

  test("narrows an unknown value to the Set's element type", () => {
    expectTypeOf(narrowedFromSet).returns.toEqualTypeOf<Action | undefined>();
    expect(narrowedFromSet("usage")).toBe("usage");
    expect(narrowedFromSet("other")).toBeUndefined();
  });
});
