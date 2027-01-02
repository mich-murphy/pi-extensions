import assert from "node:assert/strict";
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
import type { Outcome } from "../../onboarding/menu/progress.js";
import { peersMenu } from "../../onboarding/menu/root.js";
import type { RootState } from "../../onboarding/menu/root.js";
import { runMenu } from "../../onboarding/menu/run.js";
import { setupForm } from "../../onboarding/menu/setup-form.js";
import { PeersMenu } from "../../onboarding/menu/tui.js";
import { defaultChoices } from "../../onboarding/plan.js";
import { sandbox } from "./support.js";

function guided(required = false) {
  const work = Promise.withResolvers<Outcome>();
  const trace: Array<string> = [];
  const finished = vi.fn<(outcome: Outcome, hidden: boolean, kind: string) => void>();
  const draft = {
    choices: { ...defaultChoices("render-host"), label: "local" },
    socket: required ? "" : "/private/owned/s",
    socketRequired: required,
    shared: false,
  };
  const setup: RootState["setup"] = {
    value: "Set up",
    description: "Setup",
    configured: false,
    screen: (progress) =>
      setupForm({
        draft,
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
    draft,
    trace,
    finished,
    load: () => {
      state = { ...state, setup, resettable: true };
    },
  };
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
  expect(selection.join("\n")).toContain(selected ?? "");
  return lines.join("\n");
}

describe("Peers terminal menu", () => {
  test("Apply stays disabled until the required socket is filled in", async () => {
    await sandbox();
    const { model, trace, load, draft } = guided(true);
    load();
    model.autoOpen("setup");
    const view = new PeersMenu(model, { ...terminal(), done: vi.fn<() => never>() });
    view.handleInput("\u001b[A");
    view.handleInput(enter);
    expect(visible(view, "Peers › Setup", "Enter select · Esc back", "Apply")).toContain(
      "Fill in Socket above first.",
    );
    expect(trace).toStrictEqual([]);
    view.handleInput(down);
    view.handleInput(down);
    view.handleInput(down);
    view.handleInput(enter);
    expect(visible(view, "Peers › Setup › Label", "Enter save · Esc back")).toContain(
      "The name other sessions see for this Pi.",
    );
    view.handleInput("\u0015");
    view.handleInput(enter);
    expect(visible(view, "Peers › Setup › Label", "Enter save · Esc back")).toContain(
      "Use 1–128 bytes of visible text.",
    );
    const label = "  lab bench  01  ";
    view.handleInput(label);
    view.handleInput(enter);
    view.handleInput(enter);
    view.handleInput(enter);
    expect(draft.choices.label).toBe(label);
    view.handleInput(down);
    view.handleInput(down);
    view.handleInput(enter);
    visible(view, "Peers › Setup › Socket", "Enter save · Esc back");
    const socket = "/private/owned  lab/s ";
    const submit = vi.spyOn(model, "submit");
    view.handleInput(socket);
    view.handleInput(enter);
    await submit.mock.results.at(-1)?.value;
    view.handleInput(enter);
    view.handleInput(enter);
    await submit.mock.results.at(-1)?.value;
    expect(submit.mock.calls).toStrictEqual([[socket], [socket]]);
    expect(draft.socket).toBe(socket);
    assert(model.top.kind === "list");
    expect(model.top.rows().find(({ id }) => id === "apply")?.value).toBe("Ready");
    view.handleInput(esc);
    view.handleInput(esc);
    expect(trace).toStrictEqual([]);
  });

  test("a signal already aborted cannot open a menu", async () => {
    const { model } = guided();
    const custom = vi.fn<() => never>();
    await runMenu(
      {
        mode: "tui",
        hasUI: true,
        ui: { custom, notify: vi.fn<() => never>() },
        signal: AbortSignal.abort(),
      },
      model,
    );
    expect(custom).not.toHaveBeenCalled();
    expect(model.closed).toBe(true);
  });

  test.each(["setup", "reset"] as const)(
    "Loading %s auto-opens only an untouched open root",
    async (action) => {
      await expectAutoOpen(action);
    },
  );

  test("An 80-by-20 terminal renders each screen, preserves selection and backs up one level", async () => {
    await expectTerminalScreens();
  });

  test.each(["escape", "abort", "dispose"] as const)(
    "Closing active terminal progress by %s releases the view without cancelling work",
    async (close) => {
      await expectTerminalClose(close);
    },
  );
});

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

async function expectTerminalClose(close: "escape" | "abort" | "dispose") {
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
  const ui = {
    notify: vi.fn<() => never>(),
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
  } else if (close === "abort") {
    controller.abort();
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
