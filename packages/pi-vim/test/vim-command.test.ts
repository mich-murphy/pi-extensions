import { CustomEditor, SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { testKeybindings, testTui } from "../../../test-support/pi-tui";
import type { EditorFactory } from "../index";
import { loadVim, theme } from "./vim-harness";

const otherEditor: EditorFactory = (tui, colors, keys) => new CustomEditor(tui, colors, keys);

function expectVimEditor(factory: EditorFactory | undefined): void {
  expect(factory).toBeDefined();
  const editor = factory?.(testTui(), theme, testKeybindings());
  expect(editor).toBeInstanceOf(CustomEditor);
  expect(editor?.render(60).at(-1)?.endsWith(" INSERT ")).toBe(true);
}

describe("/vim", () => {
  test("toggles off then on with no argument", async () => {
    const session = loadVim("tui");
    session.startSession();

    await session.runCommand("");
    expect(session.editors.at(-1)).toBeUndefined();
    expect(session.notices.at(-1)).toStrictEqual({
      message: "Vim is off for this session.",
      type: "info",
    });

    await session.runCommand("  ");
    expectVimEditor(session.editors.at(-1));
    expect(session.notices.at(-1)).toStrictEqual({
      message: "Vim is on for this session.",
      type: "info",
    });
    expect(session.editors).toHaveLength(3);
  });

  test("leaves the editor alone when the setting doesn't change", async () => {
    const session = loadVim("tui");
    session.startSession();
    await session.runCommand("on");
    expect(session.editors).toHaveLength(1);
    await session.runCommand("off");
    await session.runCommand("off");
    expect(session.editors).toHaveLength(2);
    expect(session.notices.at(-1)?.message).toBe("Vim is off for this session.");
  });

  test("replaces another extension's editor when turned on, but never removes it", async () => {
    const session = loadVim("tui");
    session.startSession();
    session.installEditor(otherEditor);
    await session.runCommand("on");
    expectVimEditor(session.editors.at(-1));

    session.installEditor(otherEditor);
    await session.runCommand("off");
    expect(session.editors.at(-1)).toBe(otherEditor);
  });

  test.each([
    { choice: "on", before: "off", vim: true },
    { choice: "off", before: "on", vim: false },
  ])("/vim $choice again finishes a switch that failed", async ({ choice, before, vim }) => {
    const session = loadVim("tui");
    session.startSession();
    await session.runCommand(before);
    session.failNextSwitch();
    await expect(session.runCommand(choice)).rejects.toThrow("switch failed");
    await session.runCommand(choice);
    expect(session.activeEditor() !== undefined).toBe(vim);
  });

  test("a failed switch doesn't make /vim off remove another extension's editor", async () => {
    const session = loadVim("tui");
    session.startSession();
    session.failNextSwitch();
    await expect(session.runCommand("off")).rejects.toThrow("switch failed");
    session.installEditor(otherEditor);
    await session.runCommand("off");
    expect(session.activeEditor()).toBe(otherEditor);
  });

  test("warns about an invalid argument and keeps the current state", async () => {
    const session = loadVim("tui");

    await session.runCommand("maybe");

    expect(session.notices).toStrictEqual([{ message: "Usage: /vim [on|off]", type: "warning" }]);
    expect(session.editors).toStrictEqual([]);
    session.startSession();
    expectVimEditor(session.editors.at(-1));
  });

  test("keeps Pi's editor at session start while off", async () => {
    const session = loadVim("tui");
    await session.runCommand("off");

    session.startSession();

    expect(session.editors).toStrictEqual([]);
  });

  test("changes no editor outside TUI mode but still records the state", async () => {
    const session = loadVim("rpc");

    await session.runCommand("off");
    expect(session.editors).toStrictEqual([]);
    expect(session.notices.at(-1)?.message).toBe("Vim is off for this session.");

    session.startSession();
    expect(session.editors).toStrictEqual([]);
  });
});

describe("the saved /vim setting", () => {
  test("keeps off after the extension is registered again on the same session", async () => {
    const sessionManager = SessionManager.inMemory("/repo", { id: "session-a" });
    const first = loadVim("tui", sessionManager);
    first.startSession();
    await first.runCommand("off");

    const reloaded = loadVim("tui", sessionManager);
    reloaded.startSession();

    expect(reloaded.editors).toStrictEqual([]);
    await reloaded.runCommand("");
    expect(reloaded.notices.at(-1)?.message).toBe("Vim is on for this session.");
    expectVimEditor(reloaded.editors.at(-1));
  });
});
