import assert from "node:assert/strict";
import type { CustomEditor } from "@earendil-works/pi-coding-agent";
import { Editor } from "@earendil-works/pi-tui";
import { testTui } from "../../../test-support/pi-tui";
import { createEditor, theme } from "./vim-harness";
import type { Keyboard } from "./vim-harness";

const MOTIONS = new Set(["h", "j", "k", "l", "0", "$", "w", "b"]);
const INSERT_COMMANDS = new Set(["i", "a", "I", "A", "o", "O", "C", "cc", "cw", "ciw"]);
const WORD_EDITS = new Set(["dw", "cw", "diw", "ciw"]);
export const PREFIXES = ["c", "d", "ci", "di"];
export const INSERT = " INSERT ";
export const NORMAL = " NORMAL ";
export const SEGMENTER = new Intl.Segmenter();
const HORIZONTAL = new Set(["h", "l", "0", "$"]);
const OPEN = new Set(["o", "O"]);
const INSERT_POSITION = new Set(["i", "a", "I", "A"]);
export const ESCAPES = new Set(["ESC", "CTRL_BRACKET"]);
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

export type Snapshot = {
  readonly text: string;
  readonly lines: ReadonlyArray<string>;
  readonly line: number;
  readonly col: number;
  readonly label: string;
};

export function snapshot(editor: CustomEditor): Snapshot {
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

export function send(editor: CustomEditor, keyboard: Keyboard, token: string): void {
  if (ESCAPES.has(token)) {
    editor.handleInput(escapeInput(keyboard, token));

    return;
  }

  const keys = /^(?:[cd][cdw]|[cd]iw)$/u.test(token) ? token.split("") : [token];

  for (const key of keys) {
    editor.handleInput(key.startsWith("\u001B") ? key : keyboard.press(key));
  }
}

export function escapeInput(keyboard: Keyboard, token: string): string {
  return token === "CTRL_BRACKET" && keyboard.kittyProtocol ? "\u001B[91;5u" : keyboard.escape;
}

export function sendPrefix(editor: CustomEditor, keyboard: Keyboard, prefix: string): void {
  for (const key of prefix) {
    send(editor, keyboard, key);
  }
}

export function checkBorder(editor: CustomEditor, label: string, delta: number): void {
  const width = label.length + delta;
  const border = editor.render(width).at(-1) ?? "";
  if (delta < 0) {
    assert.doesNotMatch(border, / (?:NORMAL|INSERT)/u);
  } else {
    assert.ok(border.endsWith(label), `width ${width} must fit ${label}`);
  }
}

export type TraceInput = {
  readonly prefix: string;
  readonly delta: number;
  readonly atomic: string;
  readonly xtermModifier: number;
};

export function sendTraceInput(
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

export function checkBounds(after: Snapshot): void {
  assert.ok(!LONE_SURROGATE.test(after.text), "lone surrogate");

  if (after.label.includes("NORMAL")) {
    assert.ok(after.line < after.lines.length, "line in range");
    const length = after.lines[after.line]?.length ?? 0;
    assert.ok(after.col <= Math.max(0, length - 1), `col ${after.col} within ${length}`);
  }
}

export const rowText = (before: Snapshot): string => before.lines[before.line] ?? "";
const graphemes = (text: string): Array<Intl.SegmentData> => [...SEGMENTER.segment(text)];
export const lastCol = (text: string): number => graphemes(text).at(-1)?.index ?? 0;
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

export function checkEscape(label: string, before: Snapshot, after: Snapshot): void {
  assert.equal(after.text, before.text);
  checkPosition(
    after,
    before.line,
    label === INSERT ? previousCol(rowText(before), before.col) : before.col,
  );
}

export function checkOracles(
  label: string,
  token: string,
  before: Snapshot,
  after: Snapshot,
): void {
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

export const INERT = new Set([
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

export function nextLabel(label: string, token: string): string {
  if (ESCAPES.has(token)) {
    return NORMAL;
  }

  if (label === INSERT || INSERT_COMMANDS.has(token)) {
    return INSERT;
  }

  return NORMAL;
}

export function assertLabel(after: Snapshot, label: string, token: string, before: Snapshot): void {
  const knownBlankCiw = token === "ciw" && isBlankAt(rowText(before), before.col);
  if (!knownBlankCiw) {
    assert.equal(after.label, label, `mode after ${token}`);
  }
}

export type UndoModel = {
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

export function trackUndo(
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

export function legacyNormal(text: string): CustomEditor {
  const editor = createEditor();
  editor.setText(text);
  editor.handleInput("\u001B");

  return editor;
}
