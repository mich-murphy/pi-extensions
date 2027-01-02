import { constants } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { describe, expect, test, vi } from "vitest";
import { setupPaths } from "../onboarding/backend.js";
import { extensionHost, sandbox, terminalMenu } from "./onboarding/support.js";
import type { Sandbox } from "./onboarding/support.js";

function holdSetupRead(path: string) {
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const lstat = fs.lstat;
  const gate = vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
    if (args[0] === path) {
      entered.resolve(undefined);
      await release.promise;
    }
    return lstat(...args);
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

async function seedResetTarget(box: Sandbox) {
  const paths = setupPaths(box.agentDir);
  await fs.mkdir(paths.directory, { recursive: true, mode: 0o700 });
  await fs.writeFile(paths.gateway, "{}", { mode: 0o600 });
}

describe("Peers command menu loading", () => {
  test("the registered command opens native dialogs with the default backend", async () => {
    const box = await sandbox();
    denyExecutableProbes(box);
    const host = extensionHost(box);
    await host.start();
    const pending = host.command("");
    const root = await host.menu.screen(0);
    expect(root).toMatchObject({
      title: "Peers",
      choices: expect.arrayContaining(["Status: Not set up"]) as unknown,
    });
    root.answer(undefined);
    await pending;
    expect(host.notifications.items).toStrictEqual([]);
  });

  test.each([
    {
      action: "setup",
      title: /^Setup/u,
      prepare: async (box: Sandbox) => {
        denyExecutableProbes(box);
      },
    },
    { action: "reset", title: /^Review Turn off peers/u, prepare: seedResetTarget },
  ])("/peers $action shows loading before its first dialog", async ({ action, title, prepare }) => {
    const box = await sandbox();
    const paths = setupPaths(box.agentDir);
    await prepare(box);
    const host = extensionHost(box);
    const loading = holdSetupRead(paths.adapter);
    try {
      const pending = host.command(action);
      await loading.entered;
      expect(host.menu.screens).toStrictEqual([]);
      expect(host.statuses.items).toContainEqual({
        key: "peers-loading",
        text: "peers ⋯ checking setup",
      });
      loading.release();
      const dialog = await host.menu.screen(0);
      expect(dialog.title).toMatch(title);
      expect(host.statuses.items.at(-1)).toStrictEqual({ key: "peers-loading", text: undefined });
      dialog.answer(undefined);
      await pending;
      expect(host.consents.items).toStrictEqual([]);
      expect(host.reports.items).toStrictEqual([]);
    } finally {
      loading.restore();
    }
  });

  test("aborting during loading does not open a late Setup dialog", async () => {
    const box = await sandbox();
    denyExecutableProbes(box);
    const abort = new AbortController();
    const menu = terminalMenu(abort.signal);
    const host = extensionHost(box, { menu });
    const gate = holdSetupRead(setupPaths(box.agentDir).adapter);
    try {
      const pending = host.command("setup");
      await gate.entered;
      abort.abort();
      gate.release();
      await pending;
      expect(menu.screens).toStrictEqual([]);
      expect(host.statuses.items.at(-1)).toStrictEqual({ key: "peers-loading", text: undefined });
    } finally {
      gate.restore();
    }
  });
});
