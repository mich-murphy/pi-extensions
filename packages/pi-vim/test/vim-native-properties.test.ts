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
import { arrays, integers, sampledFrom, text as textGen } from "@hegeldev/hegel/generators";
import { afterEach, describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import { testKeybindings, testTui } from "../../../test-support/pi-tui";
import { createEditor, KEYBOARDS, resetKeyboard, theme } from "./vim-harness";
import type { Keyboard } from "./vim-harness";
import {
  INSERT,
  lastCol,
  legacyNormal,
  NORMAL,
  PREFIXES,
  send,
  sendPrefix,
  snapshot,
} from "./vim-oracles";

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
