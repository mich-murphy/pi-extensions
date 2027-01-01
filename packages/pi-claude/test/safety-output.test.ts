import type { ImageContent, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";
import { describe, expect, test } from "vitest";
import type { ContextMessage, SuspiciousOutputKind } from "../output-safety";
import { sanitizeBashToolResult, sanitizeContextMessages } from "../output-safety";
import { base64Notice, binaryNotice, textBlock } from "./safety-oracles";

function expectedScan(
  content: Array<TextContent | ImageContent>,
  detected: SuspiciousOutputKind,
  notice: string | undefined,
) {
  return notice === undefined
    ? { content, detected: undefined }
    : { content: [textBlock(notice)], detected };
}

const allowed = (text: string) => ({ content: [textBlock(text)], detected: undefined });

describe("Quarantining and replaying Bash output", () => {
  const png: ImageContent = { type: "image", mimeType: "image/png", data: "c3ludGhldGlj" };
  const marker = "private-payload";
  const binary = `${"\0".repeat(24)}${marker.padEnd(4400, ".")}`;
  const base64Marker = "QUJDREVGR0hJSktMTU5P";
  const encoded = base64Marker.repeat(420);
  const prose = "clean structured output!".padEnd(4400, "prose.\n");

  test.each([
    [4095, undefined],
    [4096, binaryNotice("4,096")],
    [4097, binaryNotice("4,097")],
  ])("applies the minimum binary scan size at %i raw UTF-16 units", (length, notice) => {
    const prefix = `${"\u0001�\u001f".repeat(4)}🙂\t\r`;
    const input = prefix.padEnd(length, "hello, world.\n");
    const content = [textBlock(input)];
    expect(sanitizeBashToolResult(content)).toStrictEqual(expectedScan(content, "binary", notice));
  });

  test.each([
    [4499, binaryNotice("4,499")],
    [4500, binaryNotice("4,500")],
    [4501, undefined],
  ])("uses raw, not ANSI-stripped, length for binary density at %i units", (length, notice) => {
    const prefix = `${"\u0001�\u001f".repeat(3)}\u001b[31m\t\r`;
    const input = prefix.padEnd(length, "hello, world.\n");
    const content = [textBlock(input)];
    expect(sanitizeBashToolResult(content)).toStrictEqual(expectedScan(content, "binary", notice));
  });

  test.each([
    ["replacement characters", `${"�".repeat(10)}${"plain\n".repeat(700)}`, "4,210"],
    ["executable signature", `Mach-O\0\u0001\u0002${"\0binary".repeat(5000)}`, "35,009"],
    ["controls that are also base64 whitespace", `${"A".repeat(9000)}${"\f".repeat(20)}`, "9,020"],
  ])("quarantines binary-like output with %s before considering base64", (_label, input, count) => {
    expect(sanitizeBashToolResult([textBlock(input)])).toStrictEqual({
      content: [textBlock(binaryNotice(count))],
      detected: "binary",
    });
  });

  test("preserves every clean block when whitespace and images are interleaved", () => {
    const blocks = [textBlock("a\tb\r\n".repeat(1000)), png, textBlock("a\tb\r\n".repeat(1000))];
    const result = sanitizeBashToolResult(blocks);
    expect(result).toStrictEqual({ content: blocks, detected: undefined });
    expect(result.content[1]).toBe(png);
  });

  test.each([
    [8191, undefined],
    [8192, base64Notice("8,192")],
    [8193, base64Notice("8,193")],
  ])("counts trailing padding in the compact base64 minimum at %i units", (length, notice) => {
    const input = `${"Az09+/".repeat(1400).slice(0, length - 2)}==`;
    const content = [textBlock(input)];
    expect(sanitizeBashToolResult(content)).toStrictEqual(expectedScan(content, "base64", notice));
  });

  test.each([
    [8191, undefined],
    [8192, base64Notice("8,192")],
    [8193, base64Notice("8,193")],
  ])(
    "rejects interior base64 padding and accepts the matching trailing form at %i units",
    (length, notice) => {
      const alphabet = "A".repeat(length - 1);
      const interior = `${alphabet.slice(0, 100)}=${alphabet.slice(100)}`;
      const trailing = [textBlock(`${alphabet}=`)];
      expect(sanitizeBashToolResult([textBlock(interior)])).toStrictEqual(allowed(interior));
      expect(sanitizeBashToolResult(trailing)).toStrictEqual(
        expectedScan(trailing, "base64", notice),
      );
    },
  );

  test.each([
    [441, 8378, undefined],
    [441, 8379, base64Notice("8,820")],
    [441, 8380, base64Notice("8,821")],
    [447, 8492, undefined],
    [447, 8493, base64Notice("8,940")],
    [447, 8494, base64Notice("8,941")],
  ])(
    "counts %i whitespace units, including the join across an image, against %i base64 units",
    (spaces, compact, notice) => {
      const left = base64Marker + "A".repeat(80);
      const right = "z".repeat(compact - 100) + " ".repeat(spaces - 1);
      const blocks = [textBlock(left), png, textBlock(right)];
      expect(sanitizeBashToolResult(blocks)).toStrictEqual(expectedScan(blocks, "base64", notice));
    },
  );

  test.each([
    ["non-alphabet character", `${encoded.slice(0, 100)}!${encoded.slice(101)}`],
    ["three padding characters", `${encoded}===`],
  ])("leaves base64-shaped prose with a %s unchanged", (_label, input) => {
    expect(sanitizeBashToolResult([textBlock(input)])).toStrictEqual(allowed(input));
  });

  test.each(["0", "+", "/"])("quarantines dense base64 starting with %s", (first) => {
    const input = `${first}${"Ab".repeat(4095)}Z`;
    expect(sanitizeBashToolResult([textBlock(input)])).toStrictEqual({
      content: [textBlock(base64Notice("8,192"))],
      detected: "base64",
    });
  });

  test.each([
    [440, base64Notice("8,800")],
    [441, undefined],
  ])("counts %i nonbreaking spaces against the base64 density threshold", (spaces, notice) => {
    const content = [
      textBlock(`${"Ab".repeat(2000)}${"\u00a0".repeat(spaces)}${"Z".repeat(4360)}`),
    ];
    expect(sanitizeBashToolResult(content)).toStrictEqual(expectedScan(content, "base64", notice));
  });

  const structured = { output: prose, truncated: false, exit_code: 0, wall_time_seconds: 0 };
  const invalid = { output: 42, exit_code: "bad" };

  test.each([
    ["valid", structured],
    ["absent", undefined],
    ["malformed", invalid],
  ])("does not override clean display output with %s structured content", (_label, data) => {
    expect(sanitizeBashToolResult([textBlock(prose)], data)).toStrictEqual(allowed(prose));
  });

  test.each([
    {
      name: "display wins over clean structured text",
      display: binary,
      data: structured,
      note: binaryNotice("4,424", "; exit code 0 (0s)"),
      kind: "binary",
    },
    {
      name: "quarantines structured binary output",
      display: prose,
      data: {
        output: binary,
        truncated: true,
        exit_code: 1,
        wall_time_seconds: 0.2,
        full_output_path: "/tmp/pi-bash-prop.log",
      },
      note: binaryNotice("4,424", "; exit code 1 (0.2s)"),
      kind: "binary",
    },
    {
      name: "quarantines structured base64 output",
      display: prose,
      data: {
        output: encoded,
        truncated: false,
        exit_code: 2,
        wall_time_seconds: 1.5,
        full_output_error: "disk full",
      },
      note: base64Notice("8,400", "; exit code 2 (1.5s)"),
      kind: "base64",
    },
    {
      name: "uses display count and structured exit",
      display: `${binary}\n\nCommand exited with code 99`,
      data: {
        output: encoded,
        truncated: true,
        exit_code: 127,
        wall_time_seconds: 45.8,
        full_output_path: "/tmp/pi-bash-prop.log",
        full_output_error: "disk full",
      },
      note: binaryNotice("4,453", "; exit code 127 (45.8s)"),
      kind: "binary",
    },
  ])("$name", ({ display, data, note, kind }) => {
    const expectedContent = [textBlock(note)];
    const expectedStructured = { ...data, output: note };
    const result = sanitizeBashToolResult([textBlock(display)], data);
    expect(result).toStrictEqual({
      content: expectedContent,
      detected: kind,
      structuredContent: expectedStructured,
    });
    expect(JSON.stringify(result)).not.toMatch(/private-payload|QUJDREVGR0hJSktMTU5P/u);
    expect(note.length).toBeLessThan(500);
    expect(sanitizeBashToolResult(expectedContent, expectedStructured)).toStrictEqual({
      content: expectedContent,
      detected: undefined,
    });
  });

  test.each([
    [
      "exit status",
      `${binary}\n\nCommand exited with code 3`,
      undefined,
      "4,452",
      "\n\nCommand exited with code 3",
    ],
    [
      "timeout",
      `${binary}\n\nCommand timed out after 60 seconds`,
      undefined,
      "4,460",
      "\n\nCommand timed out after 60 seconds",
    ],
    ["abort", `${binary}\n\nCommand aborted`, invalid, "4,441", "\n\nCommand aborted"],
    [
      "termination",
      `${binary}\n\nCommand terminated without an exit code`,
      undefined,
      "4,465",
      "\n\nCommand terminated without an exit code",
    ],
    [
      "status-like text at the start of the body",
      `Command exited with code 99\n${binary}`,
      undefined,
      "4,452",
      "",
    ],
    [
      "a final status without a blank line",
      `${binary}\nCommand exited with code 99`,
      undefined,
      "4,452",
      "",
    ],
    [
      "timeout after the shell exited",
      `${binary}\n\nCommand timed out after 5 seconds. The shell exited with code 0 after 0.1 seconds, but background processes it started kept writing output until the timeout.`,
      undefined,
      "4,583",
      "\n\nCommand timed out after 5 seconds. The shell exited with code 0 after 0.1 seconds, but background processes it started kept writing output until the timeout.",
    ],
    [
      "output on a line that starts like a timeout",
      `${binary}\n\nCommand timed out after ${marker}`,
      undefined,
      "4,465",
      "",
    ],
    [
      "a number too long to be an exit code",
      `${binary}\n\nCommand exited with code ${"7".repeat(40)}`,
      undefined,
      "4,491",
      "",
    ],
    ["malformed structured output", binary, invalid, "4,424", ""],
  ] as const)(
    "preserves only a true final display status when the result contains %s",
    (_label, display, data, count, suffix) => {
      const result = sanitizeBashToolResult([textBlock(display)], data);
      expect(result).toStrictEqual({
        content: [textBlock(binaryNotice(count) + suffix)],
        detected: "binary",
      });
      expect(JSON.stringify(result)).not.toContain(marker);
    },
  );

  test("recognizes base64 output before a timeout message that contains punctuation", () => {
    const status =
      "Command timed out after 5 seconds. The shell exited with code 0 after 0.1 seconds, but background processes it started kept writing output until the timeout.";
    expect(sanitizeBashToolResult([textBlock(`${encoded}\n\n${status}`)])).toStrictEqual({
      content: [textBlock(`${base64Notice("8,559")}\n\n${status}`)],
      detected: "base64",
    });
    const readable = [textBlock(`${prose}\n\n${status}`)];
    expect(sanitizeBashToolResult(readable)).toStrictEqual({
      content: readable,
      detected: undefined,
    });
  });

  test.each([
    [
      "part of one line",
      "\n\n[Showing last 50.0KB of line 1 (line is 87.9KB). Full output: /tmp/pi-bash-x.log]",
      "\n\nCommand timed out after 1 seconds",
      "8,518",
    ],
    [
      "the last lines",
      "\n\n[Showing lines 41-2040 of 2040. Full output: /tmp/pi-bash-x.log]",
      "\n\nCommand timed out after 1 seconds",
      "8,501",
    ],
    [
      "the size limit when the full output was not saved",
      "\n\n[Showing lines 9-20 of 20 (50.0KB limit). Could not save the full output: disk full]",
      "\n\nCommand timed out after 1 seconds",
      "8,521",
    ],
    [
      "one line without a status",
      "\n\n[Showing last 50.0KB of line 1 (line is 87.9KB). Full output: /tmp/pi-bash-x.log]",
      "",
      "8,483",
    ],
  ])("recognizes base64 output that Pi truncated to %s", (_label, truncation, status, count) => {
    expect(sanitizeBashToolResult([textBlock(encoded + truncation + status)])).toStrictEqual({
      content: [textBlock(base64Notice(count) + status)],
      detected: "base64",
    });
    const readable = [textBlock(prose + truncation + status)];
    expect(sanitizeBashToolResult(readable)).toStrictEqual({
      content: readable,
      detected: undefined,
    });
  });

  const toolResult = {
    role: "toolResult",
    timestamp: 21,
    isError: true,
    toolCallId: "replay",
    toolName: "bash",
  } as const;

  test("replay rewrites only suspicious Bash result arrays, keeping identity and order for everything else", () => {
    const output = `${"\0".repeat(20)}${marker.padEnd(5000, ".")}`;
    const user = { role: "user", content: "hi", timestamp: 18 } as const;
    const read = { ...toolResult, toolName: "read", content: [textBlock(output)] };
    const legacy = { ...toolResult, content: output };
    const clean = { ...toolResult, content: [textBlock(prose), png] };
    const flagged: ToolResultMessage = { ...toolResult, content: [textBlock(output)] };
    const history: ReadonlyArray<ContextMessage> = [user, read, flagged, legacy, clean];
    const replay = sanitizeContextMessages(history);
    expect(replay).toStrictEqual([
      user,
      read,
      { ...toolResult, content: [textBlock(binaryNotice("5,020"))] },
      legacy,
      clean,
    ]);
    expect(replay[0]).toBe(user);
    expect(replay[1]).toBe(read);
    expect(replay[2]).not.toBe(flagged);
    expect(replay[3]).toBe(legacy);
    expect(replay[4]).toBe(clean);
    expect(flagged.content).toStrictEqual([textBlock(output)]);
    expect(JSON.stringify(replay[2])).not.toContain(marker);
    expect(sanitizeContextMessages([])).toStrictEqual([]);
  });
});

const esc = "\u001b";

describe("Bash output with ANSI sequences", () => {
  test.each([
    ["CSI with no parameters", `${esc}[m`],
    ["CSI with parameters and intermediates", `${esc}[?25;1 $q`],
    ["OSC terminated by BEL", `${esc}]0;build-log\u0007`],
    ["OSC terminated by ST", `${esc}]8;;https://example.com/a?b=1${esc}\\`],
    ["OSC with an empty body", `${esc}]${esc}\\`],
    ["charset designation", `${esc}(B${esc})0${esc}*9${esc}+z${esc}-Z${esc}.2${esc}/x`],
    [
      "single-byte sequences",
      "=>cDEHM78"
        .split("")
        .map((code) => `${esc}${code}`)
        .join(""),
    ],
  ])(
    "excludes well-formed %s from analysis without stripping it from display",
    (_label, escape) => {
      const input = Array.from({ length: 50 }, (_, index) => `${escape}line-${index}${esc}[0m\n`)
        .join("")
        .padEnd(4200, "plain.\n");
      expect(sanitizeBashToolResult([textBlock(input)])).toStrictEqual({
        content: [textBlock(input)],
        detected: undefined,
      });
    },
  );

  test.each([
    ["bare ESC", esc, "4,212"],
    ["truncated CSI", `${esc}[31`, "4,248"],
    ["truncated true-color CSI", `${esc}[38;2;1;2`, "4,320"],
    ["unterminated OSC", `${esc}]0;unclosed`, "4,344"],
    ["OSC with invalid terminator", `${esc}]8;;bad${esc}X`, "4,320"],
    ["invalid charset designation", `${esc}(!`, "4,236"],
    ["unknown escape", `${esc}Z`, "4,224"],
  ])("counts %s as binary data rather than hiding it", (_label, escape, count) => {
    const input = `${"ansi-payload-marker".padEnd(4200, "plain.\n")}${escape.repeat(12)}`;
    const result = sanitizeBashToolResult([textBlock(input)]);
    expect(result).toStrictEqual({ content: [textBlock(binaryNotice(count))], detected: "binary" });
    expect(JSON.stringify(result)).not.toContain("ansi-payload-marker");
  });

  test.each([
    ["CSI", `${esc}[31m`, `${esc}[0m`, "8,413"],
    ["ST OSC", `${esc}]8;;https://example.com/a?b=1${esc}\\`, `${esc}]8;;${esc}\\`, "8,443"],
  ])(
    "still quarantines base64 wrapped in %s and interrupted by a reset",
    (_label, open, close, count) => {
      const payload = "ABCDabcd0123+/".repeat(600);
      const result = sanitizeBashToolResult([
        textBlock(`${open}${payload.slice(0, 4200)}${esc}[0m${payload.slice(4200)}${close}`),
      ]);
      expect(result).toStrictEqual({
        content: [textBlock(base64Notice(count))],
        detected: "base64",
      });
      expect(JSON.stringify(result)).not.toContain("ABCDabcd0123+/");
    },
  );
});

describe("Bash output boundaries", () => {
  const encoded = "QkFC".repeat(2048);

  test.each(["127", "null"])("keeps the background-writer timeout with shell status %s", (code) => {
    const status = `Command timed out after 60.5 seconds. The shell exited with code ${code} after 0.25 seconds, but background processes it started kept writing output until the timeout.`;
    const output = `${encoded}\n\n${status}`;
    const count = output.length.toLocaleString("en-US");
    expect(sanitizeBashToolResult([textBlock(output)])).toStrictEqual({
      content: [textBlock(`${base64Notice(count)}\n\n${status}`)],
      detected: "base64",
    });
  });

  test("keeps a multi-digit exit status from the display", () => {
    const status = "Command exited with code 127";
    const output = `${encoded}\n\n${status}`;
    const count = output.length.toLocaleString("en-US");
    expect(sanitizeBashToolResult([textBlock(output)])).toStrictEqual({
      content: [textBlock(`${base64Notice(count)}\n\n${status}`)],
      detected: "base64",
    });
  });

  test("keeps output after a truncation-like line that is not the footer", () => {
    const output = `${encoded}\n\n[Showing last 50.0KB of line 1]\n${"BUILDLOG".repeat(16)}`;
    expect(sanitizeBashToolResult([textBlock(output)])).toStrictEqual(allowed(output));
  });

  test("does not count ignored text or whitespace toward the compact minimum", () => {
    const short = encoded.slice(0, -1);
    const spaced = `${short} `;
    const truncated = `${short}\n\n[Showing last 50.0KB of line 1]`;
    expect(sanitizeBashToolResult([textBlock(spaced)])).toStrictEqual(allowed(spaced));
    expect(sanitizeBashToolResult([textBlock(truncated)])).toStrictEqual(allowed(truncated));
  });

  test("uses structured payload size and status when the display is clean", () => {
    const output = [textBlock("No display payload")];
    const data = { output: encoded, truncated: true, exit_code: -1, wall_time_seconds: 0.75 };
    const notice = base64Notice("8,192", "; exit code -1 (0.75s)");
    expect(sanitizeBashToolResult(output, data)).toStrictEqual({
      content: [textBlock(notice)],
      detected: "base64",
      structuredContent: { ...data, output: notice },
    });
  });

  test.each(["0", "9", "A", "Z", "a", "z"])("recognizes charset target %s", (target) => {
    const output = `${esc}(${target}${encoded}${esc}[~`;
    expect(sanitizeBashToolResult([textBlock(output)])).toStrictEqual({
      content: [textBlock(base64Notice("8,198"))],
      detected: "base64",
    });
  });

  test.each(["/", ":", "@", "[", "`", "{"])("rejects charset target %s", (target) => {
    const output = `${esc}(${target}${encoded}`;
    expect(sanitizeBashToolResult([textBlock(output)])).toStrictEqual(allowed(output));
  });

  test("keeps a non-designated ASCII escape as evidence of binary output", () => {
    const output = `${esc}${"A".repeat(4489)}${"\0".repeat(8)}${esc}X`;
    expect(sanitizeBashToolResult([textBlock(output)])).toStrictEqual({
      content: [textBlock(binaryNotice("4,500"))],
      detected: "binary",
    });
  });

  test("does not rewind an unterminated OSC to an earlier backslash", () => {
    const output = `\\${"readable.".repeat(470)}${`${esc}]unclosed`.repeat(12)}`;
    const count = output.length.toLocaleString("en-US");
    expect(sanitizeBashToolResult([textBlock(output)])).toStrictEqual({
      content: [textBlock(binaryNotice(count))],
      detected: "binary",
    });
  });

  test("keeps the first quarantine decision when a truncation footer changes the output kind", () => {
    const output = `${encoded}\n\n[Showing last 50.0KB; path: ${"\u0001".repeat(20)}]`;
    const count = output.length.toLocaleString("en-US");
    expect(sanitizeBashToolResult([textBlock(output)])).toStrictEqual({
      content: [textBlock(binaryNotice(count))],
      detected: "binary",
    });
  });
});
