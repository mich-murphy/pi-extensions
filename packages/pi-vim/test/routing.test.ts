import { readFileSync } from "node:fs";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import {
  CombinedAutocompleteProvider,
  getKeybindings,
  setKeybindings,
} from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import { KeybindingsManager } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import vimMode from "../index.ts";
import type { EditorFactory, VimCommandContext, VimRegistration } from "../index.ts";
import {
  border,
  editorArgs,
  esc,
  expectState,
  key,
  normal,
  place,
  protocols,
  up,
  vimEditor,
} from "./support/editor.ts";
import type { Protocol, State } from "./support/editor.ts";

type Entry = ReturnType<VimCommandContext["sessionManager"]["getEntries"]>[number];

function choice(
  enabled: unknown,
  sessionId = "session-a",
  version = 1,
  customType = "pi-vim-toggle",
): Entry {
  return {
    type: "custom",
    customType,
    data: { version, enabled, sessionId },
    id: "saved",
    parentId: null,
    timestamp: "2025-01-01T00:00:00.000Z",
  };
}

function host(mode: VimCommandContext["mode"] = "tui", entries: Array<Entry> = []) {
  let advertised: EditorFactory | undefined;
  let active = new CustomEditor(...editorArgs());
  let afterPublish: (() => void) | undefined;
  const setEditorComponent = vi.fn<VimCommandContext["ui"]["setEditorComponent"]>((factory) => {
    advertised = factory;
    afterPublish?.();
    active = factory?.(...editorArgs()) ?? new CustomEditor(...editorArgs());
  });
  const notify = vi.fn<VimCommandContext["ui"]["notify"]>();
  const appendEntry = vi.fn<VimRegistration["appendEntry"]>((customType, data) => {
    entries.push({
      type: "custom",
      customType,
      data,
      id: String(entries.length),
      parentId: entries.at(-1)?.id ?? null,
      timestamp: "2025-01-01T00:00:00.000Z",
    });
  });
  const on = vi.fn<VimRegistration["on"]>();
  const registerCommand = vi.fn<VimRegistration["registerCommand"]>();
  vimMode({ on, registerCommand, appendEntry });
  const start = on.mock.calls[0]?.[1];
  const command = registerCommand.mock.calls[0]?.[1];
  if (!start || !command) {
    throw new Error("Missing Vim startup or command handler");
  }
  const ctx: VimCommandContext = {
    mode,
    ui: { setEditorComponent, getEditorComponent: () => advertised, notify },
    sessionManager: { getEntries: () => entries, getSessionId: () => "session-a" },
  };
  return {
    on,
    registerCommand,
    notify,
    appendEntry,
    setEditorComponent,
    command,
    start: () => {
      start({ type: "session_start", reason: "startup" }, ctx);
    },
    run: async (args: string) => command.handler(args, ctx),
    factory: () => advertised,
    editor: () => active,
    failNextSwitch: () => {
      afterPublish = () => {
        afterPublish = undefined;
        throw new Error("switch failed");
      };
    },
  };
}

const onNotice = ["Vim is on for this session.", "info"];
const offNotice = ["Vim is off for this session.", "info"];
const usage = ["Usage: /vim [on|off]", "warning"];

function expectVim(h: ReturnType<typeof host>) {
  expect(h.factory()).toBeTypeOf("function");
  expect(h.editor()).toBeInstanceOf(CustomEditor);
  expectState(h.editor(), ["", 0, 0, " INSERT "]);
}

function expectPi(h: ReturnType<typeof host>) {
  expect(h.factory()).toBeUndefined();
  expect(h.editor().constructor).toBe(CustomEditor);
}

const foreign: EditorFactory = (...args) => new CustomEditor(...args);

function neededFactory(factory: EditorFactory | undefined): EditorFactory {
  if (!factory) {
    throw new Error("Missing startup editor");
  }
  return factory;
}

describe("Vim session registration and command", () => {
  test("Pi discovers the entry point and startup installs one Insert editor in the terminal", () => {
    expect(
      JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")),
    ).toMatchObject({ pi: { extensions: ["./index.ts"] } });
    const h = host();
    expect(h.on.mock.calls.map(([event]) => event)).toStrictEqual(["session_start"]);
    expect(h.registerCommand.mock.calls.map(([name]) => name)).toStrictEqual(["vim"]);
    expect(h.setEditorComponent).not.toHaveBeenCalled();
    h.start();
    expect(h.setEditorComponent.mock.calls).toStrictEqual([[h.factory()]]);
    expectVim(h);
  });

  test.each(["tui", "rpc"] as const)(
    "pre-start off records the choice without installing in %s",
    async (mode) => {
      const h = host(mode);
      await h.run("off");
      h.start();
      expect(h.setEditorComponent).not.toHaveBeenCalled();
      expect(h.notify.mock.calls).toStrictEqual([offNotice]);
      expect(h.appendEntry.mock.calls).toStrictEqual([
        ["pi-vim-toggle", { version: 1, enabled: false, sessionId: "session-a" }],
      ]);
    },
  );

  test("enabled RPC startup and commands never set an editor", async () => {
    const h = host("rpc");
    h.start();
    await h.run("on");
    expect(h.setEditorComponent).not.toHaveBeenCalled();
  });

  test("empty and whitespace toggles save off then on and reopening installs Vim", async () => {
    const entries: Array<Entry> = [];
    const h = host("tui", entries);
    h.start();
    const vim = h.factory();
    await h.run("");
    expect(h.factory()).toBeUndefined();
    await h.run("  ");
    expectVim(h);
    expect(h.setEditorComponent.mock.calls).toStrictEqual([[vim], [undefined], [vim]]);
    expect(h.notify.mock.calls).toStrictEqual([offNotice, onNotice]);
    expect(entries).toStrictEqual([
      {
        type: "custom",
        customType: "pi-vim-toggle",
        id: "0",
        parentId: null,
        timestamp: "2025-01-01T00:00:00.000Z",
        data: { version: 1, enabled: false, sessionId: "session-a" },
      },
      {
        type: "custom",
        customType: "pi-vim-toggle",
        id: "1",
        parentId: "0",
        timestamp: "2025-01-01T00:00:00.000Z",
        data: { version: 1, enabled: true, sessionId: "session-a" },
      },
    ]);
    const reopened = host("tui", [...entries]);
    reopened.start();
    expect(reopened.setEditorComponent.mock.calls).toStrictEqual([[vim]]);
    expectVim(reopened);
  });

  test("repeating a choice acknowledges it without rebuilding the editor", async () => {
    const h = host();
    h.start();
    const vim = h.factory();
    await h.run(" on \t");
    await h.run("off");
    await h.run("off");
    expect(h.setEditorComponent.mock.calls).toStrictEqual([[vim], [undefined]]);
    expect(h.notify.mock.calls).toStrictEqual([onNotice, offNotice, offNotice]);
  });

  test.each(["maybe", "ON", "on off"])(
    "rejects argument %j without changing the startup choice",
    async (arg) => {
      const h = host();
      await h.run(arg);
      expect(h.setEditorComponent).not.toHaveBeenCalled();
      expect(h.appendEntry).not.toHaveBeenCalled();
      h.start();
      expect(h.setEditorComponent).toHaveBeenCalledTimes(1);
      expectVim(h);
      expect(h.notify.mock.calls).toStrictEqual([usage]);
    },
  );

  test.each([
    ["", ["on", "off"]],
    ["o", ["on", "off"]],
    ["of", ["off"]],
    ["on", ["on"]],
    ["off", ["off"]],
    ["x", []],
  ] as const)("completes %j in command order", (prefix, words) => {
    expect(host().command.getArgumentCompletions(prefix)).toStrictEqual(
      words.map((word) => ({ label: word, value: word })),
    );
  });

  test("on replaces a foreign factory but off only removes the actual Vim factory", async () => {
    const h = host();
    h.start();
    const vim = neededFactory(h.factory());
    h.setEditorComponent(foreign);
    await h.run("on");
    expect(h.factory()).toBe(vim);
    h.setEditorComponent(foreign);
    await h.run("off");
    expect(h.factory()).toBe(foreign);
    const wrapper: EditorFactory = (...args) => vim(...args);
    h.setEditorComponent(wrapper);
    await h.run("off");
    expect(h.factory()).toBe(wrapper);
    await h.run("on");
    await h.run("off");
    expect(h.setEditorComponent.mock.calls).toStrictEqual([
      [vim],
      [foreign],
      [vim],
      [foreign],
      [wrapper],
      [vim],
      [undefined],
    ]);
  });

  test("repeating on finishes an advertised switch that failed before activating Vim", async () => {
    const h = host();
    await h.run("off");
    const old = h.editor();
    h.failNextSwitch();
    await expect(h.run("on")).rejects.toThrow("switch failed");
    const vim = h.factory();
    expect(vim).toBeTypeOf("function");
    expect(h.editor()).toBe(old);
    await h.run("on");
    expectVim(h);
    const finished = h.editor();
    await h.run("on");
    expect(h.editor()).toBe(finished);
    expect(h.setEditorComponent.mock.calls).toStrictEqual([[vim], [vim]]);
  });

  test("a failed off switch saves nothing and reopening restores the last saved editor before retry", async () => {
    const entries: Array<Entry> = [];
    const h = host("tui", entries);
    h.start();
    await h.run("on");
    const vim = h.factory();
    const activeVim = h.editor();
    h.failNextSwitch();
    await expect(h.run("off")).rejects.toThrow("switch failed");
    expect(h.factory()).toBeUndefined();
    expect(h.editor()).toBe(activeVim);
    expect(h.appendEntry.mock.calls).toStrictEqual([
      ["pi-vim-toggle", { version: 1, enabled: true, sessionId: "session-a" }],
    ]);
    expect(entries).toStrictEqual([
      {
        type: "custom",
        customType: "pi-vim-toggle",
        id: "0",
        parentId: null,
        timestamp: "2025-01-01T00:00:00.000Z",
        data: { version: 1, enabled: true, sessionId: "session-a" },
      },
    ]);
    const reopened = host("tui", [...entries]);
    reopened.start();
    expect(reopened.setEditorComponent.mock.calls).toStrictEqual([[vim]]);
    expectVim(reopened);

    await h.run("off");
    const finished = h.editor();
    expect(finished.constructor).toBe(CustomEditor);
    await h.run("off");
    expect(h.editor()).toBe(finished);
    expect(h.setEditorComponent.mock.calls).toStrictEqual([[vim], [undefined], [undefined]]);
  });

  test("retrying a half-finished off switch leaves another extension's replacement installed", async () => {
    const h = host();
    h.start();
    const vim = h.factory();
    const old = h.editor();
    h.failNextSwitch();
    await expect(h.run("off")).rejects.toThrow("switch failed");
    expect(h.factory()).toBeUndefined();
    expect(h.editor()).toBe(old);
    h.setEditorComponent(foreign);
    const replacement = h.editor();
    await h.run("off");
    expect(h.factory()).toBe(foreign);
    expect(h.editor()).toBe(replacement);
    expect(h.setEditorComponent.mock.calls).toStrictEqual([[vim], [undefined], [foreign]]);
    expect(h.notify.mock.calls).toStrictEqual([offNotice]);
  });

  test("a freshly registered extension loads the session's last saved choice", async () => {
    const entries = [choice(true)];
    const first = host("tui", entries);
    first.start();
    await first.run("off");
    entries.push(
      choice(true, "session-b"),
      choice(true, "session-a", 2),
      choice("true"),
      choice(true, "session-a", 1, "other-toggle"),
    );
    const reopened = host("tui", entries);
    reopened.start();
    expect(reopened.setEditorComponent).not.toHaveBeenCalled();
    await reopened.run("");
    expectVim(reopened);
    expect(reopened.notify.mock.calls).toStrictEqual([onNotice]);
  });

  test("a command before startup toggles from the saved choice", async () => {
    const h = host("tui", [choice(false)]);
    await h.run("");
    expectVim(h);
    expect(h.notify.mock.calls).toStrictEqual([onNotice]);
  });

  test("a copied choice alone does not turn Vim off in this session", () => {
    const h = host("tui", [choice(false, "session-b")]);
    h.start();
    expectVim(h);
  });

  test.each([
    {
      action: "off",
      saved: true,
      notice:
        "Vim is off for this session. Saving it failed, so it lasts only until this session is reloaded or reopened.",
      runtime: expectPi,
      reopened: expectVim,
      startInstalls: 1,
      toggleNotice: onNotice,
    },
    {
      action: "on",
      saved: false,
      notice:
        "Vim is on for this session. Saving it failed, so it lasts only until this session is reloaded or reopened.",
      runtime: expectVim,
      reopened: expectPi,
      startInstalls: 0,
      toggleNotice: offNotice,
    },
  ])("a failed save for /vim $action changes only the running editor", async (row) => {
    const entries = [choice(row.saved)];
    const h = host("tui", entries);
    h.start();
    row.reopened(h);
    h.appendEntry.mockImplementationOnce(() => {
      throw new Error("save failed");
    });
    await h.run(row.action);
    row.runtime(h);
    expect(h.appendEntry.mock.calls).toStrictEqual([
      ["pi-vim-toggle", { version: 1, enabled: !row.saved, sessionId: "session-a" }],
    ]);
    expect(h.notify.mock.calls).toStrictEqual([[row.notice, "warning"]]);
    expect(entries).toStrictEqual([choice(row.saved)]);
    const reopened = host("tui", [...entries]);
    reopened.start();
    expect(reopened.setEditorComponent).toHaveBeenCalledTimes(row.startInstalls);
    row.reopened(reopened);
    await h.run("");
    row.reopened(h);
    expect(h.notify.mock.calls.at(-1)).toStrictEqual(row.toggleNotice);
  });
});

const insert = " INSERT ";
const xterm = (modifier: number, code: number) => `\u001b[27;${modifier};${code}~`;
const ctrlC = "\u0003";

const pendingCases = (["c", "d", "ci", "di"] as const).flatMap((prefix) =>
  ["x", "3", "Esc", "Ctrl+[", "dd 界", "Enter", ctrlC].map((cancel) => ({ prefix, cancel })),
);

const inert = [
  " ",
  "dd",
  "constructor",
  "dd 界",
  "dd dd",
  "dd 🦊",
  "dd w",
  "q",
  "🦊",
  ".",
  "v",
  '"',
  "p",
  "/",
  ..."123456789".split(""),
];

function requireCall<T>(call: T | undefined): T {
  if (call === undefined) {
    throw new Error("Autocomplete did not request suggestions");
  }
  return call;
}

function resolveInput(
  special: Map<string, string>,
  input: string,
  encode: (input: string) => string,
) {
  return special.get(input) ?? encode(input);
}

describe.each(protocols)("%s input", (protocol) => {
  const press = (input: string) => key(protocol, input);
  const ctrlBracket = protocol === "kitty" ? "\u001b[91;5u" : esc;

  test("Insert types, modal Escape backs up one grapheme, idle Escape reaches Pi unchanged", () => {
    const editor = vimEditor();
    const shortcut = vi.fn<(input: string) => boolean>(() => false);
    editor.onExtensionShortcut = shortcut;
    expectState(editor, ["", 0, 0, insert]);
    editor.handleInput(press("h"));
    expectState(editor, ["h", 0, 1, insert]);
    editor.handleInput(press("i"));
    expectState(editor, ["hi", 0, 2, insert]);
    expect(shortcut.mock.calls).toStrictEqual([[press("h")], [press("i")]]);
    editor.setText("a👩‍💻");
    expectState(editor, ["a👩‍💻", 0, 6, insert]);
    shortcut.mockReset().mockReturnValue(true);
    editor.handleInput(press(esc));
    expectState(editor, ["a👩‍💻", 0, 1]);
    expect(shortcut).not.toHaveBeenCalled();
    editor.handleInput(press(esc));
    expect(shortcut.mock.calls).toStrictEqual([[press(esc)]]);
    expectState(editor, ["a👩‍💻", 0, 1]);
  });

  test.each([
    ["ab", 0, 0, "Ctrl+["],
    ["a\nb", 1, 0, "Esc"],
  ] as const)(
    "Escape at the start of %j row %i column %i (%s) never crosses a line",
    (text, line, col, chord) => {
      const editor = vimEditor();
      place(editor, text, line, col);
      const shortcut = vi.fn<(input: string) => boolean>(() => true);
      editor.onExtensionShortcut = shortcut;
      editor.handleInput({ Esc: press(esc), "Ctrl+[": ctrlBracket }[chord]);
      expectState(editor, [text, line, col]);
      expect(shortcut).not.toHaveBeenCalled();
    },
  );

  test("Escape closes the slash menu without offering the chord or synthetic keys to Pi", async () => {
    vi.useFakeTimers();
    try {
      const editor = vimEditor();
      const provider = new CombinedAutocompleteProvider(
        [{ name: "model" }, { name: "mode" }],
        process.cwd(),
      );
      const getSuggestions = vi.spyOn(provider, "getSuggestions");
      const applyCompletion = vi.spyOn(provider, "applyCompletion");
      editor.setAutocompleteProvider(provider);
      editor.handleInput(press("/"));
      await vi.runAllTimersAsync();
      expect(getSuggestions).toHaveBeenCalledTimes(1);
      const [lines, line, col, options] = requireCall(getSuggestions.mock.calls[0]);
      expect([lines, line, col]).toStrictEqual([["/"], 0, 1]);
      expect(options.signal).toBeInstanceOf(AbortSignal);
      expect(options.force).toBe(false);
      expect(editor.isShowingAutocomplete()).toBe(true);
      const rendered = editor.render(60).join("\n");
      expect(rendered).toContain("model");
      expect(rendered).toContain("mode");
      expect(rendered).not.toMatch(/ INSERT | NORMAL /u);
      expect(editor.getText()).toBe("/");
      expect(editor.getCursor()).toStrictEqual({ line: 0, col: 1 });
      const shortcut = vi.fn<(input: string) => boolean>(() => true);
      editor.onExtensionShortcut = shortcut;
      editor.handleInput(ctrlBracket);
      expect(editor.isShowingAutocomplete()).toBe(false);
      expectState(editor, ["/", 0, 0]);
      expect(shortcut).not.toHaveBeenCalled();
      expect(applyCompletion).not.toHaveBeenCalled();
      editor.handleInput(press("x"));
      expectState(editor, ["", 0, 0]);
      expect(shortcut).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test.each(pendingCases)(
    "pending $prefix cancels on $cancel without running the key",
    ({ prefix, cancel }) => {
      const editor = normal(protocol, ["ab", 0, 1]);
      const shortcut = vi.fn<(input: string) => boolean>(() => false);
      const submit = vi.fn<(text: string) => void>();
      editor.onExtensionShortcut = shortcut;
      editor.onSubmit = submit;
      let typed = "";
      for (const input of prefix) {
        typed += input;
        editor.handleInput(press(input));
        expectState(editor, ["ab", 0, 1, ` NORMAL ${typed} `]);
      }
      const special = new Map([
        ["Esc", press(esc)],
        ["Ctrl+[", ctrlBracket],
        ["Enter", press("\r")],
      ]);
      editor.handleInput(resolveInput(special, cancel, press));
      expectState(editor, ["ab", 0, 1]);
      expect(shortcut).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
    },
  );

  test.each([
    ["one", 2, ["dd", "constructor"]],
    ["ab", 1, ["dd 界"]],
  ] as const)(
    "atomic input in %j at column %i is never reparsed as commands",
    (text, col, inputs) => {
      const editor = normal(protocol, [text, 0, col]);
      const shortcut = vi.fn<(input: string) => boolean>(() => true);
      editor.onExtensionShortcut = shortcut;
      for (const input of inputs) {
        editor.handleInput(input);
        expectState(editor, [text, 0, col]);
      }
      expect(shortcut).not.toHaveBeenCalled();
    },
  );

  test("a complete bracketed paste reaches Pi and inserts without submitting", () => {
    const editor = normal(protocol, ["ab", 0, 1]);
    const shortcut = vi.fn<(input: string) => boolean>(() => false);
    const submit = vi.fn<(text: string) => void>();
    editor.onExtensionShortcut = shortcut;
    editor.onSubmit = submit;
    editor.handleInput("dd 界\nw");
    expectState(editor, ["ab", 0, 1]);
    expect(shortcut).not.toHaveBeenCalled();
    const paste = "\u001b[200~dd 界\nw\u001b[201~";
    editor.handleInput(paste);
    expectState(editor, ["add 界\nwb", 1, 1]);
    expect(shortcut.mock.calls).toStrictEqual([[paste]]);
    expect(submit).not.toHaveBeenCalled();
  });

  test("unknown printables and atomic text are consumed without dispatch; digits do not count", () => {
    const editor = normal(protocol, ["\n one", 1, 3]);
    const shortcut = vi.fn<(input: string) => boolean>(() => true);
    editor.onExtensionShortcut = shortcut;
    for (const event of inert) {
      editor.handleInput(press(event));
      expectState(editor, ["\n one", 1, 3]);
    }
    expect(shortcut).not.toHaveBeenCalled();
    const counted = normal(protocol, ["abc", 0, 0]);
    counted.handleInput(press("3"));
    expectState(counted, ["abc", 0, 0]);
    counted.handleInput(press("x"));
    expectState(counted, ["bc", 0, 0]);
  });
});

describe("Vim rendering and Pi controls", () => {
  test.each([
    ["", insert],
    [esc, " NORMAL "],
    [`${esc}d`, " NORMAL d "],
    [`${esc}c`, " NORMAL c "],
    [`${esc}di`, " NORMAL di "],
    [`${esc}ci`, " NORMAL ci "],
  ] as const)("bottom border fits the exact %j label threshold", (keys, label) => {
    const editor = vimEditor();
    for (const input of keys) {
      editor.handleInput(input);
    }
    const width = label.length;
    expect(border(editor, width - 1)).toBe("─".repeat(width - 1));
    expect(border(editor, width)).toBe(label);
    expect(border(editor, width + 1)).toBe(`─${label}`);
    editor.borderColor = (text) => `\u001b[35m${text}\u001b[39m`;
    const themedLabel = `\u001b[35m${label}\u001b[39m`;
    expect(editor.render(width).at(-1)).toBe(themedLabel);
    expect(
      editor
        .render(width + 1)
        .at(-1)
        ?.endsWith(themedLabel),
    ).toBe(true);
    expectState(editor, ["", 0, 0, label]);
  });

  test("the Pi interrupt handler clears a Bash draft and the next letter inserts", () => {
    const editor = vimEditor();
    const interrupt = vi.fn<() => void>(() => {
      editor.setText("");
    });
    editor.onEscape = interrupt;
    editor.setText("!echo draft");
    editor.handleInput(esc);
    expectState(editor, ["!echo draft", 0, 10]);
    expect(interrupt).not.toHaveBeenCalled();
    editor.handleInput(esc);
    expect(interrupt).toHaveBeenCalledExactlyOnceWith();
    expectState(editor, ["", 0, 0, insert]);
    editor.handleInput("z");
    expectState(editor, ["z", 0, 1, insert]);
  });

  test("idle Normal forwards Kitty Ctrl+[ and legacy Escape byte for byte exactly once", () => {
    const editor = normal("legacy", ["a👩‍💻", 0, 1]);
    const shortcut = vi.fn<(input: string) => boolean>(() => true);
    editor.onExtensionShortcut = shortcut;
    editor.handleInput("\u001b[91;5u");
    expect(shortcut.mock.calls).toStrictEqual([["\u001b[91;5u"]]);
    expectState(editor, ["a👩‍💻", 0, 1]);
    editor.handleInput("\u001b");
    expect(shortcut.mock.calls).toStrictEqual([["\u001b[91;5u"], ["\u001b"]]);
    expectState(editor, ["a👩‍💻", 0, 1]);
  });

  test("valid modifyOtherKeys commands move the cursor and unknown printables stay in Vim", () => {
    const editor = normal("legacy", ["one two", 0, 6]);
    const shortcut = vi.fn<(input: string) => boolean>(() => true);
    editor.onExtensionShortcut = shortcut;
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

  test("invalid or modified modifyOtherKeys payloads reach Pi once and unchanged", () => {
    const editor = normal("legacy", ["one", 0, 2]);
    const shortcut = vi.fn<(input: string) => boolean>(() => true);
    editor.onExtensionShortcut = shortcut;
    const events = [
      xterm(3, 113),
      xterm(5, 113),
      xterm(5, 128_512),
      xterm(6, 128_512),
      xterm(1, 31),
      xterm(1, 127),
      xterm(1, 55_296),
      "\u001b[27;1;8205~",
      xterm(1, 1_114_112),
      "\u001b[27;1;0113~",
      xterm(1, 0),
      xterm(1, 9_007_199_254_740_992),
    ];
    for (const input of events) {
      editor.handleInput(input);
      expectState(editor, ["one", 0, 2]);
    }
    expect(shortcut.mock.calls).toStrictEqual(events.map((input) => [input]));
  });

  test("Pi handles real navigation and line end is clamped to the last grapheme", () => {
    const editor = normal("legacy", ["one\ntwo", 1, 2]);
    const shortcut = vi.fn<(input: string) => boolean>(() => false);
    editor.onExtensionShortcut = shortcut;
    editor.handleInput(up);
    expectState(editor, ["one\ntwo", 0, 2]);
    editor.handleInput("\u0005");
    expectState(editor, ["one\ntwo", 0, 2]);
    expect(shortcut.mock.calls).toStrictEqual([[up], ["\u0005"]]);
    const wide = normal("legacy", ["a👩‍💻", 0, 0]);
    wide.handleInput("\u0005");
    expectState(wide, ["a👩‍💻", 0, 1]);
  });

  const clearCases: ReadonlyArray<readonly [string, State, State]> = [
    ["a nonempty draft", ["abc", 0, 2], ["", 0, 0, insert]],
    ["two empty lines", ["\n", 1, 0], ["", 0, 0, insert]],
    ["an already empty buffer", ["", 0, 0], ["", 0, 0]],
    ["a replacement with two empty lines", ["abc", 0, 2], ["\n", 1, 0]],
  ];

  test.each(clearCases)(
    "Pi's clear binding handles %s with the right mode",
    (_title, start, result) => {
      const editor = normal("legacy", start);
      const action = vi.fn<() => void>(() => {
        editor.setText(result[0]);
      });
      const shortcut = vi.fn<(input: string) => boolean>(() => false);
      editor.onAction("app.clear", action);
      editor.onExtensionShortcut = shortcut;
      editor.handleInput(ctrlC);
      expectState(editor, result);
      expect(action).toHaveBeenCalledExactlyOnceWith();
      expect(shortcut.mock.calls).toStrictEqual([[ctrlC]]);
    },
  );
});

const I = " INSERT ";
const ctrlX = "\u0018";
const draft = " a\n界 ";
const submitCases = [
  {
    title: "accepted multiline draft",
    start: [draft, 1, 1],
    blocked: false,
    prefix: "",
    after: ["", 0, 0, I],
    delivery: ["a\n界"],
    typed: ["Z", 0, 1, I],
  },
  {
    title: "blocked idle draft",
    start: [draft, 1, 1],
    blocked: true,
    prefix: "",
    after: [draft, 1, 1],
    delivery: [],
    typed: [draft, 1, 1],
  },
  ...["c", "d", "ci", "di"].flatMap((prefix) =>
    [false, true].map(
      (blocked) =>
        ({
          title: `pending ${prefix} blocked=${blocked}`,
          start: [draft, 1, 1],
          blocked,
          prefix,
          after: [draft, 1, 1],
          delivery: [],
          typed: [draft, 1, 1],
        }) as const,
    ),
  ),
  {
    title: "spaces-only draft clears into Insert",
    start: ["   ", 0, 2],
    blocked: false,
    prefix: "",
    after: ["", 0, 0, I],
    delivery: [""],
    typed: ["Z", 0, 1, I],
  },
  {
    title: "accepted empty editor callback",
    start: ["", 0, 0],
    blocked: false,
    prefix: "",
    after: ["", 0, 0],
    delivery: [""],
    typed: ["", 0, 0],
  },
  {
    title: "blocked empty editor callback",
    start: ["", 0, 0],
    blocked: true,
    prefix: "",
    after: ["", 0, 0],
    delivery: [],
    typed: ["", 0, 0],
  },
] as const;

function prefixKeys(
  editor: CustomEditor,
  protocol: Protocol,
  prefix: string,
  [text, line, col]: State,
) {
  let pending = "";
  for (const input of prefix) {
    pending += input;
    editor.handleInput(key(protocol, input));
    expectState(editor, [text, line, col, ` NORMAL ${pending} `]);
  }
}

describe.each(protocols)("%s submission", (protocol) => {
  test.each(submitCases)(
    "Enter routes exactly once when allowed: $title",
    ({ start, blocked, prefix, after, delivery, typed }) => {
      const editor = normal(protocol, start);
      const onSubmit = vi.fn<(text: string) => void>();
      editor.onSubmit = onSubmit;
      editor.disableSubmit = blocked;
      prefixKeys(editor, protocol, prefix, start);
      editor.handleInput(key(protocol, "\r"));
      expectState(editor, after);
      expect(onSubmit.mock.calls).toStrictEqual(delivery.map((text) => [text]));
      editor.handleInput(key(protocol, "Z"));
      expectState(editor, typed);
      expect(onSubmit.mock.calls).toStrictEqual(delivery.map((text) => [text]));
    },
  );
});

const operations = [
  {
    command: "x",
    action: "tui.editor.deleteCharForward",
    prior: "",
    result: ["ab", 0, 1],
    userResult: ["bcd", 0, 0],
  },
  {
    command: "D",
    action: "tui.editor.deleteToLineEnd",
    prior: "",
    result: ["ab", 0, 1],
    userResult: ["", 0, 0, I],
  },
  {
    command: "c",
    action: "tui.editor.deleteToLineEnd",
    prior: "c",
    result: ["", 0, 0, I],
    userResult: ["", 0, 0, I],
  },
] as const;

const remaps = operations.flatMap((operation) =>
  ["c", "d", "ci", "di"].flatMap((prefix) =>
    (["returns", "throws"] as const).map((callback) => ({
      ...operation,
      prefix,
      callback,
      name: operation.prior + operation.command,
    })),
  ),
);

function handleAndCapture(editor: CustomEditor, input: string): Error | undefined {
  try {
    editor.handleInput(input);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error("Non-Error thrown", { cause: error });
  }
}

const onChangeBehavior = {
  returns: () => undefined,
  throws: (fault: Error) => {
    throw fault;
  },
};

const normalCompletion = {
  returns: (editor: CustomEditor, result: State) => {
    expectState(editor, result);
  },
  throws: (editor: CustomEditor, result: State) => {
    expect(editor.getText()).toBe(result[0]);
  },
};

describe("Pi binding isolation", () => {
  test("dd propagates a partial edit error, restores remaps, and accepts input after Escape", () => {
    const original = getKeybindings();
    const configured = new KeybindingsManager({ "tui.editor.deleteCharForward": "ctrl+x" });
    setKeybindings(configured);
    try {
      const editor = normal("legacy", ["abc\nlast", 0, 2], vimEditor(configured));
      const fault = new Error("onChange failed during dd");
      const onChange = vi.fn<(text: string) => void>();
      onChange.mockImplementationOnce(() => {
        throw fault;
      });
      editor.onChange = onChange;
      prefixKeys(editor, "legacy", "d", ["abc\nlast", 0, 2]);
      expect(handleAndCapture(editor, "d")).toBe(fault);
      expect(onChange.mock.calls).toStrictEqual([["\nlast"]]);
      expect(editor.getText()).toBe("\nlast");
      expect(getKeybindings()).toBe(configured);

      editor.handleInput(esc);
      expectState(editor, ["\nlast", 0, 0]);
      const shortcut = vi.fn<(input: string) => boolean>(() => false);
      editor.onExtensionShortcut = shortcut;
      editor.handleInput(ctrlX);
      expect(shortcut.mock.calls).toStrictEqual([[ctrlX]]);
      expectState(editor, ["last", 0, 0]);
      expect(onChange.mock.calls).toStrictEqual([["\nlast"], ["last"]]);
    } finally {
      setKeybindings(original);
    }
  });

  test.each(["d", "c"])(
    "Repeating %s when a change handler throws leaves no pending command",
    (operator) => {
      const editor = normal("legacy", ["abc", 0, 2]);
      const fault = new Error("onChange failed");
      editor.onChange = vi.fn<(text: string) => void>().mockImplementationOnce(() => {
        throw fault;
      });
      editor.handleInput(operator);
      expect(handleAndCapture(editor, operator)).toBe(fault);
      expectState(editor, ["", 0, 0]);
      editor.handleInput("a");
      editor.handleInput("z");
      expectState(editor, ["z", 0, 1, insert]);
    },
  );

  test.each(remaps)(
    "$name bypasses Pi remaps and shortcuts when onChange $callback; real Ctrl+X cancels $prefix then dispatches",
    ({ command, action, prior, result, userResult, prefix, callback }) => {
      const original = getKeybindings();
      const configured = new KeybindingsManager({ [action]: "ctrl+x", "app.clear": "ctrl+k" });
      setKeybindings(configured);
      try {
        const editor = normal("legacy", ["abc", 0, 2], vimEditor(configured));
        prefixKeys(editor, "legacy", prior, ["abc", 0, 2]);
        const shortcut = vi.fn<(input: string) => boolean>(() => false);
        const app = vi.fn<() => void>();
        const fault = new Error("onChange failed");
        const onChange = vi.fn<(text: string) => void>(() => {
          onChangeBehavior[callback](fault);
        });
        editor.onAction("app.clear", app);
        editor.onExtensionShortcut = shortcut;
        editor.onChange = onChange;
        const expectedError = { returns: undefined, throws: fault };
        expect(handleAndCapture(editor, command)).toBe(expectedError[callback]);
        normalCompletion[callback](editor, result);
        expect(onChange.mock.calls).toStrictEqual([[result[0]]]);
        expect(shortcut).not.toHaveBeenCalled();
        expect(app).not.toHaveBeenCalled();
        expect(getKeybindings()).toBe(configured);

        const fresh = normal("legacy", ["abcd", 0, 0], vimEditor(configured));
        const userShortcut = vi.fn<(input: string) => boolean>(() => false);
        fresh.onExtensionShortcut = userShortcut;
        prefixKeys(fresh, "legacy", prefix, ["abcd", 0, 0]);
        fresh.handleInput(ctrlX);
        expectState(fresh, ["abcd", 0, 0]);
        expect(userShortcut).not.toHaveBeenCalled();
        fresh.handleInput(ctrlX);
        expectState(fresh, userResult);
        expect(userShortcut.mock.calls).toStrictEqual([[ctrlX]]);
        const native = new CustomEditor(...editorArgs(configured));
        place(native, "abcd", 0, 0);
        native.handleInput(ctrlX);
        expect(fresh.getText()).toBe(native.getText());
        expect(fresh.getCursor()).toStrictEqual(native.getCursor());
      } finally {
        setKeybindings(original);
      }
    },
  );
});
