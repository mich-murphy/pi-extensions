import assert from "node:assert/strict";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import {
  Editor,
  getKeybindings,
  KeybindingsManager,
  setKeybindings,
  setKittyProtocolActive,
  TUI_KEYBINDINGS,
} from "@earendil-works/pi-tui";
import {
  arrays,
  integers,
  just,
  oneOf,
  sampledFrom,
  text as textGen,
  tuples,
} from "@hegeldev/hegel/generators";
import { afterEach, describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import {
  assertHegel,
  propertySettings,
  propertyTimeout,
} from "../../../test-support/hegel-settings";
import { testKeybindings, testTui } from "../../../test-support/pi-tui";
import { createEditor, KEYBOARDS, resetKeyboard, theme } from "./vim-harness";
import type { Keyboard } from "./vim-harness";

const ALPHABET = [
  "a",
  "b",
  "c",
  "d",
  "e",
  "f",
  "g",
  "h",
  "i",
  "j",
  "k",
  "l",
  "m",
  "n",
  "o",
  "p",
  "q",
  "r",
  "s",
  "t",
  "u",
  "v",
  "w",
  "x",
  "y",
  "z",
  " ",
  ".",
  "😀",
  "é",
  "界",
  "e\u0301",
  "👩‍💻",
  "!",
];

const TOKENS = [
  "h",
  "j",
  "k",
  "l",
  "0",
  "$",
  "w",
  "b",
  "x",
  "D",
  "i",
  "a",
  "A",
  "I",
  "o",
  "O",
  "u",
  "C",
  "q",
  " ",
  "Z",
  "dd",
  "dw",
  "diw",
  "cw",
  "ciw",
  "cc",
  "🦊",
  "raw",
  "xterm",
  "xtermInvalid",
  "cancel",
  "CANCEL_ESCAPE",
  "CTRL_BRACKET",
  "ESC",
  "\u0001",
  "\u001B[C",
  "\u001B[B",
  "\u0005",
];

const EDIT_TOKENS = ["x", "dd", "dw", "diw", "u", "k", "j", "0", "$", "ESC"];
const tokenGen = oneOf(sampledFrom(TOKENS), sampledFrom(EDIT_TOKENS));
const UNDO_EDITS = ["x", "dd", "dw", "diw", "D"];

const segmentGen = oneOf(
  tokenGen.map((token) => [token]),
  tuples(sampledFrom("123456789".split("")), sampledFrom(["w", "x", "dd"])).map((tokens) => [
    ...tokens,
  ]),
  tuples(sampledFrom(UNDO_EDITS), sampledFrom(UNDO_EDITS), just("u"), just("u")).map((tokens) => [
    ...tokens,
  ]),
  sampledFrom(["C", "cc", "cw", "ciw"]).map((command) => [command, "Z", "Z", "ESC", "u", "u"]),
);

const charGen = oneOf(sampledFrom(ALPHABET), sampledFrom(["😀", "é", " ", "a"]));

const MOTIONS = new Set(["h", "j", "k", "l", "0", "$", "w", "b"]);
const INSERT_COMMANDS = new Set(["i", "a", "I", "A", "o", "O", "C", "cc", "cw", "ciw"]);
const WORD_EDITS = new Set(["dw", "cw", "diw", "ciw"]);
const PREFIXES = ["c", "d", "ci", "di"];
const INSERT = " INSERT ";
const NORMAL = " NORMAL ";
const SEGMENTER = new Intl.Segmenter();
const HORIZONTAL = new Set(["h", "l", "0", "$"]);
const OPEN = new Set(["o", "O"]);
const INSERT_POSITION = new Set(["i", "a", "I", "A"]);
const ESCAPES = new Set(["ESC", "CTRL_BRACKET"]);
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

type Snapshot = {
  readonly text: string;
  readonly lines: ReadonlyArray<string>;
  readonly line: number;
  readonly col: number;
  readonly label: string;
};

function snapshot(editor: CustomEditor): Snapshot {
  const { line, col } = editor.getCursor();

  const label = /(?<label> (?:INSERT|NORMAL[^ ]*(?: [a-z]+)?) )$/u.exec(
    editor.render(60).at(-1) ?? "",
  );

  return {
    text: editor.getText(),
    lines: editor.getLines(),
    line,
    col,
    label: label?.groups?.label ?? "",
  };
}

function send(editor: CustomEditor, keyboard: Keyboard, token: string): void {
  if (ESCAPES.has(token)) {
    editor.handleInput(escapeInput(keyboard, token));

    return;
  }

  const keys = /^(?:[cd][cdw]|[cd]iw)$/u.test(token) ? token.split("") : [token];

  for (const key of keys) {
    editor.handleInput(key.startsWith("\u001B") ? key : keyboard.press(key));
  }
}

function escapeInput(keyboard: Keyboard, token: string): string {
  return token === "CTRL_BRACKET" && keyboard.kittyProtocol ? "\u001B[91;5u" : keyboard.escape;
}

function sendPrefix(editor: CustomEditor, keyboard: Keyboard, prefix: string): void {
  for (const key of prefix) {
    send(editor, keyboard, key);
  }
}

function checkBorder(editor: CustomEditor, label: string, delta: number): void {
  const width = label.length + delta;
  const border = editor.render(width).at(-1) ?? "";
  if (delta < 0) {
    assert.doesNotMatch(border, / (?:NORMAL|INSERT)/u);
  } else {
    assert.ok(border.endsWith(label), `width ${width} must fit ${label}`);
  }
}

type TraceInput = {
  readonly prefix: string;
  readonly delta: number;
  readonly atomic: string;
  readonly xtermModifier: number;
};

function sendTraceInput(
  editor: CustomEditor,
  keyboard: Keyboard,
  token: string,
  input: TraceInput,
): void {
  const { prefix, delta, atomic, xtermModifier } = input;
  switch (token) {
    case "raw": {
      editor.handleInput(atomic);
      break;
    }
    case "xterm": {
      editor.handleInput(`\u001B[27;${xtermModifier};128512~`);
      break;
    }
    case "xtermInvalid": {
      editor.handleInput(`\u001B[27;${xtermModifier + 4};128512~`);
      break;
    }
    case "cancel": {
      sendPrefix(editor, keyboard, prefix);
      checkBorder(editor, ` NORMAL ${prefix} `, delta);
      send(editor, keyboard, "3");
      break;
    }
    case "CANCEL_ESCAPE": {
      sendPrefix(editor, keyboard, prefix);
      checkBorder(editor, ` NORMAL ${prefix} `, delta);
      send(editor, keyboard, "CTRL_BRACKET");
      break;
    }
    default: {
      send(editor, keyboard, token);
    }
  }
}

function checkBounds(after: Snapshot): void {
  assert.ok(!LONE_SURROGATE.test(after.text), "lone surrogate");

  if (after.label.includes("NORMAL")) {
    assert.ok(after.line < after.lines.length, "line in range");
    const length = after.lines[after.line]?.length ?? 0;
    assert.ok(after.col <= Math.max(0, length - 1), `col ${after.col} within ${length}`);
  }
}

const rowText = (before: Snapshot): string => before.lines[before.line] ?? "";
const graphemes = (text: string): Array<Intl.SegmentData> => [...SEGMENTER.segment(text)];
const lastCol = (text: string): number => graphemes(text).at(-1)?.index ?? 0;
const clamp = (text: string, col: number): number => Math.min(col, lastCol(text));
const isBlankAt = (text: string, col: number): boolean => !/\S/u.test(text.charAt(col));

function checkPosition(after: Snapshot, line: number, col: number): void {
  assert.deepEqual({ line: after.line, col: after.col }, { line, col });
}

function checkSplice(
  before: Snapshot,
  after: Snapshot,
  from: number,
  to: number,
  insert = false,
): void {
  const text = rowText(before);
  const next = text.slice(0, from) + text.slice(to);
  assert.deepEqual(after.lines, before.lines.with(before.line, next));
  checkPosition(after, before.line, insert ? from : clamp(next, from));
}

function checkDeleteChar(before: Snapshot, after: Snapshot): void {
  const grapheme = SEGMENTER.segment(rowText(before)).containing(before.col);
  checkSplice(before, after, before.col, before.col + (grapheme?.segment.length ?? 0));
}

function checkDeleteLine(before: Snapshot, after: Snapshot): void {
  const expected = before.lines.length === 1 ? [""] : before.lines.toSpliced(before.line, 1);
  assert.deepEqual(after.lines, expected);
  const line = Math.min(before.line, expected.length - 1);
  checkPosition(after, line, line < before.line ? lastCol(expected[line] ?? "") : 0);
}

function baseAtColumn(text: string, col: number): Editor {
  const base = new Editor(testTui(), theme);
  base.setText(text);
  base.handleInput("\u0001");

  for (const segment of SEGMENTER.segment(text)) {
    if (segment.index >= col) {
      break;
    }

    base.handleInput("\u001B[C");
  }

  assert.equal(base.getCursor().col, col, "native reference cursor");

  return base;
}

function checkWordEdit(token: string, before: Snapshot, after: Snapshot): void {
  const text = rowText(before);
  const inner = token.length === 3;
  if (text === "" || (inner && isBlankAt(text, before.col))) {
    checkSplice(before, after, before.col, before.col);

    return;
  }

  const base = baseAtColumn(text, before.col);
  base.handleInput("\u001B[1;3C");
  const end = base.getCursor().col;

  if (inner) {
    base.handleInput("\u001B[1;3D");
  }

  checkSplice(
    before,
    after,
    inner ? base.getCursor().col : before.col,
    end,
    INSERT_COMMANDS.has(token),
  );
}

const EDIT_ORACLES = new Map<string, (before: Snapshot, after: Snapshot) => void>([
  ["x", checkDeleteChar],
  ["dd", checkDeleteLine],
  [
    "D",
    (before, after) => {
      checkSplice(before, after, before.col, rowText(before).length);
    },
  ],
  [
    "C",
    (before, after) => {
      checkSplice(before, after, before.col, rowText(before).length, true);
    },
  ],
  [
    "cc",
    (before, after) => {
      checkSplice(before, after, 0, rowText(before).length, true);
    },
  ],
]);

function previousCol(text: string, col: number): number {
  return SEGMENTER.segment(text).containing(col - 1)?.index ?? 0;
}

function nextCol(text: string, col: number): number {
  return col + (SEGMENTER.segment(text).containing(col)?.segment.length ?? 0);
}

function checkHorizontal(token: string, before: Snapshot, after: Snapshot): void {
  const text = rowText(before);
  const cols = new Map([
    ["h", previousCol(text, before.col)],
    ["l", clamp(text, nextCol(text, before.col))],
    ["0", 0],
    ["$", lastCol(text)],
  ]);
  checkPosition(after, before.line, cols.get(token) ?? before.col);
}

function nextNonblank(before: Snapshot, col: number) {
  for (let line = before.line; line < before.lines.length; line += 1) {
    const text = before.lines[line] ?? "";
    const from = line === before.line ? col : 0;
    const offset = text.slice(from).search(/\S/u);
    if (offset !== -1) {
      return { line, col: from + offset };
    }
  }

  return { line: before.lines.length - 1, col: lastCol(before.lines.at(-1) ?? "") };
}

function checkWordMotion(token: string, before: Snapshot, after: Snapshot): void {
  const text = rowText(before);
  if (token === "b" && before.col === 0) {
    const line = Math.max(0, before.line - 1);
    checkPosition(after, line, line === before.line ? 0 : lastCol(before.lines[line] ?? ""));

    return;
  }

  const base = baseAtColumn(text, before.col);
  if (token === "b") {
    base.handleInput("\u001B[1;3D");
    checkPosition(after, before.line, base.getCursor().col);

    return;
  }

  if (!isBlankAt(text, before.col)) {
    base.handleInput("\u001B[1;3C");
  }

  const next = nextNonblank(before, base.getCursor().col);
  checkPosition(after, next.line, next.col);
}

function checkInsertPlacement(token: string, before: Snapshot, after: Snapshot): void {
  const text = rowText(before);
  const columns = new Map([
    ["i", before.col],
    ["a", nextCol(text, before.col)],
    ["I", 0],
    ["A", text.length],
  ]);
  assert.equal(after.text, before.text);
  checkPosition(after, before.line, columns.get(token) ?? before.col);
}

function checkOpenLine(token: string, before: Snapshot, after: Snapshot): void {
  const line = before.line + Number(token === "o");
  assert.deepEqual(after.lines, before.lines.toSpliced(line, 0, ""));
  checkPosition(after, line, 0);
}

function checkMotion(token: string, before: Snapshot, after: Snapshot): void {
  assert.equal(after.text, before.text, `motion ${token} changed text`);
  if (HORIZONTAL.has(token)) {
    checkHorizontal(token, before, after);
  }
  if (token === "w" || token === "b") {
    checkWordMotion(token, before, after);
  }
}

function checkEscape(label: string, before: Snapshot, after: Snapshot): void {
  assert.equal(after.text, before.text);
  checkPosition(
    after,
    before.line,
    label === INSERT ? previousCol(rowText(before), before.col) : before.col,
  );
}

function checkOracles(label: string, token: string, before: Snapshot, after: Snapshot): void {
  if (ESCAPES.has(token)) {
    checkEscape(label, before, after);
  }
  if (label !== NORMAL) {
    return;
  }

  if (MOTIONS.has(token)) {
    checkMotion(token, before, after);
  }
  if (INSERT_POSITION.has(token)) {
    checkInsertPlacement(token, before, after);
  }
  if (OPEN.has(token)) {
    checkOpenLine(token, before, after);
  }

  EDIT_ORACLES.get(token)?.(before, after);
  if (WORD_EDITS.has(token)) {
    checkWordEdit(token, before, after);
  }
  if (INERT.has(token)) {
    assert.equal(after.text, before.text, "unknown input edited text");
    checkPosition(after, before.line, before.col);
  }
}

const INERT = new Set([
  "q",
  "Z",
  " ",
  "🦊",
  "raw",
  "xterm",
  "xtermInvalid",
  "cancel",
  "CANCEL_ESCAPE",
  ..."123456789".split(""),
]);

function nextLabel(label: string, token: string): string {
  if (ESCAPES.has(token)) {
    return NORMAL;
  }

  if (label === INSERT || INSERT_COMMANDS.has(token)) {
    return INSERT;
  }

  return NORMAL;
}

function assertLabel(after: Snapshot, label: string, token: string, before: Snapshot): void {
  const knownBlankCiw = token === "ciw" && isBlankAt(rowText(before), before.col);
  if (!knownBlankCiw) {
    assert.equal(after.label, label, `mode after ${token}`);
  }
}

type UndoModel = {
  readonly stack: Array<Snapshot>;
  typing: boolean | undefined;
  complete: boolean;
};

function rememberDeleteLine(model: UndoModel, before: Snapshot): void {
  const lineStart = { ...before, col: 0 };
  if (rowText(before) !== "") {
    model.stack.push(lineStart);
  }
  if (before.lines.length > 1) {
    const lines = before.lines.with(before.line, "");
    model.stack.push({ ...lineStart, lines, text: lines.join("\n") });
  }
}

function rememberEdit(model: UndoModel, token: string, before: Snapshot): void {
  if (token === "dd") {
    rememberDeleteLine(model, before);
  } else if (token === "cc") {
    model.stack.push({ ...before, col: 0 });
  } else if (token === "diw" || token === "ciw") {
    const base = baseAtColumn(rowText(before), before.col);
    base.handleInput("\u001B[1;3C");
    base.handleInput("\u001B[1;3D");
    model.stack.push({ ...before, col: base.getCursor().col });
  } else {
    const col =
      new Map([
        ["o", rowText(before).length],
        ["O", 0],
      ]).get(token) ?? before.col;
    model.stack.push({ ...before, col });
  }
}

function trackInsertUndo(model: UndoModel, token: string, before: Snapshot): void {
  if (token === "Z") {
    if (model.typing === false) {
      model.stack.push(before);
    }
    model.typing = true;
  } else if (!ESCAPES.has(token)) {
    model.stack.length = 0;
    model.complete = false;
    model.typing = undefined;
  }
}

function trackUndo(
  model: UndoModel,
  label: string,
  token: string,
  before: Snapshot,
  after: Snapshot,
): void {
  if (label === INSERT) {
    trackInsertUndo(model, token, before);

    return;
  }

  model.typing = false;
  if (token === "u") {
    const expected = model.stack.pop() ?? (model.complete ? before : undefined);
    if (expected !== undefined) {
      assert.equal(after.text, expected.text, "u did not restore the prior Pi undo step");
      checkPosition(after, expected.line, clamp(rowText(expected), expected.col));
    }
  } else if (before.text !== after.text) {
    rememberEdit(model, token, before);
  }
}

function assertDeleteWord(keyboard: Keyboard, line: string, col: number): void {
  setKittyProtocolActive(keyboard.kittyProtocol);
  const editor = createEditor();
  editor.setText(line);
  editor.handleInput(keyboard.escape);

  for (const token of ["0", ...Array.from({ length: col }, () => "l")]) {
    send(editor, keyboard, token);
  }

  assert.equal(editor.getCursor().col, col, "cursor placed");
  let end = col;

  while (line.charAt(end) === " ") {
    end += 1;
  }

  while (end < line.length && line.charAt(end) !== " ") {
    end += 1;
  }

  send(editor, keyboard, "dw");
  assert.equal(editor.getText(), line.slice(0, col) + line.slice(end), "dw deletes one word");
}

function initializeTrace(
  keyboard: Keyboard,
  lines: ReadonlyArray<ReadonlyArray<string>>,
  delta: number,
) {
  setKittyProtocolActive(keyboard.kittyProtocol);
  const editor = createEditor();
  const empty = snapshot(editor);
  checkBorder(editor, INSERT, delta);
  const text = lines.map((line) => line.join("")).join("\n");
  editor.setText(text);
  const before = snapshot(editor);
  send(editor, keyboard, "ESC");
  const after = snapshot(editor);
  assert.equal(after.label, NORMAL);
  checkEscape(INSERT, before, after);

  const undo: UndoModel = { stack: text === "" ? [] : [empty], typing: false, complete: true };

  return { editor, undo };
}

function assertTrace(
  keyboard: Keyboard,
  lines: ReadonlyArray<ReadonlyArray<string>>,
  tokens: ReadonlyArray<string>,
  input: TraceInput,
  hit: Hit<(typeof TRACE_REACH)[number]>,
): void {
  const { editor, undo } = initializeTrace(keyboard, lines, input.delta);
  const delivered: Array<string> = [];
  editor.onExtensionShortcut = (data) => {
    delivered.push(data);

    return false;
  };
  let label = NORMAL;

  for (const token of tokens) {
    const before = snapshot(editor);
    delivered.length = 0;
    if (label === INSERT && ["cancel", "CANCEL_ESCAPE"].includes(token)) {
      continue;
    }
    sendTraceInput(editor, keyboard, token, input);
    const after = snapshot(editor);
    const next = nextLabel(label, token);
    assertLabel(after, next, token, before);
    checkBounds(after);
    checkOracles(label, token, before, after);
    checkDispatch(keyboard, label, token, input, delivered);
    markTraceReach(hit, label, token, before, input);
    trackUndo(undo, label, token, before, after);
    label = next;
  }
}

function checkDispatch(
  keyboard: Keyboard,
  label: string,
  token: string,
  input: TraceInput,
  received: ReadonlyArray<string>,
): void {
  if (ESCAPES.has(token)) {
    const expected = label === NORMAL ? [escapeInput(keyboard, token)] : [];
    assert.deepEqual(received, expected);
  } else if (label === NORMAL && token === "xtermInvalid") {
    assert.deepEqual(received, [`\u001B[27;${input.xtermModifier + 4};128512~`]);
  } else if (label === NORMAL && INERT.has(token)) {
    assert.deepEqual(received, []);
  }
}

const TRACE_REACH = [
  "cluster x",
  "nonfirst cc",
  "in-word ciw",
  "atomic input",
  "two-key cancel",
] as const;

type TraceReach = (typeof TRACE_REACH)[number];

const TRACE_WITNESSES = new Map<
  string,
  (before: Snapshot, input: TraceInput) => TraceReach | undefined
>([
  [
    "x",
    (before) =>
      (SEGMENTER.segment(rowText(before)).containing(before.col)?.segment.length ?? 0) > 2
        ? "cluster x"
        : undefined,
  ],
  ["cc", (before) => (before.line > 0 ? "nonfirst cc" : undefined)],
  [
    "ciw",
    (before) =>
      /[a-z]{2}/u.test(rowText(before).slice(before.col - 1, before.col + 1))
        ? "in-word ciw"
        : undefined,
  ],
  ["raw", () => "atomic input"],
  ["cancel", (_before, input) => (input.prefix.length === 2 ? "two-key cancel" : undefined)],
]);

function markTraceReach(
  hit: Hit<TraceReach>,
  label: string,
  token: string,
  before: Snapshot,
  input: TraceInput,
): void {
  const witness = label === NORMAL ? TRACE_WITNESSES.get(token)?.(before, input) : undefined;
  if (witness !== undefined) {
    hit(witness);
  }
}

describe.each(KEYBOARDS)("vimEditor properties with a $name keyboard", (keyboard) => {
  afterEach(resetKeyboard);

  test(
    "random key traces keep the editor invariants",
    { timeout: propertyTimeout(30_000) },
    async () => {
      await reachRun(propertySettings(), TRACE_REACH, (tc, hit) => {
        const lines = tc.draw(
          arrays(arrays(charGen, { maxSize: 12 }), {
            minSize: 1,
            maxSize: 6,
          }),
          "lines",
        );

        const anyLine = integers({ minValue: 0, maxValue: lines.length - 1 });
        const up = tc.draw(oneOf(just(0), anyLine, anyLine), "up");
        const tokens = tc.draw(arrays(segmentGen, { maxSize: 14 }), "tokens").flat();
        const prefix = tc.draw(sampledFrom(PREFIXES), "cancelled prefix");
        const delta = tc.draw(integers({ minValue: -1, maxValue: 1 }), "width relative to label");
        const suffix = tc.draw(sampledFrom(["界", "dd", "🦊", "w"]), "atomic suffix");
        const xtermModifier = tc.draw(integers({ minValue: 1, maxValue: 2 }), "xterm modifier");
        tc.note(`Atomic input is sent as one event; ${prefix} is the pending cancellation target`);
        assertTrace(
          keyboard,
          lines,
          ["cancel", "CANCEL_ESCAPE", ...Array.from({ length: up }, () => "k"), ...tokens],
          {
            prefix,
            delta,
            atomic: `dd ${suffix}`,
            xtermModifier,
          },
          hit,
        );
      });
    },
  );

  test("dw deletes up to the next word start", { timeout: propertyTimeout(30_000) }, () => {
    assertHegel(propertySettings(), (tc) => {
      const line = tc.draw(textGen({ alphabet: "ab ", minSize: 1, maxSize: 12 }), "line");
      const col = tc.draw(integers({ minValue: 0, maxValue: line.length - 1 }), "col");
      assertDeleteWord(keyboard, line, col);
    });
  });
});

function legacyNormal(text: string): CustomEditor {
  const editor = createEditor();
  editor.setText(text);
  editor.handleInput("\u001B");

  return editor;
}

describe("documented Vim behavior", () => {
  afterEach(resetKeyboard);

  test.fails.each(["", " "])("ciw is a full no-op on blank text %j", (text) => {
    const editor = legacyNormal(text);
    const before = snapshot(editor);
    editor.handleInput("c");
    editor.handleInput("i");
    editor.handleInput("w");
    assert.deepEqual(snapshot(editor), before);
  });

  test.fails.each(["a", "a\n"])("dd needs two undo steps for %j", (text) => {
    const editor = legacyNormal(text);
    editor.handleInput("d");
    editor.handleInput("d");
    editor.handleInput("u");
    assert.notEqual(editor.getText(), text);
    editor.handleInput("u");
    assert.equal(editor.getText(), text);
  });
});

describe.each(KEYBOARDS)("submit with a $name keyboard", (keyboard) => {
  afterEach(resetKeyboard);

  test("Enter delivers normalized drafts only when idle and unblocked", async () => {
    await reachRun(
      propertySettings(),
      ["blocked with draft", "pending with draft", "accepted multiline"],
      (tc, hit) => {
        const draft = tc.draw(textGen({ alphabet: "ab 界\n", maxSize: 20 }), "draft");
        const prefix = tc.draw(sampledFrom(["", "", ...PREFIXES]), "prefix");
        const blocked = tc.draw(sampledFrom([false, true]), "disableSubmit");
        assertSubmit(keyboard, draft, prefix, blocked, hit);
      },
    );
  });
});

type SubmitReach = "blocked with draft" | "pending with draft" | "accepted multiline";

function assertSubmit(
  keyboard: Keyboard,
  draft: string,
  prefix: string,
  blocked: boolean,
  hit: Hit<SubmitReach>,
): void {
  const text = draft.trim() === "" ? "" : ` ${draft} `;
  setKittyProtocolActive(keyboard.kittyProtocol);
  const editor = createEditor();
  editor.setText(text);
  send(editor, keyboard, "ESC");
  sendPrefix(editor, keyboard, prefix);

  const before = editor.getCursor();
  const deliveries: Array<string> = [];
  editor.onSubmit = (delivered) => deliveries.push(delivered);
  editor.disableSubmit = blocked;
  editor.handleInput("\r");

  const delegated = prefix === "" && !blocked;
  const accepted = delegated && text !== "";
  assert.deepEqual(deliveries, delegated ? [text.trim()] : []);
  checkAfterSubmit(editor, keyboard, accepted, text, before);
  markSubmitReach(hit, text, prefix, blocked);
}

function checkAfterSubmit(
  editor: CustomEditor,
  keyboard: Keyboard,
  accepted: boolean,
  text: string,
  cursor: ReturnType<CustomEditor["getCursor"]>,
): void {
  assert.equal(snapshot(editor).label, accepted ? INSERT : NORMAL);
  assert.equal(editor.getText(), accepted ? "" : text);
  send(editor, keyboard, "Z");
  assert.equal(editor.getText(), accepted ? "Z" : text);
  assert.deepEqual(editor.getCursor(), accepted ? { line: 0, col: 1 } : cursor);
}

function markSubmitReach(
  hit: Hit<"blocked with draft" | "pending with draft" | "accepted multiline">,
  text: string,
  prefix: string,
  blocked: boolean,
): void {
  if (text === "") {
    return;
  }

  if (prefix !== "") {
    hit("pending with draft");
  } else if (blocked) {
    hit("blocked with draft");
  } else if (text.trim().includes("\n")) {
    hit("accepted multiline");
  }
}

function clampNative(editor: Editor): void {
  const { line, col } = editor.getCursor();
  if (col > lastCol(editor.getLines()[line] ?? "")) {
    editor.handleInput("\u001B[D");
  }
}

const VERTICAL_REACH = ["same-line wrap", "history recall", "draft restored"] as const;

function assertVertical(
  text: string,
  width: number,
  history: string,
  keys: ReadonlyArray<string>,
  hit: Hit<(typeof VERTICAL_REACH)[number]>,
): void {
  const editor = legacyNormal(text);
  const base = new Editor(testTui(), theme);
  base.setText(text);
  clampNative(base);
  for (const item of [base, editor]) {
    item.addToHistory(history);
    item.render(width);
  }

  for (const key of keys) {
    const before = editor.getCursor();
    const previousText = editor.getText();
    base.handleInput(key === "k" ? "\u001B[A" : "\u001B[B");
    clampNative(base);
    editor.handleInput(key);
    assert.equal(editor.getText(), base.getText());
    assert.deepEqual(editor.getCursor(), base.getCursor());
    markVerticalReach(hit, before, editor.getCursor(), previousText, editor.getText(), history);
  }
}

function markVerticalReach(
  hit: Hit<(typeof VERTICAL_REACH)[number]>,
  before: { line: number; col: number },
  after: { line: number; col: number },
  previousText: string,
  text: string,
  history: string,
): void {
  if (
    previousText === text &&
    before.line === after.line &&
    before.col !== after.col &&
    text.includes("界")
  ) {
    hit("same-line wrap");
  }
  if (previousText !== history && text === history) {
    hit("history recall");
  }
  if (previousText === history && text !== history) {
    hit("draft restored");
  }
}

describe("native Pi navigation", () => {
  afterEach(resetKeyboard);

  test("vertical traces agree with native Pi wrapping and history", async () => {
    await reachRun(propertySettings(), VERTICAL_REACH, (tc, hit) => {
      const width = tc.draw(integers({ minValue: 8, maxValue: 20 }), "render width");
      const unit = tc.draw(sampledFrom(["a界 ", "é界 ", "界界"]), "wrapped unit");
      const history = tc.draw(
        textGen({ alphabet: "hist", minSize: 1, maxSize: 6 }),
        "history entry",
      );
      const tail = tc.draw(arrays(sampledFrom(["j", "k"]), { maxSize: 10 }), "extra motions");
      assertVertical(unit.repeat(width), width, history, ["k", ...tail], hit);
      assertVertical("draft", width, history, ["k", "k", "j", ...tail], hit);
    });
  });
});

const REBINDS = [
  { command: "x", binding: "tui.editor.deleteCharForward", expected: "ab" },
  { command: "D", binding: "tui.editor.deleteToLineEnd", expected: "ab" },
  { command: "cc", binding: "tui.editor.deleteToLineEnd", expected: "" },
];

function checkBindingIsolation(
  rebind: (typeof REBINDS)[number],
  prefix: string,
  throws: boolean,
): void {
  const configured = new KeybindingsManager(TUI_KEYBINDINGS, { [rebind.binding]: "ctrl+x" });
  const previous = getKeybindings();
  setKeybindings(configured);
  try {
    const editor = legacyNormal("abc");
    const genuine = "\u0018";
    const received: Array<string> = [];
    editor.onExtensionShortcut = (key) => {
      received.push(key);

      return key !== genuine;
    };
    const failure = new Error("onChange failed");
    editor.onChange = () => {
      if (throws) {
        throw failure;
      }
    };
    const command = () => {
      for (const key of rebind.command) {
        editor.handleInput(key);
      }
    };
    if (throws) {
      assert.throws(command, (error: unknown) => error === failure);
    } else {
      command();
    }
    assert.deepEqual(received, []);
    assert.equal(getKeybindings(), configured);
    assert.equal(editor.getText(), rebind.expected);
    checkGenuineBinding(configured, genuine, prefix);
  } finally {
    setKeybindings(previous);
  }
}

function checkGenuineBinding(
  configured: KeybindingsManager,
  genuine: string,
  prefix: string,
): void {
  const editor = legacyNormal("abcd");
  editor.handleInput("0");
  const base = new CustomEditor(testTui(), theme, testKeybindings());
  base.setText("abcd");
  base.handleInput("\u0001");
  const received: Array<string> = [];
  editor.onExtensionShortcut = (key) => {
    received.push(key);

    return false;
  };
  for (const key of prefix) {
    editor.handleInput(key);
  }
  editor.handleInput(genuine);
  assert.deepEqual(received, []);
  assert.equal(editor.getText(), "abcd");
  editor.handleInput(genuine);
  base.handleInput(genuine);
  assert.deepEqual(received, [genuine]);
  assert.equal(editor.getText(), base.getText());
  assert.equal(getKeybindings(), configured);
}

describe("native Pi keybindings", () => {
  afterEach(resetKeyboard);

  test("synthetic steps isolate rebound keys even when onChange throws", () => {
    assertHegel(propertySettings(), (tc) => {
      const rebind = tc.draw(sampledFrom(REBINDS), "rebind");
      const prefix = tc.draw(sampledFrom(PREFIXES), "pending");
      const throws = tc.draw(sampledFrom([true, false]), "onChange throws");
      checkBindingIsolation(rebind, prefix, throws);
    });
  });
});
