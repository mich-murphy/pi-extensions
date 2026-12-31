import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { arrays, booleans, integers, just, oneOf, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import {
  assertHegel,
  propertySettings,
  propertyTimeout,
} from "../../../test-support/hegel-settings.ts";
import {
  down,
  editorArgs,
  esc,
  expectState,
  key,
  left,
  normal,
  place,
  protocols,
  segmenter,
  up,
  vimEditor,
} from "./support/editor.ts";
import type { Protocol, State } from "./support/editor.ts";

const settings = propertySettings(32);
const I = " INSERT ";
const right = "\u001b[C";
const startOfLine = "\u0001";
const endOfLine = "\u0005";
const nativeWord = { back: "\u001b[1;3D", forward: "\u001b[1;3C" };
const xtermWord = "\u001b[27;1;119~";
const xtermInert = "\u001b[27;2;128512~";
const xtermCtrl = "\u001b[27;5;128512~";
const atoms = ["dd 界", "dd dd", "dd 🦊", "dd w"];
const units = sampledFrom([
  ..."abcdefghijklmnopqrstuvwxyz .!".split(""),
  "😀",
  "é",
  "界",
  "e\u0301",
  "👩‍💻",
  " ",
  " ",
  "界",
  "👩‍💻",
]);
const lineInput = arrays(units, { maxSize: 12 }).map((values) => values.join(""));
const draftInput = arrays(oneOf(lineInput, just("")), { minSize: 1, maxSize: 6 });
const traces = sampledFrom([
  "x",
  "x x u u",
  "D",
  "d d u u",
  "d w",
  "d i w",
  "C Z Z Esc u u",
  "c c Z Z Esc u u",
  "c w Z Z Esc u u",
  "c i w Z Z Esc u u",
  "o Z Esc u",
  "O Z Esc u",
  "i Z Esc",
  "a Z Esc",
  "I Z Esc",
  "A Z Esc",
  "h",
  "l",
  "0",
  "$",
  "w",
  "b",
  "u",
  "Esc",
  "q",
  "Z",
  "Space",
  "🦊",
  "Left",
  "Right",
  "CtrlA",
  "CtrlE",
  "Atomic",
  "XtermWord",
  "XtermInert",
  "XtermCtrl",
  "3 w",
  "4 x",
  "7 d d",
  "c i 3",
  "d i Esc",
]);

type Snapshot = { text: string; row: number; col: number };
type Motion = "back" | "forward";

function boundary(line: string, col: number) {
  return segmenter.segment(line).containing(col);
}

function last(line: string) {
  return boundary(line, line.length - 1)?.index ?? 0;
}

function rowAt(text: string, row: number) {
  return text.split("\n")[row] ?? "";
}

function previous(line: string, col: number) {
  return boundary(line, col - 1)?.index ?? 0;
}

function next(line: string, col: number) {
  return col + (boundary(line, col)?.segment.length ?? 0);
}

function wordBoundary(native: CustomEditor, line: string, col: number, motion: Motion): number {
  place(native, line, 0, col);
  native.handleInput(nativeWord[motion]);
  return native.getCursor().col;
}

function nextNonblank(lines: Array<string>, row: number, col: number): [number, number] {
  for (const [index, line] of lines.entries()) {
    if (index < row) {
      continue;
    }
    for (const part of segmenter.segment(line)) {
      if ((index > row || part.index >= col) && /\S/u.test(part.segment)) {
        return [index, part.index];
      }
    }
  }
  return [lines.length - 1, last(lines.at(-1) ?? "")];
}

class DraftModel {
  private document: Snapshot;
  private readonly undo: Array<Snapshot>;
  private mode: "insert" | "normal" = "normal";
  private prefix = "";
  private typing = false;
  private readonly owned = new Set(["c", "d", "ci", "di"]);

  private readonly native: CustomEditor;

  constructor(text: string, row: number, col: number, native: CustomEditor) {
    this.native = native;
    this.document = { text, row, col };
    this.undo = text === "" ? [] : [{ text: "", row: 0, col: 0 }];
  }

  state(): State {
    const { text, row, col } = this.document;
    const normalLabel = this.prefix === "" ? " NORMAL " : ` NORMAL ${this.prefix} `;
    return [text, row, col, this.mode === "insert" ? I : normalLabel];
  }

  private move(row: number, col: number) {
    this.document = { ...this.document, row, col };
  }

  private change(text: string, row: number, col: number, save = true) {
    if (save && text !== this.document.text) {
      this.undo.push(this.document);
    }
    this.document = { text, row, col };
  }

  private splice(from: number, to: number, replacement = "", save = true) {
    const { text, row } = this.document;
    const lines = text.split("\n");
    const line = rowAt(text, row);
    lines[row] = line.slice(0, from) + replacement + line.slice(to);
    this.change(lines.join("\n"), row, from + replacement.length, save);
  }

  private deleteLine() {
    const { row } = this.document;
    const lines = this.document.text.split("\n");
    this.move(row, 0);
    this.splice(0, rowAt(this.document.text, row).length);
    if (lines.length === 1) {
      return;
    }
    lines.splice(row, 1);
    const successor = Math.min(row, lines.length - 1);
    const col = successor < row ? (lines[successor]?.length ?? 0) : 0;
    this.change(lines.join("\n"), successor, col);
  }

  private openLine(above: boolean) {
    const { text, row } = this.document;
    const lines = text.split("\n");
    this.move(row, above ? 0 : rowAt(text, row).length);
    const at = above ? row : row + 1;
    lines.splice(at, 0, "");
    this.change(lines.join("\n"), at, 0);
    this.mode = "insert";
  }

  private motionTarget(command: string): [number, number] | undefined {
    const { text, row, col } = this.document;
    const line = rowAt(text, row);
    switch (command) {
      case "h": {
        return [row, previous(line, col)];
      }
      case "l": {
        return [row, next(line, col)];
      }
      case "0":
      case "CtrlA": {
        return [row, 0];
      }
      case "$":
      case "CtrlE": {
        return [row, line.length];
      }
      case "Left": {
        return col === 0 && row > 0
          ? [row - 1, rowAt(text, row - 1).length]
          : [row, previous(line, col)];
      }
      case "Right": {
        return line.length === 0 && row < text.split("\n").length - 1
          ? [row + 1, 0]
          : [row, next(line, col)];
      }
      case "b": {
        return col === 0 && row > 0
          ? [row - 1, last(rowAt(text, row - 1))]
          : [row, wordBoundary(this.native, line, col, "back")];
      }
      case "w":
      case "XtermWord": {
        const start = /\S/u.test(line.slice(col, next(line, col)))
          ? wordBoundary(this.native, line, col, "forward")
          : col;
        return nextNonblank(text.split("\n"), row, start);
      }
      default: {
        return undefined;
      }
    }
  }

  private enterInsert(command: string): boolean {
    const { text, row, col } = this.document;
    const line = rowAt(text, row);
    switch (command) {
      case "i": {
        this.mode = "insert";
        return true;
      }
      case "a": {
        this.move(row, next(line, col));
        this.mode = "insert";
        return true;
      }
      case "I": {
        this.move(row, 0);
        this.mode = "insert";
        return true;
      }
      case "A": {
        this.move(row, line.length);
        this.mode = "insert";
        return true;
      }
      case "o":
      case "O": {
        this.openLine(command === "O");
        return true;
      }
      default: {
        return false;
      }
    }
  }

  private edit(command: string) {
    const { text, row, col } = this.document;
    const line = rowAt(text, row);
    switch (command) {
      case "x": {
        this.splice(col, next(line, col));
        break;
      }
      case "dd": {
        this.deleteLine();
        break;
      }
      case "cc": {
        this.move(row, 0);
        this.splice(0, line.length);
        this.mode = "insert";
        break;
      }
      case "D":
      case "C": {
        this.splice(col, line.length);
        this.mode = command === "C" ? "insert" : "normal";
        break;
      }
      case "dw":
      case "cw": {
        this.splice(col, wordBoundary(this.native, line, col, "forward"));
        this.mode = command === "cw" ? "insert" : "normal";
        break;
      }
      case "diw":
      case "ciw": {
        if (!/\S/u.test(line.slice(col, next(line, col)))) {
          break;
        }
        const end = wordBoundary(this.native, line, col, "forward");
        const begin = wordBoundary(this.native, line, end, "back");
        this.move(row, begin);
        this.splice(begin, wordBoundary(this.native, line, begin, "forward"));
        this.mode = command === "ciw" ? "insert" : "normal";
        break;
      }
      case "u": {
        this.document = this.undo.pop() ?? this.document;
        break;
      }
      default: {
        break;
      }
    }
  }

  input(token: string) {
    const { text, row, col } = this.document;
    if (this.mode === "insert") {
      if (token === "Esc") {
        this.move(row, previous(rowAt(text, row), col));
        this.mode = "normal";
        this.typing = false;
      } else if (token === "Z") {
        this.splice(col, col, "Z", !this.typing);
        this.typing = true;
      } else {
        throw new Error(`Unexpected generated Insert input: ${token}`);
      }
      return;
    }
    if (this.prefix !== "" && !/^.$/su.test(token)) {
      this.prefix = "";
      return;
    }
    const command = this.prefix + token;
    this.prefix = this.owned.has(command) ? command : "";
    const target = this.motionTarget(command);
    if (target !== undefined) {
      this.move(...target);
    } else if (!this.enterInsert(command)) {
      this.edit(command);
    }
    const after = this.document;
    if (this.mode === "normal") {
      this.move(after.row, Math.min(after.col, last(rowAt(after.text, after.row))));
    }
  }
}

function runTrace(
  protocol: Protocol,
  text: string,
  startUp: number,
  tokens: Array<string>,
  atomic: string,
) {
  const editor = vimEditor();
  const native = new CustomEditor(...editorArgs());
  editor.setText(text);
  native.setText(text);
  const initial = native.getCursor();
  expectState(editor, [text, initial.line, initial.col, I]);
  editor.handleInput(key(protocol, esc));
  clampNative(native);
  expectState(editor, stateOf(native));
  native.render(60);
  for (let index = 0; index < startUp; index++) {
    verticalStep(protocol, editor, native, "k", 60);
  }
  const { line, col } = native.getCursor();
  const model = new DraftModel(text, line, col, new CustomEditor(...editorArgs()));
  const events = new Map([
    ["Esc", esc],
    ["Space", " "],
    ["Left", left],
    ["Right", right],
    ["CtrlA", startOfLine],
    ["CtrlE", endOfLine],
    ["Atomic", atomic],
    ["XtermWord", xtermWord],
    ["XtermInert", xtermInert],
    ["XtermCtrl", xtermCtrl],
  ]);
  const observed: Array<string> = [];
  const delivered: Array<string> = [];
  editor.onExtensionShortcut = (data) => {
    observed.push(data);
    return false;
  };
  editor.onSubmit = (data) => delivered.push(data);
  for (const token of tokens) {
    const event = key(protocol, events.get(token) ?? token);
    const before = model.state()[3];
    const offered =
      before === I
        ? token === "Z"
        : before === " NORMAL " &&
          ["Esc", "Left", "Right", "CtrlA", "CtrlE", "XtermCtrl"].includes(token);
    model.input(token);
    editor.handleInput(event);
    expectState(editor, model.state());
    expect(editor.getText().isWellFormed()).toBe(true);
    expect(observed.splice(0)).toStrictEqual(offered ? [event] : []);
    expect(delivered).toStrictEqual([]);
  }
}

function stateOf(native: CustomEditor): State {
  const { line, col } = native.getCursor();
  return [native.getText(), line, col];
}

function clampNative(native: CustomEditor) {
  const [text, row, col] = stateOf(native);
  if (col > last(rowAt(text, row))) {
    native.handleInput(left);
  }
}

function verticalStep(
  protocol: Protocol,
  editor: CustomEditor,
  native: CustomEditor,
  motion: string,
  width: number,
) {
  editor.handleInput(key(protocol, motion));
  native.handleInput(motion === "k" ? up : down);
  clampNative(native);
  expectState(editor, stateOf(native), width);
  native.render(width);
}

function runVertical(
  protocol: Protocol,
  text: string,
  width: number,
  history: Array<string>,
  motions: Array<string>,
) {
  const line = rowAt(text, 0);
  const vim = normal(protocol, [text, 0, last(line)]);
  const native = new CustomEditor(...editorArgs());
  place(native, text, 0, last(line));
  for (const editor of [vim, native]) {
    editor.setPaddingX(0);
    for (const entry of history) {
      editor.addToHistory(entry);
    }
    editor.render(width);
  }
  for (const motion of motions) {
    verticalStep(protocol, vim, native, motion, width);
  }
}

describe("generated editor traces", () => {
  test(
    "mixed Unicode key traces agree with independent text splices, native word boundaries and undo snapshots",
    () => {
      assertHegel(settings, (tc) => {
        const draft = tc.draw(draftInput);
        const startUp = tc.draw(integers({ minValue: 0, maxValue: draft.length - 1 }));
        const trace = tc.draw(arrays(traces, { minSize: 1, maxSize: 14 }));
        const atomic = tc.draw(sampledFrom(atoms));
        for (const protocol of protocols) {
          runTrace(
            protocol,
            draft.join("\n"),
            startUp,
            ["c", "i", "3", "d", "i", "Esc", "Atomic", ...trace.flatMap((part) => part.split(" "))],
            atomic,
          );
        }
      });
    },
    propertyTimeout(2000, 32),
  );

  test(
    "dw from arbitrary space and word positions removes exactly through the word end",
    () => {
      assertHegel(settings, (tc) => {
        const row = tc
          .draw(arrays(sampledFrom(["a", "b", " "]), { minSize: 1, maxSize: 12 }))
          .join("");
        const col = tc.draw(integers({ minValue: 0, maxValue: row.length - 1 }));
        const remaining = row.slice(0, col) + row.slice(col).replace(/^ *[ab]*/u, "");
        const text = `${row}\nneighbor`;
        for (const protocol of protocols) {
          const editor = normal(protocol, [text, 0, col]);
          editor.handleInput(key(protocol, "d"));
          expectState(editor, [text, 0, col, " NORMAL d "]);
          editor.handleInput(key(protocol, "w"));
          expectState(editor, [
            `${remaining}\nneighbor`,
            0,
            Math.min(col, Math.max(0, remaining.length - 1)),
          ]);
        }
      });
    },
    propertyTimeout(2000, 32),
  );

  test(
    "wrapped and history vertical traces match Pi's native screen rows and draft recall",
    () => {
      assertHegel(settings, (tc) => {
        const width = tc.draw(integers({ minValue: 8, maxValue: 20 }));
        const unit = tc.draw(sampledFrom(["a界 ", "e\u0301界 ", "界界"]));
        const history = tc
          .draw(arrays(sampledFrom("hist".split("")), { minSize: 1, maxSize: 6 }))
          .join("");
        const motions = tc.draw(arrays(sampledFrom(["j", "k"]), { maxSize: 10 }));
        for (const protocol of protocols) {
          runVertical(protocol, unit.repeat(width), width, [], ["k", ...motions]);
          runVertical(protocol, "draft", width, [history], ["k", "k", "j", ...motions]);
        }
      });
    },
    propertyTimeout(2000, 32),
  );
});

function checkSubmit(protocol: Protocol, sample: string, prefix: string, blocked: boolean) {
  const trimmed = sample.trim();
  const text = sample === "" ? "" : ` ${sample} `;
  const row = text.split("\n").length - 1;
  const col = (text.split("\n").at(-1) ?? "").length;
  const start = [text, row, Math.max(0, col - 1)] as const;
  const editor = normal(protocol, start);
  editor.disableSubmit = blocked;
  const delivered: Array<string> = [];
  editor.onSubmit = (value) => delivered.push(value);
  let sequence = "";
  for (const char of prefix) {
    sequence += char;
    editor.handleInput(key(protocol, char));
    expectState(editor, [...start, ` NORMAL ${sequence} `]);
  }
  const accepted = !blocked && prefix === "";
  const acceptedDraft = accepted && text !== "";
  const afterEnter: State = acceptedDraft ? ["", 0, 0, " INSERT "] : start;
  editor.handleInput(key(protocol, "\r"));
  expectState(editor, afterEnter);
  expect(delivered).toStrictEqual(accepted ? [trimmed] : []);
  editor.handleInput(key(protocol, "Z"));
  expectState(editor, acceptedDraft ? ["Z", 0, 1, " INSERT "] : afterEnter);
  expect(delivered).toStrictEqual(accepted ? [trimmed] : []);
}

describe("submission across varied drafts", () => {
  test(
    "Enter delivers only the trimmed accepted draft and the next key types only in Insert",
    () => {
      assertHegel(propertySettings(24), (tc) => {
        const sample = tc
          .draw(arrays(sampledFrom(["a", "b", " ", "界", "\n"]), { maxSize: 20 }))
          .join("");
        const prefix = tc.draw(sampledFrom(["", "c", "d", "ci", "di"]));
        const blocked = tc.draw(booleans());
        for (const protocol of protocols) {
          checkSubmit(protocol, sample, prefix, blocked);
        }
      });
    },
    propertyTimeout(2000, 24),
  );
});
