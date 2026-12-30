import { describe, expect, test } from "vitest";
import { border, esc, expectState, key, normal, protocols } from "./support/editor.ts";
import type { Protocol, State } from "./support/editor.ts";

type Step = readonly [input: string, ...state: State];
type Scenario = readonly [title: string, start: State, ...steps: Array<Step>];

function play(protocol: Protocol, start: State, inputs: Array<string>, width = 60): Array<State> {
  const editor = normal(protocol, start);
  editor.onSubmit = (text) => {
    throw new Error(`Unexpected submit: ${JSON.stringify(text)}`);
  };
  editor.render(width);
  return inputs.map((input): State => {
    editor.handleInput(key(protocol, input));
    const text = editor.getText();
    const { line, col } = editor.getCursor();
    return [text, line, col, border(editor, width).replace(/^─*/u, "")];
  });
}

const I = " INSERT ";
const c = " NORMAL c ";
const d = " NORMAL d ";
const ci = " NORMAL ci ";
const di = " NORMAL di ";
const cases: Array<Scenario> = [
  [
    "ciw leaves a nonbreaking space alone and w skips it",
    ["a\u00a0bc", 0, 1],
    ["c", "a\u00a0bc", 0, 1, c],
    ["i", "a\u00a0bc", 0, 1, ci],
    ["w", "a\u00a0bc", 0, 1],
    ["w", "a\u00a0bc", 0, 2],
  ],
  ["x deletes one ZWJ grapheme and clamps to the previous one", ["a👩‍💻", 0, 1], ["x", "a", 0, 0]],
  [
    "x deletes a surrogate pair without touching surrounding text",
    ["a😀b", 0, 1],
    ["x", "ab", 0, 1],
  ],
  ["x removes a combining sequence as one grapheme", ["ae\u0301b", 0, 1], ["x", "ab", 0, 1]],
  ["x on an empty middle row does not eat its newline", ["a\n\nb", 1, 0], ["x", "a\n\nb", 1, 0]],
  [
    "x on the only character in a row leaves the row and its neighbor",
    ["x\nb", 0, 0],
    ["x", "\nb", 0, 0],
  ],
  [
    "D deletes only the current line suffix and clamps the cursor",
    ["one two\nlast", 0, 4],
    ["D", "one \nlast", 0, 3],
  ],
  [
    "C leaves an insertion slot at the suffix splice",
    ["one two\nlast", 0, 4],
    ["C", "one \nlast", 0, 4, I],
    ["!", "one !\nlast", 0, 5, I],
  ],
  ["D does not delete an empty first line", ["\nlast", 0, 0], ["D", "\nlast", 0, 0]],
  [
    "C enters Insert without deleting an empty first line",
    ["\nlast", 0, 0],
    ["C", "\nlast", 0, 0, I],
  ],
  [
    "dd on a nonfinal line lands at the start of its successor",
    ["one\ntwo", 0, 1],
    ["d", "one\ntwo", 0, 1, d],
    ["d", "two", 0, 0],
  ],
  [
    "dd removes exactly one blank middle row",
    ["one\n\nthree", 1, 0],
    ["d", "one\n\nthree", 1, 0, d],
    ["d", "one\nthree", 1, 0],
  ],
  [
    "dd clears the only nonempty line without changing mode",
    ["one", 0, 2],
    ["d", "one", 0, 2, d],
    ["d", "", 0, 0],
  ],
  ["dd in an empty buffer preserves its sole row", ["", 0, 0], ["d", "", 0, 0, d], ["d", "", 0, 0]],
  [
    "cc clears a nonfirst line but keeps its slot and starts Insert",
    ["a\nb", 1, 0],
    ["c", "a\nb", 1, 0, c],
    ["c", "a\n", 1, 0, I],
    [esc, "a\n", 1, 0],
  ],
  [
    "cc on a blank middle row starts Insert without removing the row",
    ["a\n\nb", 1, 0],
    ["c", "a\n\nb", 1, 0, c],
    ["c", "a\n\nb", 1, 0, I],
  ],
  [
    "dw preserves whitespace after the deleted word",
    ["one two", 0, 0],
    ["d", "one two", 0, 0, d],
    ["w", " two", 0, 0],
  ],
  [
    "dw deletes only the rest of a word from an interior position",
    ["one two", 0, 1],
    ["d", "one two", 0, 1, d],
    ["w", "o two", 0, 1],
  ],
  [
    "dw from a blank takes spaces and the next word on the same line",
    ["one  two", 0, 3],
    ["d", "one  two", 0, 3, d],
    ["w", "one", 0, 2],
  ],
  [
    "dw on trailing spaces does not join with the next row",
    ["one  \ntwo", 0, 3],
    ["d", "one  \ntwo", 0, 3, d],
    ["w", "one\ntwo", 0, 2],
  ],
  [
    "cw leaves the following blank and types into the splice",
    ["one two", 0, 0],
    ["c", "one two", 0, 0, c],
    ["w", " two", 0, 0, I],
    ["r", "r two", 0, 1, I],
    ["e", "re two", 0, 2, I],
    ["d", "red two", 0, 3, I],
  ],
  [
    "cw on an empty row enters Insert without joining",
    ["\ntwo", 0, 0],
    ["c", "\ntwo", 0, 0, c],
    ["w", "\ntwo", 0, 0, I],
  ],
  ["dw on an empty row is inert", ["\ntwo", 0, 0], ["d", "\ntwo", 0, 0, d], ["w", "\ntwo", 0, 0]],
  [
    "ciw changes the whole word from its final character",
    ["abc", 0, 2],
    ["c", "abc", 0, 2, c],
    ["i", "abc", 0, 2, ci],
    ["w", "", 0, 0, I],
    [esc, "", 0, 0],
  ],
  [
    "ciw enters Insert at the word start rather than clamping",
    ["one two", 0, 5],
    ["c", "one two", 0, 5, c],
    ["i", "one two", 0, 5, ci],
    ["w", "one ", 0, 4, I],
  ],
  [
    "diw treats a punctuation boundary as its own word",
    ["one.two", 0, 6],
    ["h", "one.two", 0, 5],
    ["h", "one.two", 0, 4],
    ["h", "one.two", 0, 3],
    ["d", "one.two", 0, 3, d],
    ["i", "one.two", 0, 3, di],
    ["w", "onetwo", 0, 3],
  ],
  [
    "diw removes the whole word, including characters before the cursor",
    ["one two", 0, 1],
    ["d", "one two", 0, 1, d],
    ["i", "one two", 0, 1, di],
    ["w", " two", 0, 0],
  ],
  [
    "ciw at an interior blank is a complete no-op",
    ["one  two", 0, 3],
    ["c", "one  two", 0, 3, c],
    ["i", "one  two", 0, 3, ci],
    ["w", "one  two", 0, 3],
  ],
  [
    "diw at a trailing blank does not join lines",
    ["one \ntwo", 0, 3],
    ["d", "one \ntwo", 0, 3, d],
    ["i", "one \ntwo", 0, 3, di],
    ["w", "one \ntwo", 0, 3],
  ],
  [
    "ciw in a fresh empty draft does not enter Insert",
    ["", 0, 0],
    ["c", "", 0, 0, c],
    ["i", "", 0, 0, ci],
    ["w", "", 0, 0],
  ],
  [
    "ciw on a single space does not enter Insert",
    [" ", 0, 0],
    ["c", " ", 0, 0, c],
    ["i", " ", 0, 0, ci],
    ["w", " ", 0, 0],
  ],
];

const undo: Array<Scenario> = [
  ["undo with no snapshot is inert", ["", 0, 0], ["u", "", 0, 0]],
  [
    "two character deletions undo in reverse order with their cursors",
    ["abc", 0, 2],
    ["x", "ab", 0, 1],
    ["x", "a", 0, 0],
    ["u", "ab", 0, 1],
    ["u", "abc", 0, 2],
  ],
  [
    "undoing dd on a nonempty last row restores the separator then the text and cursor",
    ["one\ntwo", 1, 2],
    ["d", "one\ntwo", 1, 2, d],
    ["d", "one", 0, 2],
    ["u", "one\n", 1, 0],
    ["u", "one\ntwo", 1, 0],
    ["u", "", 0, 0],
  ],
  [
    "undoing dd on a nonempty first row also restores the separator and row separately",
    ["one\ntwo", 0, 1],
    ["d", "one\ntwo", 0, 1, d],
    ["d", "two", 0, 0],
    ["u", "\ntwo", 0, 0],
    ["u", "one\ntwo", 0, 0],
  ],
  [
    "undoing dd on a blank last row takes one step",
    ["a\n", 1, 0],
    ["d", "a\n", 1, 0, d],
    ["d", "a", 0, 0],
    ["u", "a\n", 1, 0],
    ["u", "", 0, 0],
  ],
  [
    "undoing dd of the only row takes one step",
    ["a", 0, 0],
    ["d", "a", 0, 0, d],
    ["d", "", 0, 0],
    ["u", "a", 0, 0],
    ["u", "", 0, 0],
  ],
  [
    "undo groups adjacent typing but keeps the suffix change as a separate step",
    ["one two", 0, 4],
    ["C", "one ", 0, 4, I],
    ["Z", "one Z", 0, 5, I],
    ["Z", "one ZZ", 0, 6, I],
    [esc, "one ZZ", 0, 5],
    ["u", "one ", 0, 3],
    ["u", "one two", 0, 4],
  ],
  [
    "undoing cc restores its row from column zero",
    ["a\nbee", 1, 2],
    ["c", "a\nbee", 1, 2, c],
    ["c", "a\n", 1, 0, I],
    [esc, "a\n", 1, 0],
    ["u", "a\nbee", 1, 0],
  ],
  [
    "undoing ciw restores the word from its start",
    ["one two", 0, 5],
    ["c", "one two", 0, 5, c],
    ["i", "one two", 0, 5, ci],
    ["w", "one ", 0, 4, I],
    [esc, "one ", 0, 3],
    ["u", "one two", 0, 4],
  ],
  [
    "undoing diw restores the word from its start",
    ["one two", 0, 5],
    ["d", "one two", 0, 5, d],
    ["i", "one two", 0, 5, di],
    ["w", "one ", 0, 3],
    ["u", "one two", 0, 4],
  ],
  [
    "undoing open below restores the end of the original row",
    ["abc\ndef", 0, 0],
    ["o", "abc\n\ndef", 1, 0, I],
    [esc, "abc\n\ndef", 1, 0],
    ["u", "abc\ndef", 0, 2],
  ],
  [
    "undoing open above restores the start of the original row",
    ["abc\ndef", 1, 2],
    ["O", "abc\n\ndef", 1, 0, I],
    [esc, "abc\n\ndef", 1, 0],
    ["u", "abc\ndef", 1, 0],
  ],
];

describe.each(protocols)("%s editing", (protocol) => {
  test.each([...cases, ...undo].map(([title, start, ...steps]) => ({ title, start, steps })))(
    "$title",
    ({ start, steps }) => {
      expect(
        play(
          protocol,
          start,
          steps.map(([input]) => input),
        ),
      ).toStrictEqual(
        steps.map(([, text, line, col, label = " NORMAL "]) => [text, line, col, label]),
      );
    },
  );
});

const complex = "x\na👩‍💻b\ny";
const words = "one   two\n  three";
const motions: Array<Scenario> = [
  [
    "right stays on an empty first line",
    ["\nabc", 1, 2],
    ["k", "\nabc", 0, 0],
    ["l", "\nabc", 0, 0],
  ],
  ["left does not wrap at column zero", [complex, 1, 0], ["h", complex, 1, 0]],
  [
    "horizontal motions cross a single ZWJ cluster and stop at the line edge",
    [complex, 1, 1],
    ["l", complex, 1, 6],
    ["l", complex, 1, 6],
    ["h", complex, 1, 1],
    ["h", complex, 1, 0],
  ],
  [
    "absolute motions land at grapheme starts",
    ["a👩‍💻", 0, 0],
    ["$", "a👩‍💻", 0, 1],
    ["0", "a👩‍💻", 0, 0],
  ],
  [
    "horizontal motions keep combining marks attached",
    ["aé界", 0, 0],
    ["l", "aé界", 0, 1],
    ["l", "aé界", 0, 3],
    ["h", "aé界", 0, 1],
  ],
  ["backward word uses the current word's native start", ["one two", 0, 6], ["b", "one two", 0, 4]],
  [
    "forward word skips blanks after a native word step",
    [words, 1, 6],
    ["k", words, 0, 6],
    ["0", words, 0, 0],
    ["w", words, 0, 6],
  ],
  [
    "forward word from a blank stops at the next word",
    ["one   two", 0, 4],
    ["w", "one   two", 0, 6],
  ],
  [
    "forward word crosses blank lines and indentation",
    ["one\n\n  two", 0, 2],
    ["w", "one\n\n  two", 2, 2],
  ],
  [
    "forward word at exhaustion stays on the final empty line",
    ["a \n", 0, 0],
    ["w", "a \n", 1, 0],
    ["w", "a \n", 1, 0],
  ],
  [
    "backward word at column zero lands on the previous line's last grapheme",
    ["a👩‍💻\nz", 1, 0],
    ["b", "a👩‍💻\nz", 0, 1],
  ],
  ["backward word does not wrap at buffer start", ["one", 0, 0], ["b", "one", 0, 0]],
  [
    "insert starts before the selected character",
    ["ab", 0, 1],
    ["i", "ab", 0, 1, I],
    ["X", "aXb", 0, 2, I],
  ],
  [
    "append from the final grapheme uses the insertion slot",
    ["ab", 0, 1],
    ["a", "ab", 0, 2, I],
    ["X", "abX", 0, 3, I],
  ],
  ["append steps across the entire selected cluster", ["a👩‍💻b", 0, 1], ["a", "a👩‍💻b", 0, 6, I]],
  [
    "append on an empty line does not wrap",
    ["\nab", 1, 1],
    ["k", "\nab", 0, 0],
    ["a", "\nab", 0, 0, I],
    ["X", "X\nab", 0, 1, I],
  ],
  [
    "capital I inserts before the first character",
    ["ab", 0, 1],
    ["I", "ab", 0, 0, I],
    ["X", "Xab", 0, 1, I],
  ],
  [
    "capital A uses the insertion slot of the only line",
    ["ab", 0, 0],
    ["A", "ab", 0, 2, I],
    ["X", "abX", 0, 3, I],
  ],
  [
    "capital I inserts at column zero before indentation",
    [" ab", 0, 2],
    ["I", " ab", 0, 0, I],
    ["X", "X ab", 0, 1, I],
  ],
  [
    "capital A appends at the end of the current logical line",
    ["ab\ncd", 0, 0],
    ["A", "ab\ncd", 0, 2, I],
    ["X", "abX\ncd", 0, 3, I],
  ],
  [
    "open below inserts a single blank row ready to type in",
    ["one", 0, 2],
    ["o", "one\n", 1, 0, I],
    ["t", "one\nt", 1, 1, I],
    ["w", "one\ntw", 1, 2, I],
    ["o", "one\ntwo", 1, 3, I],
  ],
  [
    "open above places typing before the unchanged original row",
    ["two", 0, 2],
    ["O", "\ntwo", 0, 0, I],
    ["o", "o\ntwo", 0, 1, I],
    ["n", "on\ntwo", 0, 2, I],
    ["e", "one\ntwo", 0, 3, I],
  ],
  [
    "open above an interior row leaves both neighbors intact",
    ["one\nthree", 1, 4],
    ["O", "one\n\nthree", 1, 0, I],
  ],
  ["open below works in an empty buffer", ["", 0, 0], ["o", "\n", 1, 0, I]],
];

describe.each(protocols)("%s motions and placement", (protocol) => {
  test.each(motions.map(([title, start, ...steps]) => ({ title, start, steps })))(
    "$title",
    ({ start, steps }) => {
      expect(
        play(
          protocol,
          start,
          steps.map(([input]) => input),
        ),
      ).toStrictEqual(
        steps.map(([, text, line, col, label = " NORMAL "]) => [text, line, col, label]),
      );
    },
  );

  test("vertical motion follows wrapped screen rows within one logical line", () => {
    expect(play(protocol, ["a界a界a界", 0, 5], ["k", "j"], 8)).toStrictEqual([
      ["a界a界a界", 0, 0, " NORMAL "],
      ["a界a界a界", 0, 5, " NORMAL "],
    ]);
  });

  test("vertical motion recalls history then restores the draft", () => {
    const editor = normal(protocol, ["draft", 0, 4]);
    editor.setPaddingX(0);
    editor.addToHistory("hist");
    expectState(editor, ["draft", 0, 4], 20);
    editor.handleInput(key(protocol, "k"));
    expectState(editor, ["draft", 0, 0], 20);
    editor.handleInput(key(protocol, "k"));
    expectState(editor, ["hist", 0, 0], 20);
    editor.handleInput(key(protocol, "j"));
    expectState(editor, ["draft", 0, 0], 20);
    editor.handleInput(key(protocol, esc));
    expectState(editor, ["draft", 0, 0], 20);
  });
});
