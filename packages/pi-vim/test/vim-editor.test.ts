import type { CustomEditor } from "@earendil-works/pi-coding-agent";
import { setKittyProtocolActive } from "@earendil-works/pi-tui";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  createEditor,
  installedEditorFactory,
  KEYBOARDS,
  kittyPress,
  resetKeyboard,
} from "./vim-harness";

function xtermPress(modifier: number, codePoint: number): string {
  return `\u001B[27;${modifier};${codePoint}~`;
}

function expectLabel(editor: CustomEditor, label: string): void {
  expect(editor.render(60).at(-1)?.endsWith(` ${label} `)).toBe(true);
}

function legacyNormalMode(text: string): CustomEditor {
  const editor = createEditor();
  editor.setText(text);
  editor.handleInput("\u001B");

  return editor;
}

describe.each(KEYBOARDS)("vimEditor with a $name keyboard", (keyboard) => {
  afterEach(resetKeyboard);

  function typeKeys(editor: CustomEditor, keys: string): void {
    for (const key of keys) {
      editor.handleInput(keyboard.press(key));
    }
  }

  function normalMode(text: string, keys = ""): CustomEditor {
    setKittyProtocolActive(keyboard.kittyProtocol);
    const editor = createEditor();
    editor.setText(text);
    editor.handleInput(keyboard.escape);
    typeKeys(editor, keys);

    return editor;
  }

  test.each([
    { text: "one two", keys: "b", cursor: { line: 0, col: 4 } },
    { text: "one   two\n  three", keys: "k0w", cursor: { line: 0, col: 6 } },
  ])("moves with $keys in $text", ({ text, keys, cursor }) => {
    expect(normalMode(text, keys).getCursor()).toStrictEqual(cursor);
  });

  test.each([
    { keys: "aX", text: "ab", expected: "abX" },
    { keys: "IX", text: "ab", expected: "Xab" },
    { keys: "kaX", text: "\nab", expected: "X\nab" },
    { keys: "otwo", text: "one", expected: "one\ntwo" },
    { keys: "Oone", text: "two", expected: "one\ntwo" },
  ])("enters Insert mode with $keys", ({ keys, text, expected }) => {
    const editor = normalMode(text, keys);

    expect(editor.getText()).toBe(expected);
    expectLabel(editor, "INSERT");
  });

  test("keeps l on an empty line within the line", () => {
    expect(normalMode("\nabc", "kl").getCursor()).toStrictEqual({ line: 0, col: 0 });
  });

  test("leaves the text alone for whitespace", () => {
    const editor = normalMode("\n one", " ");

    expect(editor.getText()).toBe("\n one");
    expectLabel(editor, "NORMAL");
  });

  test.each([{ keys: "hhhdiw", text: "one.two", expected: "onetwo" }])(
    "edits with $keys in $text",
    ({ keys, text, expected }) => {
      const editor = normalMode(text, keys);

      expect(editor.getText()).toBe(expected);
      expectLabel(editor, "NORMAL");
    },
  );
});

describe("vimEditor pending keys", () => {
  test("an unknown second key cancels the command without running on its own", () => {
    const editor = legacyNormalMode("one");
    editor.handleInput("d");
    editor.handleInput("x");

    expect(editor.getText()).toBe("one");
    expectLabel(editor, "NORMAL");
  });
});

describe("vimEditor inside Pi", () => {
  afterEach(resetKeyboard);

  test("does not install an editor outside TUI mode", () => {
    expect(installedEditorFactory("rpc")).toBeUndefined();
  });

  test("passes control keys to Pi and keeps the cursor on a character", () => {
    const editor = legacyNormalMode("one\ntwo");

    editor.handleInput("\u001B[A");
    expect(editor.getCursor()).toStrictEqual({ line: 0, col: 2 });
    editor.handleInput("\u0005");
    expect(editor.getCursor()).toStrictEqual({ line: 0, col: 2 });
  });

  test("ignores pasted or multi-character printable input in Normal mode", () => {
    const editor = legacyNormalMode("one");

    editor.handleInput("dd");
    editor.handleInput("constructor");

    expect(editor.getText()).toBe("one");
    expectLabel(editor, "NORMAL");
  });

  test("owns xterm modifyOtherKeys printable input in Normal mode", () => {
    const editor = legacyNormalMode("one two");

    editor.handleInput(xtermPress(1, 48));
    editor.handleInput(xtermPress(1, 119));
    expect(editor.getCursor()).toStrictEqual({ line: 0, col: 4 });
    editor.handleInput(xtermPress(2, 36));
    expect(editor.getCursor()).toStrictEqual({ line: 0, col: 6 });
    editor.handleInput(xtermPress(1, 113));
    expect(editor.getText()).toBe("one two");
    expectLabel(editor, "NORMAL");
  });

  test("passes invalid or modified xterm encodings to Pi as control input", () => {
    const editor = legacyNormalMode("one");
    const claimed: Array<string> = [];
    editor.onExtensionShortcut = (data) => {
      claimed.push(data);

      return true;
    };

    const inputs = [
      "\u001B[27;3;113~",
      "\u001B[27;5;113~",
      "\u001B[27;1;31~",
      "\u001B[27;1;127~",
      "\u001B[27;1;55296~",
      "\u001B[27;1;1114112~",
      "\u001B[27;1;0113~",
    ];

    for (const input of inputs) {
      editor.handleInput(input);
    }

    expect(claimed).toStrictEqual(inputs);
    expect(editor.getText()).toBe("one");
    expectLabel(editor, "NORMAL");
  });

  test("closes an open autocomplete list when escape leaves Insert mode", async () => {
    const provider: AutocompleteProvider = {
      getSuggestions: async () => ({
        items: [
          { value: "/model", label: "model" },
          { value: "/mode", label: "mode" },
        ],
        prefix: "/",
      }),
      applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
    };

    const editor = createEditor();
    editor.setAutocompleteProvider(provider);
    editor.handleInput("/");
    await vi.waitFor(() => {
      expect(editor.isShowingAutocomplete()).toBe(true);
    });
    expect(editor.render(60).at(-1)?.endsWith(" INSERT ")).toBe(false);

    editor.handleInput("\u001B");

    expect(editor.isShowingAutocomplete()).toBe(false);
    expectLabel(editor, "NORMAL");
  });

  test("Kitty Ctrl+[ closes autocomplete and enters Normal mode without shortcuts", async () => {
    setKittyProtocolActive(true);

    const provider: AutocompleteProvider = {
      getSuggestions: async () => ({
        items: [{ value: "/model", label: "model" }],
        prefix: "/",
      }),
      applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
    };

    const editor = createEditor();
    const claimed: Array<string> = [];
    editor.setAutocompleteProvider(provider);
    editor.handleInput(kittyPress("/"));
    await vi.waitFor(() => {
      expect(editor.isShowingAutocomplete()).toBe(true);
    });
    editor.onExtensionShortcut = (data) => {
      claimed.push(data);

      return true;
    };

    editor.handleInput("\u001B[91;5u");

    expect(editor.isShowingAutocomplete()).toBe(false);
    expectLabel(editor, "NORMAL");
    expect(claimed).toStrictEqual([]);
  });

  test("leaves a border unchanged when it is too narrow for the mode label", () => {
    const editor = createEditor();

    expect(editor.render(7).at(-1)).toBe("─".repeat(7));
    expect(editor.render(8).at(-1)).toBe(" INSERT ");
  });
});
