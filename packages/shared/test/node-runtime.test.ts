import { execFileSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import { nodeEvenWhenPiIsBunCompiled } from "../node-runtime";

describe("nodeEvenWhenPiIsBunCompiled", () => {
  test("returns a runtime that runs JavaScript with an empty environment on Node", () => {
    const { executable, env } = nodeEvenWhenPiIsBunCompiled();

    expect(env).toStrictEqual({});
    expect(execFileSync(executable, ["--print", "6 * 7"], { env, encoding: "utf8" }).trim()).toBe(
      "42",
    );
  });

  test("tells a Bun-compiled Pi to act as Bun instead of starting Pi", () => {
    const realVersions = process.versions;
    Object.defineProperty(process, "versions", {
      value: { ...realVersions, bun: "1.4.5" },
    });

    try {
      expect(nodeEvenWhenPiIsBunCompiled()).toStrictEqual({
        executable: process.execPath,
        env: { BUN_BE_BUN: "1" },
      });
    } finally {
      Object.defineProperty(process, "versions", { value: realVersions });
    }
  });
});
