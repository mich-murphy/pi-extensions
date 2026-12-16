import { assert, describe, expect, test } from "vitest";
import { sanitizeBashToolResult } from "../output-safety";

describe("bash output safety", () => {
  test("quarantines binary output before it enters the transcript", () => {
    const binary = `Mach-O\u0000\u0001\u0002${"\u0000binary".repeat(5000)}`;
    const result = sanitizeBashToolResult([{ type: "text", text: binary }]);

    expect(result.detected).toBe("binary");
    const [notice] = result.content;
    expect(notice?.type).toBe("text");
    assert(notice?.type === "text", "missing quarantine notice");
    expect(notice.text).toContain("Binary-like bash output quarantined");
    expect(notice.text.length).toBeLessThan(1000);
    expect(notice.text).toContain(
      "If the current Pi tools provide shell access, use available utilities such as file, otool, or strings",
    );
  });
});
