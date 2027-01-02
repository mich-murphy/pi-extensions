import assert from "node:assert/strict";
import type { Component } from "@earendil-works/pi-tui";
import { ProcessTerminal, TuiAltScreen } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import {
  initTheme,
  theme,
} from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { visibleText } from "../../adapter/config.js";
import type { Screen } from "../../onboarding/menu/model.js";
import type { MenuContext } from "../../onboarding/menu/run.js";
import { PeersMenu } from "../../onboarding/menu/tui.js";
import { journal } from "../support/journal.js";

const escape = "\u001b";
const enter = "\r";
const down = "\u001b[B";

export type MenuScreen = {
  readonly title: string;
  readonly answer: (value: string | undefined) => void;
} & (
  | { readonly kind: "select"; readonly choices: ReadonlyArray<string> }
  | { readonly kind: "input" }
);

function isPeersMenu(view: Component): view is PeersMenu {
  return Object.getPrototypeOf(view) === PeersMenu.prototype;
}

function rowChoices(screen: Screen): ReadonlyArray<{ id: string; label: string }> {
  if (screen.kind === "list") {
    return screen.rows().map(({ id, label, value }) => ({
      id,
      label: value === "" ? label : `${label}: ${value}`,
    }));
  }
  if (screen.kind === "toggle") {
    return screen
      .items()
      .map(({ id, label, on }) => ({ id, label: `${label}: ${on ? "On" : "Off"}` }));
  }
  return [];
}

function screenDetails(screen: Screen): ReadonlyArray<string | undefined> {
  if (screen.kind === "list") {
    return [screen.note];
  }
  if (screen.kind === "text") {
    return [screen.description];
  }
  return screen.kind === "report" || screen.kind === "outcome" ? screen.lines() : [];
}

function pressChoice(view: PeersMenu, screen: Screen, id: string | undefined): void {
  const current = rowChoices(screen);
  const target = current.findIndex((row) => row.id === id);
  assert(target >= 0, `No longer offered: ${id ?? "missing row"}`);
  const cursor = view.cursor(screen, current.length);
  const moves = (target - cursor + current.length) % current.length;
  for (let index = 0; index < moves; index += 1) {
    view.handleInput(down);
  }
  view.handleInput(enter);
}

function snapshot(view: PeersMenu, answered: () => void): MenuScreen | undefined {
  const { model } = view;
  const screen = model.top;
  if (model.closed || model.busy || screen.kind === "progress") {
    return undefined;
  }
  const rows = rowChoices(screen);
  const choices = [
    ...rows.map(({ label }) => label),
    ...(screen.kind === "outcome" ? ["Close"] : []),
    ...(model.depth === 0 ? [] : ["Back"]),
  ];
  const title = [model.title(), ...screenDetails(screen), model.error]
    .flatMap((line) => (line === undefined || line === "" ? [] : [visibleText(line)]))
    .join("\n");
  let used = false;
  const answer = (value: string | undefined): void => {
    assert(!used, `Already answered: ${title}`);
    assert(model.top === screen && !model.closed, `No longer showing: ${title}`);
    if (screen.kind !== "text" && value !== undefined) {
      assert(
        choices.includes(value),
        `Answer ${JSON.stringify(value)} is not offered by ${title}. Options: ${JSON.stringify(choices)}`,
      );
    }
    used = true;
    answered();
    if (value === undefined || (value === "Back" && screen.kind !== "text")) {
      view.handleInput(escape);
    } else if (screen.kind === "text") {
      view.handleInput("\u0015");
      view.handleInput(`\u001b[200~${value}\u001b[201~`);
      view.handleInput(enter);
    } else if (screen.kind === "outcome") {
      view.handleInput(enter);
    } else {
      pressChoice(view, screen, rows.find(({ label }) => label === value)?.id);
    }
  };
  return screen.kind === "text"
    ? { kind: "input", title, answer }
    : { kind: "select", title, answer, choices };
}

export function terminalMenu(
  signal?: AbortSignal,
  options: { readonly keepResult?: boolean } = {},
) {
  const screens = journal<MenuScreen>();
  const custom: NonNullable<MenuContext["ui"]["custom"]> = async (factory) => {
    initTheme("dark");
    const tui = new TuiAltScreen(new ProcessTerminal());
    let waiting = true;
    const done = Promise.withResolvers<Parameters<Parameters<typeof factory>[3]>[0]>();
    const view = await factory(tui, theme, new KeybindingsManager(), done.resolve);
    assert(isPeersMenu(view));
    tui.requestRender = () => {
      queueMicrotask(() => {
        if (!waiting) {
          return;
        }
        const screen = snapshot(view, () => {
          waiting = true;
        });
        if (screen === undefined) {
          return;
        }
        waiting = false;
        screens.record(screen);
        if (options.keepResult !== true && view.model.top.kind === "outcome") {
          screen.answer("Close");
        }
      });
    };
    return done.promise;
  };
  const context = {
    mode: "tui",
    hasUI: true,
    signal,
    ui: { notify: () => undefined, custom },
  } satisfies MenuContext;

  return { context, screens: screens.items, screen: screens.at };
}
