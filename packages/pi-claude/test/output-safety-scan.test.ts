import { describe, expect, test } from "vitest";
import { sanitizeBashToolResult } from "../output-safety";

function scan(text: string) {
  return sanitizeBashToolResult([{ type: "text", text }]).detected;
}

describe("suspicious output scan", () => {
  test("replacement characters are counted as binary", () => {
    expect(scan(`${"�".repeat(10)}${"plain\n".repeat(700)}`)).toBe("binary");
  });

  test("tabs, newlines and carriage returns are not control characters", () => {
    expect(scan("a\tb\r\n".repeat(2000))).toBeUndefined();
  });
});
