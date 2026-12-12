import assert from "node:assert/strict";
import { setKittyProtocolActive } from "@earendil-works/pi-tui";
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
import { createEditor, KEYBOARDS, resetKeyboard } from "./vim-harness";
import type { Keyboard } from "./vim-harness";
import {
  checkBorder,
  checkBounds,
  checkEscape,
  checkOracles,
  escapeInput,
  ESCAPES,
  INERT,
  INSERT,
  legacyNormal,
  nextLabel,
  NORMAL,
  PREFIXES,
  rowText,
  SEGMENTER,
  send,
  sendTraceInput,
  snapshot,
  trackUndo,
} from "./vim-oracles";
import type { Snapshot, TraceInput, UndoModel } from "./vim-oracles";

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
const REACH_TOKENS = ["ciw", "raw"];
const REACH_CLUSTERS = ["👩‍💻", "e\u0301"];

const tokenGen = oneOf(sampledFrom(TOKENS), sampledFrom(EDIT_TOKENS), sampledFrom(REACH_TOKENS));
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

const charGen = oneOf(
  sampledFrom(ALPHABET),
  sampledFrom(["😀", "é", " ", "a"]),
  sampledFrom(REACH_CLUSTERS),
);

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
    const next = nextLabel(label, token, before);
    assert.equal(after.label, next, `mode after ${token}`);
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

const WITNESS_INPUT: TraceInput = {
  prefix: "ci",
  delta: 0,
  atomic: "dd 界",
  xtermModifier: 1,
};

const WITNESS_TRACES: ReadonlyArray<{
  readonly reach: TraceReach;
  readonly lines: ReadonlyArray<ReadonlyArray<string>>;
  readonly tokens: ReadonlyArray<string>;
}> = [
  { reach: "cluster x", lines: [["a", "👩‍💻"]], tokens: ["x"] },
  { reach: "nonfirst cc", lines: [["a"], ["b"]], tokens: ["cc", "ESC"] },
  { reach: "in-word ciw", lines: [["a", "b", "c"]], tokens: ["ciw", "ESC"] },
  { reach: "atomic input", lines: [["a", "b"]], tokens: ["raw"] },
  { reach: "two-key cancel", lines: [["a", "b"]], tokens: ["cancel"] },
];

function replayWitnesses(keyboard: Keyboard, hit: Hit<TraceReach>): void {
  for (const witness of WITNESS_TRACES) {
    const seen = new Set<TraceReach>();
    assertTrace(keyboard, witness.lines, witness.tokens, WITNESS_INPUT, (label) => {
      seen.add(label);
      hit(label);
    });
    assert.ok(seen.has(witness.reach), `witness trace reaches ${witness.reach}`);
  }
}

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
        replayWitnesses(keyboard, hit);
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

describe("documented Vim behavior", () => {
  afterEach(resetKeyboard);

  test.each(["", " "])("ciw is a full no-op on blank text %j", (text) => {
    const editor = legacyNormal(text);
    const before = snapshot(editor);
    editor.handleInput("c");
    editor.handleInput("i");
    editor.handleInput("w");
    assert.deepEqual(snapshot(editor), before);
  });

  test.each(["a", "a\n"])("one u restores the text deleted by dd for %j", (text) => {
    const editor = legacyNormal(text);
    editor.handleInput("d");
    editor.handleInput("d");
    assert.notEqual(editor.getText(), text);
    editor.handleInput("u");
    assert.equal(editor.getText(), text);
  });
});
