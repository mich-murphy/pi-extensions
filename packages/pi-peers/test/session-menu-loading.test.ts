import { constants } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { stripVTControlCharacters } from "node:util";
import { ProcessTerminal, TuiAltScreen } from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";
import { assert, describe, expect, test, vi } from "vitest";
import { KeybindingsManager } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import {
  initTheme,
  theme,
} from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import type { PeersContext } from "../index.js";
import { setupPaths } from "../onboarding/backend.js";
import { PeersMenu } from "../onboarding/menu/tui.js";
import { extensionHost, terminalMenu, sandbox } from "./onboarding/support.js";
import type { HostOptions, Sandbox } from "./onboarding/support.js";
import { journal } from "./support/journal.js";

const escape = "\u001b";
const down = "\u001b[B";

function holdDoctorStat(path: string) {
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const stat = fs.stat;
  const gate = vi.spyOn(fs, "stat").mockImplementation(async (...args) => {
    if (args[0] === path) {
      entered.resolve(undefined);
      await release.promise;
    }
    return stat(...args);
  });
  syncBuiltinESMExports();
  return {
    entered: entered.promise,
    release: () => {
      release.resolve(undefined);
    },
    restore: () => {
      release.resolve(undefined);
      gate.mockRestore();
      syncBuiltinESMExports();
    },
  };
}

function render(view: PeersMenu) {
  return view
    .render(80)
    .map((line) => stripVTControlCharacters(line))
    .join("\n");
}

function isMenu(view: Component): view is PeersMenu {
  return Object.getPrototypeOf(view) === PeersMenu.prototype;
}

function terminalHost(box: Sandbox, setup?: HostOptions["setup"]) {
  initTheme("dark");
  const terminal = new ProcessTerminal();
  const rows = vi.spyOn(terminal, "rows", "get").mockReturnValue(30);
  const views = journal<PeersMenu>();
  const renders = journal<string>();
  const tui = new TuiAltScreen(terminal);
  const keybindings = new KeybindingsManager();
  tui.requestRender = () => {
    const view = views.items.at(-1);
    assert(view);
    renders.record(render(view));
  };
  box.cleanup(async () => {
    for (const view of views.items) {
      view.dispose();
    }
    rows.mockRestore();
  });
  const menu = terminalMenu(box.signal);
  const custom: NonNullable<PeersContext["ui"]["custom"]> = async (factory) => {
    const done = Promise.withResolvers<Parameters<Parameters<typeof factory>[3]>[0]>();
    const view = await factory(tui, theme, keybindings, done.resolve);
    assert(isMenu(view));
    views.record(view);
    return done.promise;
  };
  const ui = { ...menu.context.ui, custom };
  const host = extensionHost(box, {
    mode: "tui",
    menu: { ...menu, context: { ...menu.context, ui } },
    ...(setup === undefined ? null : { setup }),
  });
  return { host, views, renders };
}

function menuTitle(rendered: string) {
  return rendered.split("\n")[1]?.trim();
}

function selectedRow(rendered: string) {
  return rendered
    .split("\n")
    .find((line) => line.trimStart().startsWith("→"))
    ?.trim();
}

async function menuBox(command: "setup" | "reset") {
  const box = await sandbox();
  const paths = setupPaths(box.agentDir);
  if (command === "reset") {
    await fs.mkdir(paths.directory, { recursive: true, mode: 0o700 });
    await fs.writeFile(paths.gateway, "{}", { mode: 0o600 });
  }
  return { box, path: paths.adapter };
}

function denyExecutableProbes(box: Sandbox) {
  const access = fs.access;
  const probe = vi.spyOn(fs, "access").mockImplementation(async (path, mode) => {
    if (mode === constants.X_OK) {
      throw new Error("Executable probes are disabled in this test");
    }
    await access(path, mode);
  });
  syncBuiltinESMExports();
  box.cleanup(async () => {
    probe.mockRestore();
    syncBuiltinESMExports();
  });
}

describe("Peers command menu loading", () => {
  test("the registered /peers command shows the terminal menu with the default backend", async () => {
    const box = await sandbox();
    denyExecutableProbes(box);
    const { host, views, renders } = terminalHost(box);
    await host.start();

    const running = host.command("");
    const loaded = await Promise.race([renders.at(0), running.then(() => undefined)]);
    expect(host.notifications.items).toStrictEqual([]);
    assert(loaded !== undefined, "The command closed before rendering a menu");
    expect(menuTitle(loaded)).toBe("Peers");
    expect(selectedRow(loaded)).toMatch(/^→ Status\s+Not set up$/u);
    const view = await views.at(0);
    view.handleInput(escape);
    await running;
    expect(host.notifications.items).toStrictEqual([]);
  });

  test.each([
    {
      command: "setup",
      action: "untouched",
      input: [],
      title: "Peers › Setup",
      selected: /^→ Machine/u,
      close: [escape, escape],
    },
    {
      command: "setup",
      action: "has keyboard input",
      input: [down],
      title: "Peers",
      selected: /^→ Setup\s+Set up/u,
      close: [escape],
    },
    {
      command: "reset",
      action: "untouched",
      input: [],
      title: "Peers › Reset",
      selected: /^→ Turn off peers/u,
      close: [escape, escape],
    },
    {
      command: "reset",
      action: "has keyboard input",
      input: [down],
      title: "Peers",
      selected: /^→ Setup/u,
      close: [escape],
    },
  ] as const)(
    "loading /peers $command only auto-opens when the menu is untouched ($action)",
    async ({ command, input, title, selected, close }) => {
      const { box, path } = await menuBox(command);
      const { host, views, renders } = terminalHost(box, {
        description: "Offline gateway",
        backend: {
          acquire: async () => {
            throw new Error("A menu preview must not acquire a gateway");
          },
        },
      });
      await host.start();
      const loading = holdDoctorStat(path);
      try {
        const running = host.command(command);
        await Promise.race([
          loading.entered,
          running.then(() => {
            throw new Error("The command closed before reading its settings");
          }),
        ]);
        const view = await views.at(0);
        expect(menuTitle(render(view))).toBe("Peers");
        expect(render(view)).toContain("Checking…");
        for (const key of input) {
          view.handleInput(key);
        }
        expect(menuTitle(render(view))).toBe("Peers");
        const from = renders.items.length;
        loading.release();
        const loaded = await renders.at(from);
        expect(menuTitle(loaded)).toBe(title);
        expect(selectedRow(loaded)).toMatch(selected);
        expect(loaded).not.toContain("Checking…");
        expect(views.items).toStrictEqual([view]);
        expect(host.consents.items).toStrictEqual([]);
        expect(host.reports.items).toStrictEqual([]);
        expect(host.notifications.items).toStrictEqual([]);
        for (const key of close) {
          view.handleInput(key);
        }
        await running;
      } finally {
        loading.restore();
      }
    },
  );
});
