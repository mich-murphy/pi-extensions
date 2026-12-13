import assert from "node:assert/strict";
import type { JsonValue } from "@earendil-works/pi-ai";
import { Hegel } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import {
  arrays,
  booleans,
  integers,
  oneOf,
  sampledFrom,
  text as textGen,
} from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import {
  inspectBashCommand,
  sanitizeBashToolResult,
  sanitizeContextMessages,
} from "../output-safety";
import type { ContextMessage as Message, SuspiciousOutputKind } from "../output-safety";

const settings = propertySettings(200);
const PROSE = "hello, world.\n";
const B64_CHARS = "ABCxyz019+/".split("");
const IMAGE = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
const NOTICE_LIMIT = 500;

type Block = { type: "text"; text: string } | typeof IMAGE;

type Case = { readonly text: string; readonly expected: SuspiciousOutputKind | undefined };

function prose(length: number): string {
  return PROSE.repeat(Math.ceil(length / PROSE.length)).slice(0, length);
}

function drawNear(tc: TestCase, near: number, low: number, high: number): number {
  return tc.draw(
    oneOf(
      integers({ minValue: near - 6, maxValue: near + 6 }),
      integers({ minValue: low, maxValue: high }),
    ),
  );
}

function drawBinaryCase(tc: TestCase): Case {
  const length = drawNear(tc, 4096, 3900, 10_000);
  const controls = tc.draw(integers({ minValue: 0, maxValue: 24 }));
  const text = "\0".repeat(controls) + prose(length - controls);
  const flagged = length >= 4096 && controls >= 8 && controls * 500 >= length;

  return { text, expected: flagged ? "binary" : undefined };
}

function drawBase64Case(tc: TestCase): Case {
  const run = drawNear(tc, 8192, 1000, 12_000);
  const pad = tc.draw(integers({ minValue: 0, maxValue: 2 }));
  const spaces = tc.draw(integers({ minValue: 0, maxValue: 900 }));
  const space = tc.draw(sampledFrom([" ", "\n", "\t"]));
  const noise = tc.draw(booleans());
  const chunk = tc.draw(arrays(sampledFrom(B64_CHARS), { minSize: 1, maxSize: 9 })).join("");
  let body = chunk.repeat(Math.ceil(run / chunk.length)).slice(0, run - pad);

  if (noise) {
    body = `${body.slice(0, 100)}!${body.slice(100)}`;
  }

  const text = body + "=".repeat(pad) + space.repeat(spaces);
  const flagged = !noise && run >= 8192 && run >= 19 * spaces;

  return { text, expected: flagged ? "base64" : undefined };
}

function drawCase(tc: TestCase): Case {
  return tc.draw(booleans()) ? drawBinaryCase(tc) : drawBase64Case(tc);
}

function toBlocks(tc: TestCase, text: string, split: boolean): Array<Block> {
  if (!split) {
    return [{ type: "text", text }];
  }

  const lines = text.split("\n");
  const size = tc.draw(integers({ minValue: 1, maxValue: 60 }));
  const blocks: Array<Block> = [];

  for (let index = 0; index < lines.length; index += size) {
    blocks.push({ type: "text", text: lines.slice(index, index + size).join("\n") }, IMAGE);
  }

  return blocks;
}

function noticeOf(content: ReadonlyArray<Block>): string {
  assert.equal(content.length, 1);
  const [block] = content;
  assert.equal(block?.type, "text");

  return block?.type === "text" ? block.text : "";
}

function assertVerdict(blocks: ReadonlyArray<Block>, found: Case): void {
  const result = sanitizeBashToolResult(blocks);
  assert.equal(result.detected, found.expected);

  if (found.expected === undefined) {
    assert.deepEqual(result.content, blocks);

    return;
  }

  const notice = noticeOf(result.content);
  assert.ok(notice.length < NOTICE_LIMIT);
  assert.ok(notice.includes(found.expected === "binary" ? "Binary-like" : "Base64-like"));
  assert.ok(notice.includes(`${found.text.length.toLocaleString("en-US")} characters`));
  assert.equal(sanitizeBashToolResult(result.content).detected, undefined);
}

function assertSanitizes(tc: TestCase): void {
  const found = drawCase(tc);
  const whole = toBlocks(tc, found.text, false);
  const split = toBlocks(tc, found.text, true);
  assertVerdict(whole, found);
  assertVerdict(split, found);
  assert.deepEqual(
    sanitizeBashToolResult(whole).content,
    found.expected === undefined ? whole : sanitizeBashToolResult(split).content,
  );
}

const BAD = `${"\0".repeat(20)}${prose(5000)}`;
const stamp = { toolCallId: "t", isError: false, timestamp: 0 };
const BAD_BLOCKS: Array<Block> = [{ type: "text", text: BAD }];
const SAFE_BLOCKS: Array<Block> = [{ type: "text", text: prose(5000) }, IMAGE];

const MESSAGE_KINDS: ReadonlyArray<{ readonly make: () => Message; readonly flagged: boolean }> = [
  { make: () => ({ role: "user", content: "hi", timestamp: 0 }), flagged: false },
  {
    make: () => ({ role: "toolResult", toolName: "read", content: BAD_BLOCKS, ...stamp }),
    flagged: false,
  },
  {
    make: () => ({ role: "toolResult", toolName: "bash", content: BAD, ...stamp }),
    flagged: false,
  },
  {
    make: () => ({ role: "toolResult", toolName: "bash", content: SAFE_BLOCKS, ...stamp }),
    flagged: false,
  },
  {
    make: () => ({ role: "toolResult", toolName: "bash", content: BAD_BLOCKS, ...stamp }),
    flagged: true,
  },
];

function makeMessage(kind: number): Message {
  const fixture = MESSAGE_KINDS[kind];
  assert.ok(fixture);

  return fixture.make();
}

function assertFlaggedReplaced(before: Message | undefined, after: Message | undefined): void {
  assert.notEqual(after, before);
  assert.deepEqual({ ...after, content: 0 }, { ...before, content: 0 });
  const content = after?.role === "toolResult" && Array.isArray(after.content) ? after.content : [];
  assert.ok(noticeOf(content).includes("Binary-like"));
}

function assertContext(tc: TestCase): void {
  const kinds = tc.draw(arrays(integers({ minValue: 0, maxValue: 4 }), { maxSize: 8 }));
  const input = kinds.map((kind) => makeMessage(kind));
  const output = sanitizeContextMessages(input);
  assert.equal(output.length, input.length);

  for (const [index, kind] of kinds.entries()) {
    if (MESSAGE_KINDS[kind]?.flagged === true) {
      assertFlaggedReplaced(input[index], output[index]);
    } else {
      assert.equal(output[index], input[index]);
    }
  }
}

const SEPARATORS = [";", "&&", "|", "\n", " ; ", "\n\n", "||"];

const SUBSTITUTIONS = [
  "$(which x)",
  "$(command\t-v z)",
  "`command  -v q`",
  "$(  which\ty)",
  "$( command -v  node)",
  "`which a b`",
  "` command -v y`",
];

const GAPS = ["", " ", " -n ", " 2>/dev/null "];

function assertCatDetection(tc: TestCase): void {
  const gap = tc.draw(sampledFrom(GAPS));
  const sub = tc.draw(sampledFrom(SUBSTITUTIONS));
  const sep = tc.draw(sampledFrom(SEPARATORS));
  const head = tc.draw(sampledFrom(["", "echo hi; "]));
  const separated = `${head}cat${gap}${sep}${gap}${sub}`;
  assert.equal(inspectBashCommand(separated), undefined);
  const quote = tc.draw(sampledFrom(["", '"']));
  const direct = `${head}cat ${gap}${quote}${sub}${quote}`;
  assert.equal(inspectBashCommand(direct)?.includes('file "$(which COMMAND)"'), true);
}

function assertShellData(tc: TestCase): void {
  const sub = tc.draw(sampledFrom(SUBSTITUTIONS));
  const padding = tc.draw(textGen({ maxSize: 100 }));
  const data = `${padding} cat ${sub}`;
  const quoted = `'${data.replaceAll("'", `'"'"'`)}'`;
  assert.equal(inspectBashCommand(`printf '%s' ${quoted}`), undefined);

  const body = data
    .split("\n")
    .map((line) => `prose ${line}`)
    .join("\n");

  assert.equal(inspectBashCommand(`cat <<'END'\n${body}\nEND`), undefined);
  assert.notEqual(inspectBashCommand(`cat <<END\n$(cat ${sub})\nEND`), undefined);
}

function assertReviewSyntax(tc: TestCase): void {
  const value = tc.draw(integers({ minValue: 0, maxValue: 1000 }));

  const delimiter = tc
    .draw(arrays(sampledFrom("ABCDEF".split("")), { minSize: 1, maxSize: 12 }))
    .join("");

  const substitution = tc.draw(sampledFrom(SUBSTITUTIONS));
  assert.equal(inspectBashCommand(`cat "$((which + (${value})))"`), undefined);
  assert.notEqual(inspectBashCommand(`echo "$((1 + $(cat ${substitution})))"`), undefined);
  assert.notEqual(inspectBashCommand(`{ cat ${substitution}; }`), undefined);
  assert.equal(inspectBashCommand(`'{' cat ${substitution}`), undefined);
  const data = `cat <<$'${delimiter}'\ncat ${substitution}\n${delimiter}`;
  assert.equal(inspectBashCommand(data), undefined);
  assert.notEqual(inspectBashCommand(`${data}\ncat ${substitution}`), undefined);
}

function assertNeverThrows(tc: TestCase): void {
  const text = tc.draw(textGen({ maxSize: 200 }));
  const mixed = tc.draw(arrays(sampledFrom(["cat ", "$(", "`", "which", ")", ";", "\n"])));

  for (const command of [text, mixed.join("")]) {
    const verdict = inspectBashCommand(command);
    assert.ok(verdict === undefined || typeof verdict === "string");
  }
}

describe("output safety properties", () => {
  test("sanitizeBashToolResult quarantines exactly the documented thresholds", () => {
    new Hegel((tc) => {
      assertSanitizes(tc);
    })
      .settings(settings)
      .runSync();
  });

  test("sanitizeContextMessages replaces only flagged bash results", () => {
    new Hegel((tc) => {
      assertContext(tc);
    })
      .settings(settings)
      .runSync();
  });

  test("inspectBashCommand blocks adjacent cat substitutions and allows separators", () => {
    new Hegel((tc) => {
      assertCatDetection(tc);
    })
      .settings(settings)
      .runSync();
  });

  test("shell quoting preserves data while unquoted heredoc substitutions execute", () => {
    new Hegel((tc) => {
      assertShellData(tc);
    })
      .settings(settings)
      .runSync();
  });

  test("brace, arithmetic and dollar-quoted heredoc syntax keep execution distinct from data", () => {
    new Hegel((tc) => {
      assertReviewSyntax(tc);
    })
      .settings(settings)
      .runSync();
  });

  test("inspectBashCommand never throws", () => {
    new Hegel((tc) => {
      assertNeverThrows(tc);
    })
      .settings(settings)
      .runSync();
  });
});

function drawDiscovery(tc: TestCase) {
  const name = `__pi_fixture_${tc.draw(integers({ minValue: 0, maxValue: 9999 }), "lookup token")}`;
  return tc.draw(
    sampledFrom([`$(which ${name})`, `$(command -p -v ${name})`, `\`command -v ${name}\``]),
    "discovery syntax",
  );
}

function assertRedirectRoles(tc: TestCase) {
  const discovery = drawDiscovery(tc);
  const quote = tc.draw(sampledFrom(["", '"']), "operand quote");
  const stdin = tc.draw(sampledFrom(["", "0", "00"]), "input descriptor");
  const output = tc.draw(sampledFrom(["", "1", "2", "17"]), "output descriptor");
  const args = tc.draw(sampledFrom(["", " -n", " --"]), "cat flags");
  const separator = tc.draw(sampledFrom(["; ", " && ", "\n"]), "command boundary");
  const operand = `${quote}${discovery}${quote}`;
  const cat = `cat${args}`;
  const input = `${stdin}< ${operand}`;
  const second = `${stdin}< "\${TMPDIR:?}/pi-fixture-input"`;
  for (const command of [
    `${cat} ${input}`,
    `${input} ${cat} ${second}`,
    `${cat} ${input} ${second}`,
  ]) {
    assert.notEqual(inspectBashCommand(command), undefined, command);
  }
  for (const command of [
    `${cat} ${output}> ${operand}`,
    `${cat} ${second}${separator}printf '%s' ${operand}`,
  ]) {
    assert.equal(inspectBashCommand(command), undefined, command);
  }
}

function assertQueuedDocuments(tc: TestCase) {
  const discovery = drawDiscovery(tc);
  const suffix = tc.draw(integers({ minValue: 0, maxValue: 9999 }), "delimiter suffix");
  const quoted = tc.draw(sampledFrom(["single", "ANSI-C"]), "literal delimiter quoting");
  const tabbed = tc.draw(booleans(), "tab-stripping docs");
  const continued = tc.draw(booleans(), "continued body line");
  const open = tabbed ? "<<-" : "<<";
  const indent = tabbed ? "\t" : "";
  const first = `FIRST${suffix}`;
  const second = `SECOND${suffix}`;
  const cat = continued ? "ca\\\nt" : "cat";
  const quote = quoted === "ANSI-C" ? "$'" : "'";
  const render = (delimiter: string, body: string) =>
    `cat ${open}${quote}${first}' ${open}${delimiter}\n${indent}cat ${discovery}\n${indent}${first}\n${indent}${body}\n${indent}${second}\n`;
  const literal = `cat ${discovery}`;
  const expansion = `'$( ${cat} "${discovery}" )'`;
  assert.equal(inspectBashCommand(render(`${quote}${second}'`, literal)), undefined);
  assert.equal(inspectBashCommand(render(`${quote}${second}'`, expansion)), undefined);
  assert.notEqual(inspectBashCommand(render(second, expansion)), undefined);
  assert.notEqual(inspectBashCommand(render(`$"${second}"`, literal)), undefined);
}

function assertDepthAcrossHeredoc(tc: TestCase) {
  const groups = tc.draw(integers({ minValue: 1, maxValue: 6 }), "enclosing shell scopes");
  const arithmetic = tc.draw(booleans(), "arithmetic as innermost expansion");
  const source = (depth: number) => {
    const nested = "$(printf '%s' ".repeat(depth - Number(arithmetic));
    const text = arithmetic ? "$((1 + 2))" : "fixture";
    return `${"( ".repeat(groups)}cat <<DOC\n${nested}${text}${")".repeat(depth - Number(arithmetic))}\nDOC\n${" )".repeat(groups)}`;
  };
  assert.equal(inspectBashCommand(source(100 - groups)), undefined);
  assert.notEqual(inspectBashCommand(source(101 - groups)), undefined);
}

const encodingRows = [
  "base64 minimum",
  "base64 density",
  "base64 interior padding",
  "binary minimum",
  "binary density",
] as const;
const offsets = [-1, 0, 1] as const;
type EncodingRow = (typeof encodingRows)[number];
type BoundaryOffset = (typeof offsets)[number];

function drawQuarantine(tc: TestCase, row: EncodingRow, offset: BoundaryOffset) {
  const seed = tc.draw(integers({ minValue: 0, maxValue: 9999 }), "payload marker suffix");
  const marker = `xQYYZPQP${seed}ZxQYYZPQP`;
  const split = tc.draw(integers({ minValue: marker.length, maxValue: 2000 }), "repartition point");
  const padding = tc.draw(integers({ minValue: 0, maxValue: 2 }), "trailing padding");
  const control = tc.draw(sampledFrom(["\uFFFD", "\u0001", "\u001F"]), "binary-like unit");
  const size = tc.draw(integers({ minValue: 9, maxValue: 15 }), "boundary scale");
  const compactLength = row === "base64 minimum" ? 8192 + offset : 19 * (432 + size) + offset;
  const body = marker
    .repeat(Math.ceil(compactLength / marker.length))
    .slice(0, compactLength - padding);
  const paddingAtEnd = `${body}${"=".repeat(padding)}`;
  const interiorPadding = `${body.slice(0, 27)}=${paddingAtEnd.slice(28)}`;
  const spaces = "\t".repeat(row === "base64 minimum" ? 0 : 431 + size);
  const binaryLength = (row === "binary minimum" ? 4096 : 500 * size) + offset;
  const binary = `${marker}${control.repeat(size)}\r\t${prose(binaryLength - 1 - marker.length - size - 2)}`;
  const paired =
    row === "base64 interior padding"
      ? `${paddingAtEnd.slice(0, split)}\n${spaces}${paddingAtEnd.slice(split)}`
      : undefined;
  const output = row === "base64 interior padding" ? interiorPadding : paddingAtEnd;
  const left = row.startsWith("binary") ? binary.slice(0, split) : output.slice(0, split);
  const right = row.startsWith("binary") ? binary.slice(split) : `${spaces}${output.slice(split)}`;
  return { marker, left, right, paired };
}

function thresholdVerdict(
  row: EncodingRow,
  offset: BoundaryOffset,
): SuspiciousOutputKind | undefined {
  const boundary = {
    "base64 minimum": offset >= 0 ? "base64" : undefined,
    "base64 density": offset >= 0 ? "base64" : undefined,
    "base64 interior padding": undefined,
    "binary minimum": offset >= 0 ? "binary" : undefined,
    "binary density": offset <= 0 ? "binary" : undefined,
  } as const;
  return boundary[row];
}

function checkRepartition(tc: TestCase, hit: (label: `${EncodingRow}: ${BoundaryOffset}`) => void) {
  const row = tc.draw(sampledFrom(encodingRows), "boundary");
  const offset = tc.draw(sampledFrom(offsets), "distance from boundary");
  const { left, right, marker, paired } = drawQuarantine(tc, row, offset);
  const text = `${left}\n${right}`;
  const split: Array<Block> = [{ type: "text", text: left }, IMAGE, { type: "text", text: right }];
  const expected = thresholdVerdict(row, offset);
  const whole: Array<Block> = [{ type: "text", text }];
  for (const blocks of [whole, split]) {
    assertVerdict(blocks, { text, expected });
    const result = sanitizeBashToolResult(blocks);
    if (expected !== undefined) {
      assert.ok(!noticeOf(result.content).includes(marker));
      assert.deepStrictEqual(sanitizeBashToolResult(result.content), {
        content: result.content,
        detected: undefined,
      });
      assert.deepStrictEqual(result, sanitizeBashToolResult(whole));
    }
  }
  if (paired !== undefined) {
    assert.equal(
      sanitizeBashToolResult([{ type: "text", text: paired }]).detected,
      offset >= 0 ? "base64" : undefined,
    );
  }
  hit(`${row}: ${offset}`);
}

const CSI_PARAMS = "0123456789:;<=>?".split("");
const CSI_INTERMEDIATES = " !\"#$%&'()*+,-./".split("");
const CSI_FINALS = "@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~".split("");
const CHARSET_PREFIXES = ["(", ")", "*", "+", "-", ".", "/"] as const;
const CHARSET_TARGETS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz".split("");
const SINGLE_ESCAPES = ["=", ">", "c", "D", "E", "H", "M", "7", "8"] as const;

const MALFORMED_ESCAPES = [
  "\u001B",
  "\u001B[31",
  "\u001B[38;2;1;2",
  "\u001B]0;unclosed",
  "\u001B]8;;bad\u001BX",
  "\u001B(!",
  "\u001BZ",
] as const;

const ANSI_REACH = [
  "valid-csi",
  "valid-osc-bel",
  "valid-osc-st",
  "valid-charset-single",
  "malformed-counted",
  "ansi-wrapped-base64",
] as const;

type AnsiReach = (typeof ANSI_REACH)[number];

function drawCsi(tc: TestCase): string {
  const params = tc.draw(arrays(sampledFrom(CSI_PARAMS), { minSize: 0, maxSize: 8 })).join("");

  const intermediates = tc
    .draw(arrays(sampledFrom(CSI_INTERMEDIATES), { minSize: 0, maxSize: 2 }))
    .join("");

  const finalChar = tc.draw(sampledFrom(CSI_FINALS));

  return `\u001B[${params}${intermediates}${finalChar}`;
}

function drawOsc(tc: TestCase, terminator: "\u0007" | "\u001B\\"): string {
  const payload = tc.draw(
    sampledFrom(["", "0;build-log", "8;;https://example.com/a?b=1", "7501;ok"]),
  );

  return `\u001B]${payload}${terminator}`;
}

function drawCharsetOrSingle(tc: TestCase): string {
  if (tc.draw(booleans())) {
    return `\u001B${tc.draw(sampledFrom(CHARSET_PREFIXES))}${tc.draw(sampledFrom(CHARSET_TARGETS))}`;
  }

  return `\u001B${tc.draw(sampledFrom(SINGLE_ESCAPES))}`;
}

function drawValidAnsiPayload(tc: TestCase, kind: AnsiReach): string {
  const count = tc.draw(integers({ minValue: 20, maxValue: 80 }));
  const parts: Array<string> = [];

  for (let index = 0; index < count; index += 1) {
    let seq = drawCharsetOrSingle(tc);

    if (kind === "valid-csi") {
      seq = drawCsi(tc);
    } else if (kind === "valid-osc-bel") {
      seq = drawOsc(tc, "\u0007");
    } else if (kind === "valid-osc-st") {
      seq = drawOsc(tc, "\u001B\\");
    }

    parts.push(`${seq}line-${index}\u001B[0m\n`);
  }

  const joined = parts.join("");

  return joined.length >= 4096 ? joined : `${joined}${prose(4200 - joined.length)}`;
}

function checkAnsiEscapeSpace(tc: TestCase, hit: (label: AnsiReach) => void): void {
  const kind = tc.draw(sampledFrom(ANSI_REACH), "ansi scenario");

  if (kind === "malformed-counted") {
    const bad = tc.draw(sampledFrom(MALFORMED_ESCAPES));
    const repeats = tc.draw(integers({ minValue: 12, maxValue: 30 }));
    const text = `${bad.repeat(repeats)}${prose(4200)}`;
    const result = sanitizeBashToolResult([{ type: "text", text }]);
    assert.equal(result.detected, "binary");
    hit(kind);

    return;
  }

  if (kind === "ansi-wrapped-base64") {
    const seq = tc.draw(booleans()) ? drawCsi(tc) : drawOsc(tc, "\u001B\\");
    const b64 = "ABCDabcd0123+/".repeat(600);
    const wrapped = `${seq}${b64.slice(0, 4200)}\u001B[0m${b64.slice(4200)}`;
    const result = sanitizeBashToolResult([{ type: "text", text: wrapped }]);
    assert.equal(result.detected, "base64");
    hit(kind);

    return;
  }

  const payload = drawValidAnsiPayload(tc, kind);
  const clean = sanitizeBashToolResult([{ type: "text", text: payload }]);
  assert.equal(clean.detected, undefined);
  assert.deepStrictEqual(clean.content, [{ type: "text", text: payload }]);
  hit(kind);
}

const PAYLOAD_KINDS = ["clean", "binary", "base64"] as const;
type PayloadKind = (typeof PAYLOAD_KINDS)[number];
const STRUCTURED_MODES = ["absent", "malformed", "clean", "binary", "base64"] as const;
type StructuredMode = (typeof STRUCTURED_MODES)[number];
const STATUS_KINDS = ["none", "exit-code", "timeout", "aborted", "terminated", "mid-body"] as const;
type StatusKind = (typeof STATUS_KINDS)[number];
const OPTIONAL_FIELDS = ["none", "path", "error", "both"] as const;

const STRUCTURED_REACH = [
  "clean-all",
  "content-binary-structured-clean",
  "content-clean-structured-binary",
  "content-clean-structured-base64",
  "content-binary-structured-absent-status",
  "content-binary-structured-absent-mid-body",
  "content-binary-structured-malformed",
  "structured-optional-fields",
] as const;

type StructuredReach = (typeof STRUCTURED_REACH)[number];

function payloadFor(kind: PayloadKind): string {
  if (kind === "binary") {
    return `${"\0".repeat(24)}${prose(4400)}`;
  }

  if (kind === "base64") {
    return "QUJDREVGR0hJSktMTU5P".repeat(420);
  }

  return prose(4400);
}

function statusLineFor(kind: StatusKind, exitCode: number): string | undefined {
  if (kind === "exit-code") {
    return `Command exited with code ${exitCode}`;
  }

  if (kind === "timeout") {
    return "Command timed out after 60 seconds";
  }

  if (kind === "aborted") {
    return "Command aborted";
  }

  if (kind === "terminated") {
    return "Command terminated without an exit code";
  }

  return undefined;
}

type StructuredPayload = {
  output: string;
  truncated: boolean;
  full_output_path?: string;
  full_output_error?: string;
  exit_code: number;
  wall_time_seconds: number;
};

type StructuredFixture = {
  readonly raw: JsonValue | undefined;
  readonly valid: StructuredPayload | undefined;
};

function buildStructuredFixture(
  tc: TestCase,
  mode: StructuredMode,
  exitCode: number,
  wallTime: number,
): StructuredFixture {
  if (mode === "absent") {
    return { raw: undefined, valid: undefined };
  }

  if (mode === "malformed") {
    return { raw: { output: 42, exit_code: "bad" }, valid: undefined };
  }

  const optional = tc.draw(sampledFrom(OPTIONAL_FIELDS));
  const truncated = tc.draw(booleans());
  const output = payloadFor(mode);

  const valid: StructuredPayload = {
    output,
    truncated,
    exit_code: exitCode,
    wall_time_seconds: wallTime,
  };

  if (optional === "path" || optional === "both") {
    valid.full_output_path = "/tmp/pi-bash-prop.log";
  }

  if (optional === "error" || optional === "both") {
    valid.full_output_error = "disk full";
  }

  return { raw: valid, valid };
}

type HitContext = {
  readonly contentKind: PayloadKind;
  readonly structuredMode: StructuredMode;
  readonly statusKind: StatusKind;
  readonly hasOptional: boolean;
};

const STRUCTURED_HIT_RULES: ReadonlyArray<
  readonly [StructuredReach, (context: HitContext) => boolean]
> = [
  [
    "clean-all",
    ({ contentKind, structuredMode }) =>
      contentKind === "clean" && (structuredMode === "clean" || structuredMode === "absent"),
  ],
  [
    "content-binary-structured-clean",
    ({ contentKind, structuredMode }) => contentKind === "binary" && structuredMode === "clean",
  ],
  [
    "content-clean-structured-binary",
    ({ contentKind, structuredMode }) => contentKind === "clean" && structuredMode === "binary",
  ],
  [
    "content-clean-structured-base64",
    ({ contentKind, structuredMode }) => contentKind === "clean" && structuredMode === "base64",
  ],
  [
    "content-binary-structured-absent-status",
    ({ contentKind, structuredMode, statusKind }) =>
      contentKind === "binary" && structuredMode === "absent" && statusKind === "exit-code",
  ],
  [
    "content-binary-structured-absent-mid-body",
    ({ contentKind, structuredMode, statusKind }) =>
      contentKind === "binary" && structuredMode === "absent" && statusKind === "mid-body",
  ],
  [
    "content-binary-structured-malformed",
    ({ contentKind, structuredMode }) => contentKind === "binary" && structuredMode === "malformed",
  ],
  [
    "structured-optional-fields",
    ({ hasOptional, contentKind, structuredMode }) =>
      hasOptional && (contentKind !== "clean" || structuredMode === "binary"),
  ],
];

function recordStructuredHits(hit: (label: StructuredReach) => void, context: HitContext): void {
  for (const [label, matches] of STRUCTURED_HIT_RULES) {
    if (matches(context)) {
      hit(label);
    }
  }
}

function buildContentText(
  contentKind: PayloadKind,
  statusKind: StatusKind,
  statusSuffix: string | undefined,
): string {
  const rawBody = payloadFor(contentKind);

  if (statusSuffix !== undefined) {
    return `${rawBody}\n\n${statusSuffix}`;
  }

  return statusKind === "mid-body" ? `Command exited with code 99\n${rawBody}` : rawBody;
}

function assertQuarantinedToolResult(
  result: ReturnType<typeof sanitizeBashToolResult>,
  expectedLength: number,
  valid: StructuredPayload | undefined,
  statusSuffix: string | undefined,
): void {
  const notice = noticeOf(result.content);
  assert.ok(notice.length < NOTICE_LIMIT);
  assert.ok(notice.includes("quarantined by pi-claude"));
  assert.ok(notice.includes(`${expectedLength.toLocaleString("en-US")} characters`));

  if (valid === undefined) {
    assert.equal(result.structuredContent, undefined);
    assert.ok(
      statusSuffix === undefined
        ? !notice.includes("Command exited with code 99")
        : notice.endsWith(`\n\n${statusSuffix}`),
    );
  } else {
    assert.ok(notice.includes(`exit code ${valid.exit_code} (${valid.wall_time_seconds}s)`));
    assert.deepStrictEqual(result.structuredContent, { ...valid, output: notice });
  }

  assert.equal(
    sanitizeBashToolResult(result.content, result.structuredContent).detected,
    undefined,
  );
}

function expectedToolDetection(
  contentKind: PayloadKind,
  structuredMode: StructuredMode,
): SuspiciousOutputKind | undefined {
  if (contentKind !== "clean") {
    return contentKind;
  }

  return structuredMode === "binary" || structuredMode === "base64" ? structuredMode : undefined;
}

function checkStructuredToolResult(tc: TestCase, hit: (label: StructuredReach) => void): void {
  const contentKind = tc.draw(sampledFrom(PAYLOAD_KINDS), "content kind");
  const structuredMode = tc.draw(sampledFrom(STRUCTURED_MODES), "structured mode");
  const statusKind = tc.draw(sampledFrom(STATUS_KINDS), "status suffix");
  const exitCode = tc.draw(sampledFrom([0, 1, 2, 127]), "exit code");
  const wallTime = tc.draw(sampledFrom([0, 0.2, 1.5, 45.8]), "wall time");
  const statusSuffix = statusLineFor(statusKind, exitCode);
  const contentText = buildContentText(contentKind, statusKind, statusSuffix);
  const contentBlocks: Array<Block> = [{ type: "text", text: contentText }];
  const { raw, valid } = buildStructuredFixture(tc, structuredMode, exitCode, wallTime);
  const result = sanitizeBashToolResult(contentBlocks, raw);
  const expected = expectedToolDetection(contentKind, structuredMode);

  assert.equal(result.detected, expected);

  if (expected === undefined) {
    assert.deepStrictEqual(result.content, contentBlocks);
    assert.equal(result.structuredContent, undefined);
  } else {
    const expectedLength =
      contentKind !== "clean" || valid === undefined ? contentText.length : valid.output.length;

    assertQuarantinedToolResult(result, expectedLength, valid, statusSuffix);
  }

  const hasOptional =
    valid !== undefined &&
    (valid.full_output_path !== undefined || valid.full_output_error !== undefined);

  recordStructuredHits(hit, { contentKind, structuredMode, statusKind, hasOptional });
}

describe("output safety compound boundaries", () => {
  test("distinguishes well-formed ANSI escapes from malformed escapes and ANSI-wrapped base64", async () => {
    await reachRun(settings, ANSI_REACH, checkAnsiEscapeSpace);
  });

  test("preserves structured bash metadata and trailing status across all quarantine combinations", async () => {
    await reachRun(propertySettings(300), STRUCTURED_REACH, checkStructuredToolResult);
  });

  test("discovery in a cat input redirect is not lost to another redirect or a command separator", () => {
    new Hegel((tc) => {
      assertRedirectRoles(tc);
    })
      .settings(settings)
      .runSync();
  });

  test("drains all queued heredocs and shares the nesting limit with expanding bodies", () => {
    new Hegel((tc) => {
      assertQueuedDocuments(tc);
      assertDepthAcrossHeredoc(tc);
    })
      .settings(settings)
      .runSync();
  });

  test("quarantines exact binary and base64 boundaries across real block splits", async () => {
    const reach = encodingRows.flatMap((row) =>
      offsets.map((offset) => `${row}: ${offset}` as const),
    );
    await reachRun(settings, reach, checkRepartition);
  });
});
