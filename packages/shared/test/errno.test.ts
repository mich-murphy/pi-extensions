import { describe, expect, test } from "vitest";
import { errnoCode } from "../errno.ts";

describe("errno", () => {
  test.each([
    [
      "a missing-file Error",
      Object.assign(new Error("missing file"), { code: "ENOENT" }),
      "ENOENT",
    ],
    [
      "an arbitrary string code",
      Object.assign(new Error("denied"), { code: "eCustom" }),
      "eCustom",
    ],
    ["an empty string code", Object.assign(new Error("empty"), { code: "" }), ""],
    ["a numeric code", Object.assign(new Error("numeric"), { code: 1 }), undefined],
    ["an Error without a code", new Error("no code"), undefined],
    ["an object that looks like errno", { code: "ENOENT" }, undefined],
    ["a string that looks like errno", "ENOENT", undefined],
    ["null", null, undefined],
  ])("only returns a string code on an Error: %s", (_name, thrown, expected) => {
    expect(errnoCode(thrown)).toBe(expected);
  });
});
