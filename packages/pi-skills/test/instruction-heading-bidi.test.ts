import { describe, expect, test } from "vitest";
import { instructionHeading } from "../instruction-heading";

const DIRECTION_CONTROLS = [
  "061C",
  "200E",
  "200F",
  "202A",
  "202B",
  "202C",
  "202D",
  "202E",
  "2066",
  "2067",
  "2068",
  "2069",
];

describe("instruction heading direction controls", () => {
  test.each(DIRECTION_CONTROLS)("replaces U+%s in an ATX heading with a space", (hex) => {
    const control = String.fromCodePoint(Number.parseInt(hex, 16));

    expect(instructionHeading(`# Notes ${control}gnp.exe\n`, "/repo/AGENTS.md")).toBe(
      "Notes  gnp.exe",
    );
  });

  test("skips a heading that holds only direction controls, even above a rule", () => {
    expect(instructionHeading("# \u202E\n---\n# Real\n", "/repo/AGENTS.md")).toBe("Real");
  });

  test("skips an underlined heading that holds only direction controls", () => {
    expect(instructionHeading("\u202E\n=====\n---\n# Real\n", "/repo/AGENTS.md")).toBe("Real");
  });

  test("replaces a direction override in a setext heading with a space", () => {
    expect(instructionHeading("Notes \u202Egnp.exe\n=====\n", "/repo/AGENTS.md")).toBe(
      "Notes  gnp.exe",
    );
  });
});
