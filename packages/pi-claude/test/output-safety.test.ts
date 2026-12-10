import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { assert, describe, expect, test } from "vitest";
import {
  sanitizeBashContent,
  sanitizeBashToolResult,
  sanitizeContextMessages,
} from "../output-safety";

function bashResult(
  toolCallId: string,
  content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>,
) {
  return {
    role: "toolResult" as const,
    toolName: "bash",
    toolCallId,
    isError: false,
    content: [...content],
    timestamp: 0,
  };
}

function sanitizedText(messages: ContextEvent["messages"], index: number) {
  const message = sanitizeContextMessages(messages)[index];

  if (message?.role !== "toolResult") {
    throw new Error("test setup: expected a tool result");
  }

  expect(message.content).toHaveLength(1);
  const [block] = message.content;

  if (block?.type !== "text") {
    throw new Error("test setup: expected a text notice");
  }

  return block.text;
}

describe("bash output safety", () => {
  test("quarantines binary output before it enters the transcript", () => {
    const binary = `Mach-O\u0000\u0001\u0002${"\u0000binary".repeat(5000)}`;
    const result = sanitizeBashContent([{ type: "text", text: binary }]);

    expect(result.detected).toBe("binary");
    const [notice] = result.content;
    expect(notice?.type).toBe("text");
    assert(notice?.type === "text", "missing quarantine notice");
    expect(notice.text).toContain("Binary-like bash output quarantined");
    expect(notice.text.length).toBeLessThan(1000);
    expect(notice.text).toContain("Use file, otool, or strings");
  });

  test("quarantines base64 split across content blocks in live and historical results", () => {
    const splitPayload = ["iVBORw0KGgo", "A".repeat(7000), "B".repeat(7000)].map((text) => ({
      type: "text" as const,
      text,
    }));

    const live = sanitizeBashContent(splitPayload);
    expect(live.detected).toBe("base64");
    const [liveNotice] = live.content;
    assert(liveNotice?.type === "text", "missing live quarantine notice");
    expect(liveNotice.text).toContain("Base64-like bash output quarantined");
    expect(liveNotice.text).not.toContain("AAAA");

    const historical = sanitizedText([bashResult("call-split", splitPayload)], 0);
    expect(historical).toContain("Base64-like bash output quarantined");
    expect(historical).not.toContain("AAAA");
  });

  test("leaves ANSI-formatted terminal output untouched", () => {
    const line =
      "\u001B[31mFAIL\u001B[0m \u001B]8;;file:///repo/test.ts\u001B\\test.ts\u001B]8;;\u001B\\ \u001B[2Kexpected true\n";

    const ansiOutput = line.repeat(80);
    expect(ansiOutput.length).toBeGreaterThan(4096);

    const result = sanitizeBashContent([{ type: "text", text: ansiOutput }]);
    expect(result.detected).toBeUndefined();
    expect(result.content).toStrictEqual([{ type: "text", text: ansiOutput }]);
  });

  test("still quarantines lone escape floods and real binary mixed with ANSI sequences", () => {
    const loneEscapes = "\u001B".repeat(5000);
    expect(sanitizeBashContent([{ type: "text", text: loneEscapes }]).detected).toBe("binary");

    const mixed = `\u001B[32mheader\u001B[0m\n${"\u0000binary".repeat(800)}`;
    expect(sanitizeBashContent([{ type: "text", text: mixed }]).detected).toBe("binary");
  });

  test("preserves trailing bash exit status when structured output is absent", () => {
    const failedBinary = `${"\u0000binary".repeat(800)}\n\nCommand exited with code 2`;
    const result = sanitizeBashContent([{ type: "text", text: failedBinary }]);

    expect(result.detected).toBe("binary");
    const [notice] = result.content;
    assert(notice?.type === "text", "missing quarantine notice");
    expect(notice.text).toContain("quarantined by pi-claude");
    expect(notice.text).toContain("Command exited with code 2");

    const timedOut = `${"\u0000binary".repeat(800)}\n\nCommand timed out after 60 seconds`;
    const timeoutResult = sanitizeBashContent([{ type: "text", text: timedOut }]);
    const [timeoutNotice] = timeoutResult.content;
    assert(timeoutNotice?.type === "text", "missing timeout quarantine notice");
    expect(timeoutNotice.text).toContain("Command timed out after 60 seconds");
  });

  test("preserves structured bash metadata and scans full structured output", () => {
    const binary = "\u0000binary".repeat(800);

    const quarantined = sanitizeBashToolResult([{ type: "text", text: binary }], {
      output: binary,
      truncated: true,
      full_output_path: "/tmp/pi-bash-123.log",
      exit_code: 3,
      wall_time_seconds: 1.4,
    });

    expect(quarantined.detected).toBe("binary");
    const [notice] = quarantined.content;
    assert(notice?.type === "text", "missing quarantine notice");
    expect(notice.text).toContain("exit code 3 (1.4s)");
    expect(quarantined.structuredContent).toStrictEqual({
      output: notice.text,
      truncated: true,
      full_output_path: "/tmp/pi-bash-123.log",
      exit_code: 3,
      wall_time_seconds: 1.4,
    });

    const structuredOnly = sanitizeBashToolResult([{ type: "text", text: "summary tail ok" }], {
      output: `${binary}\n[... omitted ...]\nsummary tail ok`,
      truncated: true,
      exit_code: 0,
      wall_time_seconds: 0.8,
    });

    expect(structuredOnly.detected).toBe("binary");
    const [structuredNotice] = structuredOnly.content;
    assert(structuredNotice?.type === "text", "missing structured quarantine notice");
    expect(structuredNotice.text).toContain("exit code 0 (0.8s)");
    expect(structuredOnly.structuredContent).toStrictEqual({
      output: structuredNotice.text,
      truncated: true,
      exit_code: 0,
      wall_time_seconds: 0.8,
    });
  });
});
