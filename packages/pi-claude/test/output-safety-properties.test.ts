import assert from "node:assert/strict";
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
import { inspectBashCommand, sanitizeBashContent, sanitizeContextMessages } from "../output-safety";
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
  const result = sanitizeBashContent(blocks);
  assert.equal(result.detected, found.expected);

  if (found.expected === undefined) {
    assert.deepEqual(result.content, blocks);

    return;
  }

  const notice = noticeOf(result.content);
  assert.ok(notice.length < NOTICE_LIMIT);
  assert.ok(notice.includes(found.expected === "binary" ? "Binary-like" : "Base64-like"));
  assert.ok(notice.includes(`${found.text.length.toLocaleString("en-US")} characters`));
  assert.equal(sanitizeBashContent(result.content).detected, undefined);
}

function assertSanitizes(tc: TestCase): void {
  const found = drawCase(tc);
  const whole = toBlocks(tc, found.text, false);
  const split = toBlocks(tc, found.text, true);
  assertVerdict(whole, found);
  assertVerdict(split, found);
  assert.deepEqual(
    sanitizeBashContent(whole).content,
    found.expected === undefined ? whole : sanitizeBashContent(split).content,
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
  test("sanitizeBashContent quarantines exactly the documented thresholds", () => {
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
    const result = sanitizeBashContent(blocks);
    if (expected !== undefined) {
      assert.ok(!noticeOf(result.content).includes(marker));
      assert.deepStrictEqual(sanitizeBashContent(result.content), {
        content: result.content,
        detected: undefined,
      });
      assert.deepStrictEqual(result, sanitizeBashContent(whole));
    }
  }
  if (paired !== undefined) {
    assert.equal(
      sanitizeBashContent([{ type: "text", text: paired }]).detected,
      offset >= 0 ? "base64" : undefined,
    );
  }
  hit(`${row}: ${offset}`);
}

describe("output safety compound boundaries", () => {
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
