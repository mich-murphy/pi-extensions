import { getEventListeners } from "node:events";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, ProcessTerminal, TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { KeybindingsManager } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import {
  initTheme,
  theme,
} from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { inputChoice, selectChoice } from "../../onboarding/dialog.js";
import type { DialogContext } from "../../onboarding/dialog.js";
import { MenuModel } from "../../onboarding/menu/model.js";
import type { Outcome, Step } from "../../onboarding/menu/progress.js";
import { peersMenu } from "../../onboarding/menu/root.js";
import type { RootState } from "../../onboarding/menu/root.js";
import { runMenu } from "../../onboarding/menu/run.js";
import type { MenuContext } from "../../onboarding/menu/run.js";
import { setupForm } from "../../onboarding/menu/setup-form.js";
import { PeersMenu } from "../../onboarding/menu/tui.js";
import { defaultChoices } from "../../onboarding/plan.js";
import { NO_CHANGES } from "../../onboarding/route.js";
import { rpcMenu, sandbox } from "./support.js";

function guided(required = false, probe?: (path: string) => Promise<boolean>) {
  const work = Promise.withResolvers<Outcome>();
  const trace: Array<string> = [];
  const stepping = Promise.withResolvers<Step>();
  const finished = vi.fn<(outcome: Outcome, hidden: boolean, kind: string) => void>();
  const setup: RootState["setup"] = {
    value: "Set up",
    description: "Setup",
    configured: false,
    cancelled: () => NO_CHANGES,
    screen: (progress) =>
      setupForm({
        draft: {
          choices: { ...defaultChoices("render-host"), label: "local" },
          socket: required ? "" : "/private/owned/s",
          socketRequired: required,
          shared: false,
        },
        details: () =>
          [
            "path /x\u0007y",
            "",
            ...Array.from({ length: 39 }, (_, i) => `Line ${i + 2} ${"界".repeat(50)}`),
          ].join("\n"),
        ...(probe === undefined ? null : { probe }),
        apply: () => {
          progress("Applying", ["Saving", "Connecting"], async (step) => {
            stepping.resolve(step);
            trace.push("start:Apply");
            return work.promise;
          });
        },
      }),
  };
  let state: RootState = {
    status: { value: "", lines: [] },
    doctor: [],
    setup: {
      value: "Checking…",
      configured: false,
      description: "Reading the saved setup.",
      cancelled: () => NO_CHANGES,
    },
    resettable: undefined,
    busy: false,
  };
  const model = peersMenu(
    {
      state: () => state,
      started: vi.fn<() => never>(),
      finished: (outcome, hidden, kind) => {
        trace.push(`finish:Apply:${String(hidden)}`);
        finished(outcome, hidden, kind);
      },
      reconnect: async () => work.promise,
      reset: async () => work.promise,
    },
    { consented: (action) => trace.push(`consent:${action}`) },
  );
  return {
    model,
    work,
    trace,
    finished,
    stepping: stepping.promise,
    load: (patch?: Partial<RootState>) => {
      state = { ...state, setup, resettable: true, ...patch };
    },
  };
}

async function reply(menu: ReturnType<typeof rpcMenu>, index: number, value: string | undefined) {
  const request = await menu.dialog(index);
  request.answer(value);
  return request;
}

const esc = "\u001b";

const down = "\u001b[B";

const enter = "\r";

function terminal(rows = 20, bindings?: ConstructorParameters<typeof KeybindingsManager>[0]) {
  initTheme("dark");
  const device = new ProcessTerminal();
  vi.spyOn(device, "columns", "get").mockReturnValue(80);
  vi.spyOn(device, "rows", "get").mockReturnValue(rows);
  const tui = new TuiAltScreen(device);
  const requestRender = vi.spyOn(tui, "requestRender").mockImplementation(() => undefined);
  const keybindings = new KeybindingsManager(bindings);
  return { tui, theme, keybindings, requestRender };
}

const up = "\u001b[A";
const pageUp = "\u001b[5~";
const pageDown = "\u001b[6~";

function press(menu: PeersMenu, ...keys: Array<string>) {
  for (const key of keys) {
    menu.handleInput(key);
  }
}

function screenText(menu: PeersMenu, width = 80) {
  const lines = menu.render(width);
  expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
  return lines.map((line) => stripVTControlCharacters(line)).join("\n");
}

function visible(menu: PeersMenu, headline: string, hint: string, selected?: string) {
  const rendered = menu.render(80);
  const lines = rendered.map((line) => stripVTControlCharacters(line));
  expect(rendered.every((line) => visibleWidth(line) <= 80)).toBe(true);
  expect(lines.length).toBeLessThanOrEqual(15);
  expect(lines[0]).toMatch(/^─+$/u);
  expect(lines.at(-3)).toBe("");
  expect(lines.at(-1)).toMatch(/^─+$/u);
  expect(lines.join("\n")).toContain(headline);
  expect(lines.join("\n")).toContain(hint);
  const selection = lines.filter((line) => line.trimStart().startsWith("→"));
  expect(selection).toHaveLength(selected === undefined ? 0 : 1);
  if (selected !== undefined) {
    expect(selection[0]).toContain(selected);
  }
  return lines.join("\n");
}

function dialogUI(signal?: AbortSignal) {
  const select = vi.fn<DialogContext["ui"]["select"]>();
  const input = vi.fn<DialogContext["ui"]["input"]>();
  const ctx: DialogContext = {
    mode: "rpc",
    hasUI: true,
    signal,
    ui: { select, input, notify: vi.fn<() => never>() },
  };
  return { select, input, ctx };
}

describe("Peers menu drivers", () => {
  test("Attended TUI dialogs accept input and unmounted TUI dialogs refuse it", async () => {
    await sandbox();
    const { ctx, select, input } = dialogUI();
    const mounted = { ...ctx, mode: "tui" } as const;
    const unattached = { ...mounted, hasUI: false };
    await expect(selectChoice(unattached, "Pick", ["A"])).rejects.toThrow(/attended RPC/u);
    await expect(inputChoice(unattached, "Text", "local")).rejects.toThrow(/attended RPC/u);
    expect(select).not.toHaveBeenCalled();
    expect(input).not.toHaveBeenCalled();
    select.mockResolvedValueOnce("A");
    input.mockResolvedValueOnce("team");
    await expect(selectChoice(mounted, "Pick", ["A"])).resolves.toBe("A");
    await expect(inputChoice(mounted, "Text", "local")).resolves.toBe("team");
  });

  test("TUI focuses the prefilled editor and discards a cancelled edit", async () => {
    await sandbox();
    const { model, load, trace } = guided();
    load();
    const view = new PeersMenu(model, { ...terminal(), done: vi.fn<() => void>() });
    view.invalidate();
    expect(view.focused).toBe(false);
    view.focused = false;
    press(view, down, " ", enter);
    expect(view.render(80).join("\n")).not.toContain(CURSOR_MARKER);
    view.focused = true;
    expect(view.focused).toBe(true);
    expect(view.render(80).join("\n")).toContain(CURSOR_MARKER);
    expect(screenText(view)).toMatch(/other sessions name this computer/u);
    expect(screenText(view).split("\n")[2]).toBe("");
    view.invalidate();
    press(view, "x");
    view.focused = false;
    expect(view.render(80).join("\n")).not.toContain(CURSOR_MARKER);
    expect(screenText(view)).toContain("render-hostx");
    press(view, esc, enter);
    expect(screenText(view)).toContain("render-host");
    expect(screenText(view)).not.toContain("render-hostx");
    press(view, esc, down, enter);
    expect(screenText(view)).toMatch(/every project on this\s+account/u);
    expect(trace).toStrictEqual([]);
    view.dispose();
  });

  test("RPC form edits preserve a private socket placeholder and submit only offered choices", async () => {
    await sandbox();
    const probe = vi.fn<(path: string) => Promise<boolean>>().mockResolvedValue(false);
    const { model, load, trace } = guided(true, probe);
    load();
    model.autoOpen("setup");
    const { ctx, select, input } = dialogUI();
    select
      .mockResolvedValueOnce("Socket: Required")
      .mockResolvedValueOnce("Back")
      .mockResolvedValue(undefined);
    input.mockResolvedValueOnce("/home/dev/s").mockResolvedValue(undefined);
    await runMenu(ctx, model);
    expect(input).toHaveBeenCalledTimes(1);
    expect(input.mock.calls[0]?.[1]).toBe("/persistent/private/path/s");
    expect(select.mock.calls[1]?.[1]).toContain("Socket: /home/dev/s");
    expect(probe).toHaveBeenCalledExactlyOnceWith("/home/dev/s");
    expect(trace).toStrictEqual([]);
  });

  test("TUI abandons a socket check without applying its late result", async () => {
    await sandbox();
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const check = Promise.withResolvers<boolean>();
    const probe = vi.fn<(path: string) => Promise<boolean>>().mockReturnValue(check.promise);
    const { model, trace, load } = guided(true, probe);
    load();
    const term = terminal(28);
    const view = new PeersMenu(model, { ...term, done: vi.fn<() => void>() });
    press(view, down, enter, down, down, down, down, enter);
    expect(screenText(view)).toMatch(/short private path/u);
    press(view, "\u001b[200~/home/dev/s\u001b[201~");
    term.requestRender.mockClear();
    press(view, enter);
    expect(term.requestRender).toHaveBeenCalledTimes(2);
    press(view, enter);
    expect(probe).toHaveBeenCalledExactlyOnceWith("/home/dev/s");
    press(view, esc);
    expect(screenText(view)).toMatch(/Socket.*Required/u);
    term.requestRender.mockClear();
    check.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(term.requestRender).toHaveBeenCalledTimes(1);
    expect(screenText(view)).toMatch(/Socket.*Required/u);
    expect(trace).toStrictEqual([]);
    view.dispose();
  });

  test("TUI lists wrap on arrows, move by a page and clamp after rows disappear", async () => {
    await sandbox();
    expectListNavigation();
  });

  test("TUI reports scroll by visible rows and retain the clamped offset", async () => {
    await sandbox();
    expectReportNavigation();
  });

  test("TUI root reports status, Doctor and a reset with no targets", async () => {
    await sandbox();
    const { model, load, trace } = guided();
    load({
      status: { value: "Offline", lines: ["Connection unavailable"] },
      doctor: ["No installation"],
      resettable: false,
    });
    const view = new PeersMenu(model, { ...terminal(30), done: vi.fn<() => void>() });
    expect(screenText(view)).toContain("This session's connection");
    press(view, enter, enter);
    expect(screenText(view)).toContain("Peers › Status");
    expect(screenText(view)).toContain("Connection unavailable");
    press(view, esc, down, down);
    expect(screenText(view)).toContain("Read-only checks");
    press(view, enter);
    expect(screenText(view)).toContain("No installation");
    press(view, esc, down, enter);
    expect(screenText(view)).toContain("Set up peers first");
    press(view, down);
    expect(screenText(view)).toMatch(/Reset.*Nothing to reset/u);
    expect(screenText(view)).toMatch(/new sessions.*Keys are kept/u);
    press(view, enter);
    expect(screenText(view)).toContain("Peers › Reset");
    expect(screenText(view)).toContain("peers is not set up");
    press(view, esc);
    expect(screenText(view)).toMatch(/→ Reset/u);
    expect(trace).toStrictEqual([]);
    view.dispose();
  });

  test.each(["Reset", "Reconnect"] as const)(
    "TUI explains and runs %s only when available",
    async (action) => {
      await sandbox();
      await expectRootAction(action);
    },
  );

  test("A late root shortcut does not re-open Setup over the current form", async () => {
    await sandbox();
    const { model, load } = guided();
    load();
    model.autoOpen("setup");
    const view = new PeersMenu(model, { ...terminal(), done: vi.fn<() => void>() });
    model.autoOpen("setup");
    press(view, esc);
    expect(screenText(view)).not.toContain("Peers › Setup");
    view.dispose();
  });

  test("TUI reopening Setup preserves this route's draft", async () => {
    await sandbox();
    const { model, load, trace } = guided();
    load();
    const view = new PeersMenu(model, { ...terminal(30), done: vi.fn<() => void>() });
    press(view, down, enter, enter, "x", enter, esc, enter);
    expect(screenText(view)).toMatch(/Machine.*render-hostx/u);
    expect(trace).toStrictEqual([]);
    view.dispose();
  });

  test("TUI uses customized bindings and labels an unbound confirmation", async () => {
    await sandbox();
    const { model, load } = guided();
    load();
    const done = vi.fn<() => void>();
    const view = new PeersMenu(model, {
      ...terminal(20, { "tui.select.confirm": [], "tui.select.cancel": "ctrl+x" }),
      done,
    });
    expect(screenText(view)).toContain("Unbound select · ctrl+x close");
    press(view, enter);
    expect(screenText(view)).not.toContain("Peers › Status");
    press(view, "\u0018");
    expect(done).toHaveBeenCalledTimes(1);
  });

  test("TUI toggles permissions only on confirmation and applies the reviewed grants", async () => {
    await sandbox();
    await expectTerminalPermissionChanges();
  });

  test("RPC omits empty report lines and offers both permission states", async () => {
    await sandbox();
    const { model, load, trace } = guided();
    load();
    model.autoOpen("setup");
    const { ctx, input, select } = dialogUI();
    select.mockResolvedValueOnce("Permissions: 2 of 2 on");
    select.mockResolvedValueOnce("push: On").mockResolvedValueOnce("Back");
    select.mockResolvedValueOnce("Review details").mockResolvedValueOnce("Back");
    select.mockResolvedValueOnce("Back").mockResolvedValue(undefined);
    await runMenu(ctx, model);
    expect(select.mock.calls[2]?.[1]).toStrictEqual(["discover: On", "push: Off", "Back"]);
    expect(select.mock.calls[4]?.[0]).toMatch(/^Peers › Setup › Details\npath /u);
    expect(select.mock.calls[4]?.[0]).not.toContain("\n\n");
    expect(select.mock.calls[4]?.[1]).toStrictEqual(["Back"]);
    expect(select.mock.calls[5]?.[0]).toMatch(/^Peers › Setup/u);
    expect(input).not.toHaveBeenCalled();
    expect(trace).toStrictEqual([]);
  });

  test("TUI fallback dialogs do not emit an RPC cancellation notification", async () => {
    await sandbox();
    const { model, load } = guided();
    load();
    const { ctx, select } = dialogUI();
    select.mockResolvedValue(undefined);
    const cancelled = vi.fn<() => void>();
    await runMenu({ ...ctx, mode: "tui" }, model, cancelled);
    expect(select).toHaveBeenCalledTimes(1);
    expect(cancelled).not.toHaveBeenCalled();
  });

  test("RPC ignores an offered approval if the session aborts before the reply", async () => {
    await sandbox();
    const controller = new AbortController();
    const { model, load, trace } = guided();
    load();
    model.autoOpen("setup");
    const { ctx, select } = dialogUI(controller.signal);
    const custom = vi.fn<() => never>(() => {
      throw new Error("RPC must not mount a terminal component");
    });
    const lateAnswer = Promise.withResolvers<string>();
    select.mockReturnValueOnce(lateAnswer.promise).mockResolvedValue(undefined);
    const cancelled = vi.fn<() => void>();
    const running = runMenu({ ...ctx, ui: { ...ctx.ui, custom } }, model, cancelled);
    expect(select.mock.calls[0]?.[1]).toContain("Apply: Ready");
    controller.abort();
    lateAnswer.resolve("Apply: Ready");
    await running;
    expect(custom).not.toHaveBeenCalled();
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledTimes(1);
    expect(trace).toStrictEqual([]);
  });

  test("Attended dialogs accept only literal offered choices and pass timeout and signal", async () => {
    await sandbox();
    const { ctx, select, input } = dialogUI(new AbortController().signal);
    select
      .mockResolvedValueOnce("B")
      .mockResolvedValueOnce("forged response")
      .mockResolvedValueOnce("B ")
      .mockResolvedValueOnce(undefined);
    await expect(selectChoice(ctx, "Pick", ["A", "B"])).resolves.toBe("B");
    await expect(selectChoice(ctx, "Pick", ["A", "B"])).resolves.toBeUndefined();
    await expect(selectChoice(ctx, "Pick", ["A", "B"])).resolves.toBeUndefined();
    await expect(selectChoice(ctx, "Pick", ["A", "B"])).resolves.toBeUndefined();
    input.mockResolvedValueOnce("BAD VALUE");
    await expect(inputChoice(ctx, "Text", "local")).resolves.toBe("BAD VALUE");
    expect(select.mock.calls).toStrictEqual(
      Array.from({ length: 4 }, () => [
        "Pick",
        ["A", "B"],
        { timeout: 120_000, signal: ctx.signal },
      ]),
    );
    expect(input.mock.calls).toStrictEqual(
      Array.from({ length: 1 }, () => ["Text", "local", { timeout: 120_000, signal: ctx.signal }]),
    );
    Object.defineProperties(ctx.ui, {
      select: { value: async () => 2 },
      input: { value: async () => 2 },
    });
    await expect(selectChoice(ctx, "Pick", ["A", "B"])).resolves.toBeUndefined();
    await expect(inputChoice(ctx, "Text", "local")).resolves.toBeUndefined();
  });

  test("Aborted dialogs ignore valid late replies and do not open again", async () => {
    await sandbox();
    const controller = new AbortController();
    const { ctx, select, input } = dialogUI(controller.signal);
    const answer = Promise.withResolvers<string>();
    select.mockReturnValueOnce(answer.promise);
    input.mockReturnValueOnce(answer.promise);
    const picking = selectChoice(ctx, "Pick", ["B"]);
    const editing = inputChoice(ctx, "Text", "local");
    controller.abort();
    answer.resolve("B");
    await expect(Promise.all([picking, editing])).resolves.toStrictEqual([undefined, undefined]);
    await expect(selectChoice(ctx, "Pick", ["B"])).resolves.toBeUndefined();
    await expect(inputChoice(ctx, "Text", "local")).resolves.toBeUndefined();
    expect(select).toHaveBeenCalledTimes(1);
    expect(input).toHaveBeenCalledTimes(1);
  });

  test.each([
    { mode: "print", hasUI: true },
    { mode: "json", hasUI: true },
    { mode: "rpc", hasUI: false },
  ] as const)(
    "Unattended dialogs refuse $mode with UI=$hasUI without calling the UI",
    async (state) => {
      await sandbox();
      const { ctx, select, input } = dialogUI();
      const error = "Setup and reset need the TUI or attended RPC. Nothing was changed.";
      await expect(selectChoice({ ...ctx, ...state }, "Pick", ["B"])).rejects.toThrow(error);
      await expect(inputChoice({ ...ctx, ...state }, "Text", "local")).rejects.toThrow(error);
      expect(select).not.toHaveBeenCalled();
      expect(input).not.toHaveBeenCalled();
    },
  );

  test("RPC shows editor context, retry errors, disabled hints and escaped review text", async () => {
    await sandbox();
    const { model, trace, load } = guided(true);
    load();
    model.autoOpen("setup");
    const menu = rpcMenu();
    const run = runMenu(menu.context, model);
    await reply(menu, 0, "Apply: Missing: Socket");
    const blocked = await reply(menu, 1, "Label: local");
    expect(blocked.title).toContain("Fill in Socket above first.");
    const editor = await reply(menu, 2, "bad\u0007label");
    expect(editor.title).toContain("The name other sessions see for this Pi.");
    expect(editor.title).not.toContain("Fill in Socket above first.");
    expect(editor).toMatchObject({ kind: "input", placeholder: "local" });
    const retry = await reply(menu, 3, undefined);
    expect(retry.title).toContain("Use 1–128 bytes of visible text.");
    expect(retry).toMatchObject({ kind: "input", placeholder: "local" });
    await reply(menu, 4, "Socket: Required");
    await reply(menu, 5, "/private/owned/s");
    await reply(menu, 6, "Review details");
    const report = await reply(menu, 7, undefined);
    expect(report.title).toContain(String.raw`path /x\u0007y`);
    expect(report.title).not.toContain("\u0007");
    const form = await reply(menu, 8, "Permissions: 2 of 2 on");
    expect(form.title.split("\n")[0]).toBe("Peers › Setup");
    await reply(menu, 9, undefined);
    const permissionsReturn = await reply(menu, 10, undefined);
    expect(permissionsReturn.title.split("\n")[0]).toBe("Peers › Setup");
    const rootReturn = await reply(menu, 11, undefined);
    expect(rootReturn.title).toBe("Peers");
    await run;
    expect(trace).toStrictEqual([]);
  });

  test.each(["forged response", "Apply: Ready ", undefined])(
    "RPC rejects %s instead of acting on the current Apply row",
    async (answer) => {
      await sandbox();
      const { model, trace, load } = guided();
      load();
      model.autoOpen("setup");
      const { ctx, select } = dialogUI();
      select.mockResolvedValueOnce(answer).mockResolvedValueOnce(undefined);
      await runMenu(ctx, model);
      expect(select.mock.calls.map(([title]) => title.split("\n")[0])).toStrictEqual([
        "Peers › Setup",
        "Peers",
      ]);
      expect(trace).toStrictEqual([]);
    },
  );

  test.each(["Back", "Close"] as const)(
    "RPC Result handles %s without repeating the approved work",
    async (action) => {
      await expectRpcResult(action);
    },
  );

  test.each(["setup", "reset"] as const)(
    "Loading %s auto-opens only an untouched open root",
    async (action) => {
      await expectAutoOpen(action);
    },
  );

  test("An 80-by-20 terminal renders each screen, preserves selection and backs up one level", async () => {
    await expectTerminalScreens();
  });

  test.each(["escape", "dispose", "abort"] as const)(
    "Closing active terminal progress by %s releases the view without cancelling work",
    async (close) => {
      await expectTerminalClose(close);
    },
  );
});

async function expectRpcResult(action: "Back" | "Close") {
  await sandbox();
  const { model, trace, work, load } = guided();
  load();
  model.autoOpen("setup");
  const menu = rpcMenu();
  const run = runMenu(menu.context, model);
  await reply(menu, 0, "Apply: Ready");
  work.resolve({ ok: true, headline: "✓ Ready", facts: [] });
  const result = await reply(menu, 1, action);
  expect(result.title).toBe("Peers › Setup › Result\n✓ Ready");
  const destination = action === "Back" ? await reply(menu, 2, undefined) : undefined;
  expect(destination?.title).toBe(action === "Back" ? "Peers" : undefined);
  await run;
  expect(trace).toStrictEqual(["consent:Apply", "start:Apply", "finish:Apply:false"]);
}

async function expectAutoOpen(action: "setup" | "reset") {
  await sandbox();
  const term = terminal();
  const checking = guided();
  const moved = new PeersMenu(checking.model, { ...term, done: vi.fn<() => never>() });
  expect(visible(moved, "Peers", "Enter select · Esc close", "Status")).toContain("Reset");
  const reset =
    checking.model.top.kind === "list" &&
    checking.model.top.rows().find(({ id }) => id === "reset");
  expect(reset).toMatchObject({ value: "Checking…", activation: { kind: "none" } });
  checking.model.activate("reset");
  expect(checking.model.depth).toBe(0);
  expect(checking.trace).toStrictEqual([]);
  moved.handleInput(down);
  checking.load();
  checking.model.autoOpen(action);
  expect(checking.model.title()).toBe("Peers");
  visible(moved, "Peers", "Enter select · Esc close", "Setup");
  moved.dispose();
  const closed = guided();
  const done = vi.fn<() => never>();
  const closedView = new PeersMenu(closed.model, { ...term, done });
  closedView.handleInput(esc);
  closed.load();
  closed.model.autoOpen(action);
  expect(closed.model.title()).toBe("Peers");
  expect(done).toHaveBeenCalledTimes(1);
  const untouched = guided();
  untouched.load();
  untouched.model.autoOpen(action);
  untouched.model.autoOpen(action);
  expect(untouched.model.title()).toBe(action === "setup" ? "Peers › Setup" : "Peers › Reset");
  expect(untouched.trace).toStrictEqual([]);
}

async function expectTerminalScreens() {
  await sandbox();
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { model, work, trace, load } = guided();
  const term = terminal();
  const done = vi.fn<() => never>();
  const view = new PeersMenu(model, { ...term, done });
  load();
  visible(view, "Peers", "Enter select · Esc close", "Status");
  view.handleInput(down);
  view.handleInput(enter);
  expect(visible(view, "Peers › Setup", "Enter select · Esc back", "Machine")).toContain(
    "Nothing changes until you choose Apply",
  );
  view.handleInput(enter);
  expect(visible(view, "Peers › Setup › Machine", "Enter save · Esc back")).toContain(
    "render-host",
  );
  view.handleInput("!");
  view.handleInput(enter);
  expect(visible(view, "Peers › Setup › Machine", "Enter save · Esc back")).toContain(
    "Use lowercase letters, digits and dashes",
  );
  view.handleInput(esc);
  visible(view, "Peers › Setup", "Enter select · Esc back", "Machine");
  for (let index = 0; index < 3; index += 1) {
    view.handleInput(down);
  }
  view.handleInput(enter);
  visible(view, "Peers › Setup › Permissions", "Enter toggle · Esc back", "discover");
  view.handleInput(esc);
  visible(view, "Peers › Setup", "Enter select · Esc back", "Permissions");
  view.handleInput(down);
  view.handleInput(enter);
  expect(visible(view, "Peers › Setup › Details", "↑↓ PgUp/PgDn scroll · Esc back")).toContain(
    String.raw`path /x\u0007y`,
  );
  view.handleInput("\u001b[6~");
  expect(visible(view, "Peers › Setup › Details", "↑↓ PgUp/PgDn scroll · Esc back")).not.toContain(
    String.raw`path /x\u0007y`,
  );
  view.handleInput(esc);
  visible(view, "Peers › Setup", "Enter select · Esc back", "Review details");
  expect(trace).toStrictEqual([]);
  view.handleInput(down);
  view.handleInput(enter);
  visible(view, "Peers › Setup › Applying", "Working… · Esc hide");
  const progress = model.top;
  expect(progress.kind).toBe("progress");
  work.resolve({ ok: true, headline: "✓ Peers set up — connected as render-host", facts: [] });
  if (progress.kind === "progress") {
    await progress.done;
  }
  expect(visible(view, "Peers › Setup › Result", "Enter close · Esc back")).toContain(
    "✓ Peers set up — connected as render-host",
  );
  expect(vi.getTimerCount()).toBe(0);
  view.handleInput(esc);
  visible(view, "Peers", "Enter select · Esc close", "Setup");
  view.handleInput(esc);
  expect(done).toHaveBeenCalledTimes(1);
  expect(trace).toStrictEqual(["consent:Apply", "start:Apply", "finish:Apply:false"]);
}

async function expectTerminalClose(close: "escape" | "dispose" | "abort") {
  await sandbox();
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { model, work, trace, load, finished, stepping } = guided();
  const term = terminal();
  const controller = new AbortController();
  const created = Promise.withResolvers<PeersMenu>();
  const done = vi.fn<() => never>();
  const blocked = vi.fn<(options: unknown) => void>();
  const ui: MenuContext["ui"] = {
    ...dialogUI().ctx.ui,
    custom: async <T>(
      factory: (
        tui: TUI,
        palette: Theme,
        keys: KeybindingsManager,
        done: (value: T) => void,
      ) => Component | Promise<Component>,
      options?: unknown,
    ) => {
      blocked(options);
      const result = Promise.withResolvers<T>();
      const view = await factory(term.tui, term.theme, term.keybindings, (value) => {
        done();
        result.resolve(value);
      });
      if (!isMenu(view)) {
        throw new TypeError("Expected terminal menu");
      }
      created.resolve(view);
      return result.promise;
    },
  };
  load();
  model.autoOpen("setup");
  const running = runMenu({ mode: "tui", hasUI: true, ui, signal: controller.signal }, model);
  const view = await created.promise;
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
  expect(blocked).toHaveBeenCalledExactlyOnceWith({
    blocked: { kind: "question", message: "Peers" },
  });
  vi.advanceTimersByTime(2000);
  expect(term.requestRender).not.toHaveBeenCalled();
  press(view, up, enter);
  const progress = model.top;
  expect(progress.kind).toBe("progress");
  const before = term.requestRender.mock.calls.length;
  expect(screenText(view)).toContain("· Saving");
  vi.advanceTimersByTime(999);
  expect(term.requestRender).toHaveBeenCalledTimes(before);
  vi.advanceTimersByTime(1);
  expect(term.requestRender).toHaveBeenCalledTimes(before + 1);
  vi.advanceTimersByTime(1000);
  expect(term.requestRender).toHaveBeenCalledTimes(before + 2);
  const step = await stepping;
  step("Saving");
  expect(screenText(view)).toContain("… Saving (0s)");
  expect(screenText(view)).toContain("· Connecting");
  expect(screenText(view)).not.toContain("· Saving");
  expect(
    screenText(view)
      .split("\n")
      .filter((line) => /^\s*(?:…|·) /u.test(line)),
  ).toStrictEqual(["  … Saving (0s)", "  · Connecting"]);
  vi.advanceTimersByTime(1501);
  const beforeDuplicate = term.requestRender.mock.calls.length;
  step("Saving");
  expect(term.requestRender).toHaveBeenCalledTimes(beforeDuplicate);
  expect(screenText(view)).toContain("… Saving (2s)");
  step("Connecting");
  expect(screenText(view)).toContain("✓ Saving");
  expect(screenText(view)).toContain("… Connecting (0s)");
  expect(screenText(view)).not.toContain("· Connecting");
  expect(term.requestRender).toHaveBeenCalledTimes(beforeDuplicate + 1);
  if (close === "escape") {
    view.handleInput(esc);
  } else if (close === "abort") {
    controller.abort();
  } else {
    view.dispose();
    view.dispose();
    controller.abort();
  }
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(close === "escape" ? 1 : 0);
  expect(model.detached).toBe(close === "dispose");
  expect(model.closed).toBe(true);
  expect(done).toHaveBeenCalledTimes(close === "dispose" ? 0 : 1);
  await running;
  expect(getEventListeners(controller.signal, "abort")).toStrictEqual([]);
  expect(model.onRefresh).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
  const hiddenRenders = term.requestRender.mock.calls.length;
  vi.advanceTimersByTime(2000);
  step("A late progress update");
  controller.abort();
  view.handleInput(enter);
  expect(trace).toStrictEqual(["consent:Apply", "start:Apply"]);
  const failure = { ok: false, headline: "✗ Failed: unexpected error", facts: [] };
  work.reject(new Error("private-token-that-must-not-be-displayed"));
  if (progress.kind === "progress") {
    await progress.done;
  }
  expect(term.requestRender).toHaveBeenCalledTimes(hiddenRenders);
  expect(done).toHaveBeenCalledTimes(close === "dispose" ? 0 : 1);
  expect(finished.mock.calls).toStrictEqual(close === "dispose" ? [] : [[failure, true, "setup"]]);
  expect(trace).toStrictEqual(
    close === "dispose"
      ? ["consent:Apply", "start:Apply"]
      : ["consent:Apply", "start:Apply", "finish:Apply:true"],
  );
}

function isMenu(input: Component): input is PeersMenu {
  return Object.getPrototypeOf(input) === PeersMenu.prototype;
}

function expectListNavigation() {
  const work = vi.fn<(id: number) => void>();
  let count = 17;
  const term = terminal(40);
  const view = new PeersMenu(
    new MenuModel({
      kind: "list",
      title: "Entries",
      rows: () =>
        Array.from({ length: count }, (_, index) => ({
          id: String(index),
          label: `Entry ${String(index)}`,
          value: "",
          description: "A very long row description whose summary must fit the menu width",
          activation: {
            kind: "cycle",
            next: () => {
              work(index);
            },
          },
        })),
    }),
    { ...term, done: vi.fn<() => void>() },
  );
  expect(screenText(view, 30)).toContain("A very long row descrip…");
  expect(screenText(view)).not.toContain("Entry 12");
  press(
    view,
    up,
    enter,
    down,
    enter,
    pageDown,
    enter,
    pageDown,
    enter,
    pageUp,
    enter,
    pageUp,
    enter,
  );
  expect(work.mock.calls).toStrictEqual([[16], [0], [12], [16], [4], [0]]);
  press(view, up);
  count = 2;
  press(view, enter);
  expect(work).toHaveBeenLastCalledWith(1);
  press(view, pageDown);
  count = 17;
  press(view, enter);
  expect(work).toHaveBeenLastCalledWith(1);
  vi.spyOn(term.tui.terminal, "rows", "get").mockReturnValue(24);
  press(view, pageUp, pageDown, enter);
  expect(work).toHaveBeenLastCalledWith(9);
  view.dispose();
}

function expectReportNavigation() {
  const term = terminal(14);
  const view = new PeersMenu(
    new MenuModel({
      kind: "report",
      title: "Report",
      lines: () => Array.from({ length: 8 }, (_, n) => `Row ${String(n + 1)}`),
    }),
    { ...term, done: vi.fn<() => void>() },
  );
  expect(screenText(view)).toContain("(1–3 of 8)");
  press(view, up, " ", "x", enter);
  expect(screenText(view)).toContain("(1–3 of 8)");
  press(view, pageDown);
  expect(screenText(view)).toContain("(4–6 of 8)");
  press(view, pageDown);
  expect(screenText(view)).toContain("(6–8 of 8)");
  press(view, up);
  expect(screenText(view)).toContain("(5–7 of 8)");
  press(view, pageUp);
  expect(screenText(view)).toContain("(2–4 of 8)");
  const rows = vi.spyOn(term.tui.terminal, "rows", "get");
  for (const height of [20, 21]) {
    rows.mockReturnValue(height);
    const text = screenText(view);
    expect(text).toContain("Row 1");
    expect(text).toContain("Row 8");
    expect(text).not.toMatch(/of 8\)/u);
  }
  view.dispose();
}

async function expectTerminalPermissionChanges() {
  const { model, work, trace, load } = guided();
  load();
  const done = vi.fn<() => void>();
  const view = new PeersMenu(model, { ...terminal(30), done });
  press(view, down, enter, down, down, down, enter);
  const discover = screenText(view);
  expect(discover).toMatch(/discover.*On/u);
  expect(discover).toMatch(/See that this session exists/u);
  press(view, down, " ", "x");
  expect(screenText(view)).toMatch(/push.*On/u);
  expect(screenText(view)).toMatch(/wake the model at provider cost/u);
  press(view, enter);
  expect(screenText(view)).toMatch(/push.*Off/u);
  press(view, esc);
  expect(screenText(view)).toMatch(/Permissions.*1 of 2 on/u);
  expect(screenText(view)).toMatch(/other sessions on this account may do/u);
  press(view, down, down, " ");
  expect(trace).toStrictEqual(["consent:Apply", "start:Apply"]);
  work.resolve({ ok: true, headline: "✓ Ready", facts: [] });
  await progressDone(model);
  press(view, enter, enter);
  expect(done).toHaveBeenCalledTimes(1);
  expect(trace).toStrictEqual(["consent:Apply", "start:Apply", "finish:Apply:false"]);
}

async function progressDone(model: MenuModel) {
  if (model.top.kind !== "progress") {
    throw new Error(`Expected progress, saw ${model.title()}`);
  }
  return model.top.done;
}

async function expectRootAction(action: "Reset" | "Reconnect") {
  const { model, load, work, trace } = guided();
  const setup = {
    value: "Manage",
    description: "Manage saved settings",
    configured: true,
    cancelled: () => NO_CHANGES,
  };
  const view = new PeersMenu(model, { ...terminal(30), done: vi.fn<() => void>() });
  load({ setup, busy: true });
  press(view, down);
  expect(screenText(view)).toContain("Wait for the current action to finish");
  press(view, down, down, enter);
  expect(screenText(view)).toMatch(/Reconnect.*Busy/u);
  expect(trace).toStrictEqual([]);
  load({ setup, busy: false });
  press(view, up, up);
  expect(screenText(view)).toContain("Manage saved settings");
  press(view, down, down);
  const scenario = {
    Reset: {
      before: [down],
      summary: /→ Reset *\n/u,
      open: [enter],
      notes: [/gateway install are kept/u, /Other open Pi sessions stay connected/u],
      title: "Peers › Reset › Turning off",
      planned: "· Turning off peers",
      consent: "Disable",
    },
    Reconnect: {
      before: [],
      summary: /never restarts a shared gateway/u,
      open: [],
      notes: [],
      title: "Peers › Reconnect › Reconnecting",
      planned: "· Reconnecting",
      consent: "Reconnect",
    },
  }[action];
  press(view, ...scenario.before);
  expect(screenText(view)).toMatch(scenario.summary);
  press(view, ...scenario.open);
  for (const note of scenario.notes) {
    expect(screenText(view)).toMatch(note);
  }
  expect(trace).toStrictEqual([]);
  press(view, enter);
  expect(screenText(view)).toContain(scenario.title);
  expect(screenText(view)).toContain(scenario.planned);
  expect(trace).toStrictEqual([`consent:${scenario.consent}`]);
  work.resolve({ ok: true, headline: "✓ Done", facts: [] });
  await progressDone(model);
  expect(screenText(view)).toContain("✓ Done");
  view.dispose();
}
