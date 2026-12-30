import { getEventListeners } from "node:events";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { KeybindingsManager } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import {
  initTheme,
  theme,
} from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { inputChoice, selectChoice } from "../../onboarding/dialog.js";
import type { DialogContext } from "../../onboarding/dialog.js";
import type { Outcome } from "../../onboarding/menu/progress.js";
import { peersMenu } from "../../onboarding/menu/root.js";
import type { RootState } from "../../onboarding/menu/root.js";
import { runMenu } from "../../onboarding/menu/run.js";
import type { MenuContext } from "../../onboarding/menu/run.js";
import { setupForm } from "../../onboarding/menu/setup-form.js";
import { PeersMenu } from "../../onboarding/menu/tui.js";
import { defaultChoices } from "../../onboarding/plan.js";
import { NO_CHANGES } from "../../onboarding/route.js";
import { rpcMenu, sandbox } from "./support.js";

function guided(required = false) {
  const work = Promise.withResolvers<Outcome>();
  const trace: Array<string> = [];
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
            ...Array.from({ length: 39 }, (_, i) => `Line ${i + 2} ${"界".repeat(50)}`),
          ].join("\n"),
        apply: () => {
          progress("Applying", ["Saving"], async () => {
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
      reconnect: vi.fn<() => never>(),
      reset: vi.fn<() => never>(),
    },
    { consented: (action) => trace.push(`consent:${action}`) },
  );
  return {
    model,
    work,
    trace,
    finished,
    load: () => {
      state = { ...state, setup, resettable: true };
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

function terminal() {
  initTheme("dark");
  const device = new ProcessTerminal();
  vi.spyOn(device, "columns", "get").mockReturnValue(80);
  vi.spyOn(device, "rows", "get").mockReturnValue(20);
  const tui = new TuiAltScreen(device);
  const requestRender = vi.spyOn(tui, "requestRender").mockImplementation(() => undefined);
  const keybindings = new KeybindingsManager();
  return { tui, theme, keybindings, requestRender };
}

function visible(menu: PeersMenu, headline: string, hint: string, selected?: string) {
  const rendered = menu.render(80);
  const lines = rendered.map((line) => stripVTControlCharacters(line));
  expect(rendered.every((line) => visibleWidth(line) <= 80)).toBe(true);
  expect(lines.length).toBeLessThanOrEqual(15);
  expect(lines[0]).toMatch(/^─+$/u);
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

  test.each(["escape", "dispose"] as const)(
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
  visible(view, "Peers › Setup", "Enter select · Esc back", "Machine");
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

async function expectTerminalClose(close: "escape" | "dispose") {
  await sandbox();
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { model, work, trace, load, finished } = guided();
  const term = terminal();
  const controller = new AbortController();
  const created = Promise.withResolvers<PeersMenu>();
  const done = vi.fn<() => never>();
  const ui: MenuContext["ui"] = {
    ...dialogUI().ctx.ui,
    custom: async <T>(
      factory: (
        tui: TUI,
        palette: Theme,
        keys: KeybindingsManager,
        done: (value: T) => void,
      ) => Component | Promise<Component>,
    ) => {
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
  vi.advanceTimersByTime(2000);
  expect(term.requestRender).not.toHaveBeenCalled();
  model.activate("apply");
  const progress = model.top;
  expect(progress.kind).toBe("progress");
  const before = term.requestRender.mock.calls.length;
  vi.advanceTimersByTime(999);
  expect(term.requestRender).toHaveBeenCalledTimes(before);
  vi.advanceTimersByTime(1);
  expect(term.requestRender).toHaveBeenCalledTimes(before + 1);
  vi.advanceTimersByTime(1000);
  expect(term.requestRender).toHaveBeenCalledTimes(before + 2);
  if (close === "escape") {
    view.handleInput(esc);
  } else {
    view.dispose();
    view.dispose();
  }
  await running;
  expect(getEventListeners(controller.signal, "abort")).toStrictEqual([]);
  expect(model.onRefresh).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(2000);
  controller.abort();
  view.handleInput(enter);
  expect(trace).toStrictEqual(["consent:Apply", "start:Apply"]);
  const failure = {
    ok: false,
    headline: "✗ Setup failed",
    facts: [],
    technical: ["Key file missing"],
  };
  work.resolve(failure);
  if (progress.kind === "progress") {
    await progress.done;
  }
  expect(term.requestRender).toHaveBeenCalledTimes(before + 2);
  expect(done).toHaveBeenCalledTimes(close === "escape" ? 1 : 0);
  expect(finished.mock.calls).toStrictEqual(close === "escape" ? [[failure, true, "setup"]] : []);
  expect(trace).toStrictEqual(
    close === "escape"
      ? ["consent:Apply", "start:Apply", "finish:Apply:true"]
      : ["consent:Apply", "start:Apply"],
  );
}

function isMenu(input: Component): input is PeersMenu {
  return Object.getPrototypeOf(input) === PeersMenu.prototype;
}
