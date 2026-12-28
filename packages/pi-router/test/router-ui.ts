import { stripVTControlCharacters } from "node:util";
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  createAgentSession,
  initTheme,
} from "@earendil-works/pi-coding-agent";
import type {
  ExtensionCommandContext,
  ExtensionFactory,
  ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { assert, onTestFinished, vi } from "vitest";
import { testKeybindings, testTheme, testTui } from "../../../test-support/pi-tui.ts";
import { registerRouterCommand } from "../command.ts";
import { fixture } from "./router-fixture.ts";

const DOWN = "\u001B[B";
const ENTER = "\r";
const ESCAPE = "\u001B";
const MAX_MOVES = 200;
const MAX_SCREENS = 300;
const DISCARD_PROMPT = "Discard your changes?";

export type Step =
  | { readonly kind: "pick"; readonly label: string; readonly search?: string }
  | { readonly kind: "write"; readonly text: string }
  | { readonly kind: "confirm"; readonly yes: boolean }
  | { readonly kind: "keys"; readonly keys: ReadonlyArray<string> }
  | { readonly kind: "back" };

export const pick = (label: string): Step => ({ kind: "pick", label });
export const find = (label: string): Step => ({ kind: "pick", label, search: label });
export const write = (text: string): Step => ({ kind: "write", text });
export const confirm = (yes: boolean): Step => ({ kind: "confirm", yes });
export const press = (...keys: ReadonlyArray<string>): Step => ({ kind: "keys", keys });
export const back: Step = { kind: "back" };

function linesOf(component: Component, width: number): ReadonlyArray<string> {
  return component.render(width).map((line) => stripVTControlCharacters(line).trimEnd());
}

function send(component: Component, keys: ReadonlyArray<string>): void {
  for (const key of keys) {
    component.handleInput?.(key);
  }
}

function moveTo(component: Component, label: string, width: number): void {
  for (let move = 0; move < MAX_MOVES; move += 1) {
    const selected = linesOf(component, width).find((line) => line.startsWith("→ "));

    if (selected?.slice(2).startsWith(label) === true) {
      return;
    }

    send(component, [DOWN]);
  }

  throw new Error(`No row "${label}" in:\n${linesOf(component, width).join("\n")}`);
}

export async function commandSession(
  options: {
    readonly mode?: ExtensionCommandContext["mode"];
    readonly extensionFactories?: ReadonlyArray<ExtensionFactory>;
    readonly rows?: number;
    readonly width?: number;
  } = {},
) {
  const { mode = "tui", rows = 60, width = 120 } = options;
  const setup = await fixture();
  const { directory, registry, runtime, store, run } = setup;
  const modelsChanged = vi.fn<() => void>();
  const settingsManager = SettingsManager.inMemory();
  vi.stubEnv("PI_CODING_AGENT_DIR", directory);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const resourceLoader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager,
    extensionFactories: [
      ...(options.extensionFactories ?? [
        (pi) => {
          registerRouterCommand(pi, {
            contextFor: ({ modelRegistry }) => ({ store, registry: modelRegistry, runRule: run }),
            modelsChanged,
          });
        },
      ]),
    ],
  });
  await resourceLoader.reload();

  const model = registry.find("small", "one");
  assert(model !== undefined);
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: directory,
    model,
    modelRuntime: runtime,
    resourceLoader,
    sessionManager: SessionManager.inMemory(directory),
    settingsManager,
  });
  onTestFinished(() => {
    session.dispose();
  });
  initTheme();

  const errors: Array<string> = [];
  const screens: Array<string> = [];
  const rawScreens: Array<ReadonlyArray<string>> = [];
  const notices: Array<string> = [];
  const editors: Array<{ readonly title: string; readonly text: string }> = [];
  let steps: Array<Step> = [];

  function next(...kinds: ReadonlyArray<Step["kind"]>): Step {
    if (screens.length > MAX_SCREENS) {
      throw new Error("The command keeps opening screens");
    }

    const leaving = mode === "tui" && screens.at(-1)?.includes(DISCARD_PROMPT) === true;
    const step = steps.shift() ?? (leaving ? pick("Discard changes") : back);

    if (step.kind !== "back" && !kinds.includes(step.kind)) {
      throw new Error(
        `Expected ${kinds.join(" or ")}, but the script says ${JSON.stringify(step)}`,
      );
    }

    return step;
  }

  function record(component: Component): void {
    rawScreens.push(component.render(width));
    screens.push(linesOf(component, width).join("\n"));
  }

  function operate(component: Component): void {
    record(component);
    const step = next("pick", "keys");

    if (step.kind === "pick") {
      send(component, (step.search ?? "").split(""));
      moveTo(component, step.label, width);
      send(component, [ENTER]);
    } else if (step.kind === "keys") {
      for (const key of step.keys) {
        send(component, [key]);
        record(component);
      }

      send(component, [ESCAPE]);
    } else {
      send(component, [ESCAPE]);
    }
  }

  const custom: ExtensionUIContext["custom"] = async (factory) => {
    const closed = Promise.withResolvers<Parameters<Parameters<typeof factory>[3]>[0]>();
    operate(await factory(testTui(rows), testTheme(), testKeybindings(), closed.resolve));

    return closed.promise;
  };

  const ui: ExtensionUIContext = {
    ...session.extensionRunner.getUIContext(),
    custom,
    select: async (title, choices) => {
      screens.push([title, ...choices].join("\n"));
      const step = next("pick");

      if (step.kind !== "pick") {
        return undefined;
      }

      const choice = choices.find((line) => line.replace(/^\d+\. /u, "").startsWith(step.label));
      assert(choice !== undefined, `No choice "${step.label}" in ${choices.join(", ")}`);

      return choice;
    },
    confirm: async (title) => {
      screens.push(title);
      const step = next("confirm");

      return step.kind === "confirm" && step.yes;
    },
    editor: async (title, text = "") => {
      editors.push({ title, text });
      const step = next("write");

      return step.kind === "write" ? step.text : undefined;
    },
    notify: (message) => {
      notices.push(message);
    },
  };

  const interactive = mode === "tui" || mode === "rpc";
  await session.bindExtensions({
    mode,
    ...(interactive ? { uiContext: ui } : null),
    onError: ({ error }) => {
      errors.push(error);
    },
  });

  async function play(...script: ReadonlyArray<Step>): Promise<void> {
    screens.length = 0;
    rawScreens.length = 0;
    editors.length = 0;
    notices.length = 0;
    steps = [...script];
    await session.prompt("/router");
    assert.deepEqual(errors, []);
    assert.deepEqual(steps, [], "the command ended before the script did");
  }

  return { ...setup, editors, modelsChanged, notices, play, rawScreens, screens, session };
}
