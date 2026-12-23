import { describe, expect, test } from "vitest";
import { nodeEvenWhenPiIsBunCompiled } from "../node-runtime";

describe("node runtime", () => {
  test("uses the running Node rather than the one on PATH", () => {
    expect(nodeEvenWhenPiIsBunCompiled()).toBe(process.execPath);
  });
});
