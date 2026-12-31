import { stripVTControlCharacters } from "node:util";
import type { CustomEditor } from "@earendil-works/pi-coding-agent";
import type { EditorTheme } from "@earendil-works/pi-tui";
import { expect } from "vitest";
import { testKeybindings, testTui } from "../../../../test-support/pi-tui.ts";
import vimMode from "../../index.ts";
import type { EditorFactory } from "../../index.ts";

export const protocols = ["legacy", "kitty"] as const;
export type Protocol = (typeof protocols)[number];
export const esc = "\u001b";
export const left = "\u001b[D";
export const up = "\u001b[A";
export const down = "\u001b[B";
export const segmenter = new Intl.Segmenter();

const encoded = new Map([
  [esc, "\u001b[27u"],
  ["\r", "\u001b[13u"],
  ["\u0003", "\u001b[99;5u"],
  ["\u0001", "\u001b[97;5u"],
  ["\u0005", "\u001b[101;5u"],
  ["$", "\u001b[52:36;2u"],
  ["!", "\u001b[49:33;2u"],
]);

export function key(protocol: Protocol, input: string): string {
  if (protocol === "legacy") {
    return input;
  }
  const code = input.codePointAt(0);
  if (/^[A-Z]$/u.test(input)) {
    return `\u001b[${input.toLowerCase().codePointAt(0)}:${code};2u`;
  }
  return (
    encoded.get(input) ??
    (code !== undefined && code >= 32 && /^.$/su.test(input) ? `\u001b[${code}u` : input)
  );
}

const identity = (text: string) => text;
const theme: EditorTheme = {
  borderColor: identity,
  selectList: {
    selectedPrefix: identity,
    selectedText: identity,
    description: identity,
    scrollInfo: identity,
    noMatch: identity,
  },
};

export function editorArgs(keybindings = testKeybindings()): Parameters<EditorFactory> {
  return [testTui(), theme, keybindings];
}

function getFactory(): EditorFactory {
  let factory: EditorFactory | undefined;
  vimMode({
    on: (_name, start) => {
      start(
        { type: "session_start", reason: "startup" },
        {
          mode: "tui",
          sessionManager: { getEntries: () => [], getSessionId: () => "draft" },
          ui: {
            setEditorComponent: (value) => {
              factory = value;
            },
          },
        },
      );
    },
    registerCommand: () => undefined,
    appendEntry: () => undefined,
  });
  if (!factory) {
    throw new Error("Vim did not install its editor factory");
  }
  return factory;
}

export function vimEditor(keybindings = testKeybindings()): CustomEditor {
  return getFactory()(...editorArgs(keybindings));
}

export type State = readonly [text: string, line: number, col: number, label?: string | undefined];

export function border(editor: CustomEditor, width: number): string {
  return stripVTControlCharacters(editor.render(width).at(-1) ?? "");
}

export function expectState(
  editor: CustomEditor,
  [text, line, col, label = " NORMAL "]: State,
  width = 60,
): void {
  expect(editor.getText()).toBe(text);
  expect(editor.getCursor()).toStrictEqual({ line, col });
  expect(border(editor, width)).toMatch(new RegExp(`^─*${label}$`, "u"));
  expect(editor.getText()).toBe(text);
  expect(editor.getCursor()).toStrictEqual({ line, col });
}

export function place(editor: CustomEditor, text: string, line: number, col: number): void {
  const suffix = text.split("\n").slice(line).join("\n").slice(col);
  editor.setText(text);
  const moves = [...segmenter.segment(suffix)].length;
  for (let index = 0; index < moves; index++) {
    editor.handleInput(left);
  }
  expect(editor.getCursor()).toStrictEqual({ line, col });
}

export function normal(
  protocol: Protocol,
  [text, line, col]: State,
  editor = vimEditor(),
): CustomEditor {
  const row = text.split("\n")[line] ?? "";
  const size = segmenter.segment(row).containing(col)?.segment.length ?? 0;
  place(editor, text, line, col + size);
  editor.handleInput(key(protocol, esc));
  expectState(editor, [text, line, col]);
  return editor;
}
