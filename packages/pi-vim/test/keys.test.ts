import { describe, expect, test, vi } from "vitest";
import { expectState, normal } from "./support/editor.ts";
import type { State } from "./support/editor.ts";

const xterm = (modifier: number, code: number) => `\u001b[27;${modifier};${code}~`;
const capsLock = 64;
const numLock = 128;

function watched(start: State, handled: boolean) {
  const editor = normal("legacy", start);
  const shortcut = vi.fn<(input: string) => boolean>(() => handled);
  editor.onExtensionShortcut = shortcut;
  return { editor, shortcut };
}

describe("Normal mode key decoding", () => {
  test("valid modifyOtherKeys commands move the cursor and unknown printables stay in Vim", () => {
    const { editor, shortcut } = watched(["one two", 0, 6], true);
    for (const [input, col] of [
      [xterm(1, 48), 0],
      [xterm(1, 119), 4],
      [xterm(2, 36), 6],
      [xterm(1, 113), 6],
      [xterm(1, 128_512), 6],
      [xterm(2, 128_512), 6],
      [xterm(1, 32), 6],
    ] as const) {
      editor.handleInput(input);
      expectState(editor, ["one two", 0, col]);
      expect(shortcut).not.toHaveBeenCalled();
    }
  });

  test.each([
    ["Caps Lock", capsLock],
    ["Num Lock", numLock],
  ])("commands still run with %s on and never type into the draft", (_name, lock) => {
    const { editor, shortcut } = watched(["one two", 0, 6], false);
    for (const [input, col] of [
      [xterm(1 + lock, 48), 0],
      [xterm(1 + lock, 119), 4],
      [xterm(2 + lock, 36), 6],
      [xterm(1 + lock, 113), 6],
    ] as const) {
      editor.handleInput(input);
      expectState(editor, ["one two", 0, col]);
    }
    expect(shortcut).not.toHaveBeenCalled();
  });

  test("a joiner or unpaired surrogate never types into the draft", () => {
    const { editor, shortcut } = watched(["one", 0, 2], false);
    for (const input of [xterm(1, 8205), xterm(1, 55_296)]) {
      editor.handleInput(input);
      expectState(editor, ["one", 0, 2]);
    }
    expect(shortcut).not.toHaveBeenCalled();
  });

  test("control codes and modified modifyOtherKeys payloads reach Pi once and unchanged", () => {
    const { editor, shortcut } = watched(["one", 0, 2], true);
    const events = [
      xterm(3, 113),
      xterm(5, 113),
      xterm(5, 128_512),
      xterm(6, 128_512),
      xterm(1, 31),
      xterm(1, 127),
      xterm(1, 1_114_112),
      xterm(1, 0),
      xterm(1, 9_007_199_254_740_992),
    ];
    for (const input of events) {
      editor.handleInput(input);
      expectState(editor, ["one", 0, 2]);
    }
    expect(shortcut.mock.calls).toStrictEqual(events.map((input) => [input]));
  });

  test("Backspace reaches Pi, which deletes the character before the cursor", () => {
    const { editor, shortcut } = watched(["ab", 0, 1], false);
    editor.handleInput("\u007f");
    expectState(editor, ["b", 0, 0]);
    expect(shortcut.mock.calls).toStrictEqual([["\u007f"]]);
  });

  test("w on a blank stops when an unfinished paste keeps the cursor from moving", () => {
    const { editor } = watched(["a  b", 0, 1], false);
    editor.handleInput("\u001b[200~");
    editor.handleInput("w");
    expectState(editor, ["a  b", 0, 1]);
  });
});
