import fs, { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import type { createAdapterRuntime } from "../../adapter/runtime.js";
import { AdapterSession } from "../../adapter/session.js";
import { setupPaths } from "../../onboarding/backend.js";
import { storedOutcome } from "../../onboarding/menu/progress.js";
import { defaultChoices, localPlan } from "../../onboarding/plan.js";
import { wireDelivery } from "../support/frames.js";
import {
  extensionHost,
  gatewayStub,
  terminalMenu,
  sandbox,
  seedManaged,
  wirePeer,
} from "./support.js";
import { answer } from "./terminal-menu.ts";

type RuntimeFactory = typeof createAdapterRuntime;
type RuntimeParts = Parameters<RuntimeFactory>;
const busy = "Peers is busy with another action. Try again when it finishes.";

function fakeRuntime(parts: RuntimeParts, dispose: () => void = () => undefined) {
  const [config, peer, pi, context] = parts;
  const session = new AdapterSession(config, peer, pi, context, () => undefined);
  const status = session.status();
  const hash = vi.spyOn(session.client, "registeredConfigSha256").mockReturnValue(undefined);
  vi.spyOn(session, "status").mockReturnValue({ ...status, connected: true, status: "connected" });
  const reconnect = vi.spyOn(session, "reconnect").mockImplementation(async (_fresh, reviewed) => {
    hash.mockReturnValue(reviewed);
    session.publishStatus();
  });
  return {
    session,
    hash,
    dispose: async () => {
      dispose();
      session.close();
    },
    reconnect,
  };
}

function offline() {
  return {
    backend: {
      acquire: vi.fn<() => Promise<string>>(async () => {
        throw new Error("unexpected acquisition");
      }),
    },
    description: "Verified offline pin",
  };
}

async function absent(path: string) {
  await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
}

async function removeSettingsAfterStart(
  host: ReturnType<typeof extensionHost>,
  adapter: string,
  diagnostic: string,
) {
  if (diagnostic === "configuration or startup failed") {
    await writeFile(adapter, "{");
  }
  await host.start();
  if (diagnostic === "participation disabled") {
    const reset = host.command("reset");
    await answer(host.menu, 0, "Turn off peers");
    await reset;
  } else {
    await unlink(adapter);
  }
}

function holdOriginalDisposal(hold: () => Promise<void>): RuntimeFactory {
  return async (...args) => {
    const current = fakeRuntime(args);
    if (args[5] === false) {
      return current;
    }
    return {
      ...current,
      dispose: async () => {
        await hold();
        await current.dispose();
      },
    };
  };
}

function holdResetCompletion(ledger: string) {
  const archived = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const original = unlink;
  const spy = vi.spyOn(fs, "unlink").mockImplementation(async (path) => {
    await original(path);
    if (path === ledger) {
      archived.resolve(undefined);
      await release.promise;
    }
  });
  syncBuiltinESMExports();
  return {
    archived: archived.promise,
    release: release.resolve,
    restore: () => {
      release.resolve(undefined);
      spy.mockRestore();
      syncBuiltinESMExports();
    },
  };
}

describe("Peers menu host", () => {
  test("The default extension registers peers and an absent configuration stays read-only", async () => {
    const box = await sandbox();
    const host = extensionHost(box);
    expect([...host.commands.keys()]).toStrictEqual(["peers"]);
    await host.start();
    await host.command("status");
    expect(host.notifications.items).toStrictEqual([
      { message: expect.stringContaining("not enabled") as unknown, level: "info" },
    ]);
    expect(host.statuses.items).toStrictEqual([]);
    expect(host.menu.screens).toStrictEqual([]);
    await absent(box.agentDir);
  });

  test.each(["enabled", "participation disabled", "configuration or startup failed"] as const)(
    "a new session without settings does not inherit the %s diagnostic",
    async (diagnostic) => {
      const box = await sandbox();
      const stub = await gatewayStub(box);
      const { paths } = await seedManaged(box, stub.executable);
      const host = extensionHost(box, {
        setup: { ...offline(), runtime: async (...args) => fakeRuntime(args) },
      });
      await removeSettingsAfterStart(host, paths.adapter, diagnostic);
      await host.shutdown("new");
      await host.start();
      await host.command("status");
      expect(host.notifications.items.at(-1)?.message).toContain(
        "Diagnostic: not enabled (no user-agent pi-peers.json)",
      );
    },
  );

  test("original runtime disposal cannot set enabled after shutdown and a new session", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const { paths } = await seedManaged(box, stub.executable);
    const disposing = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const runtime = holdOriginalDisposal(async () => {
      disposing.resolve(undefined);
      await release.promise;
    });
    const host = extensionHost(box, {
      menu: terminalMenu(box.signal, { keepResult: true }),
      setup: { ...offline(), runtime },
    });
    await host.start();
    const command = host.command("setup");
    await answer(host.menu, 0, "Label: desk");
    await answer(host.menu, 1, "Renamed peer");
    await answer(host.menu, 2, "Apply: Ready");
    await answer(host.menu, 3, "Apply");
    await disposing.promise;
    await host.shutdown("new");
    await unlink(paths.adapter);
    await host.start();
    release.resolve(undefined);
    await command;
    await host.command("status");
    expect(host.notifications.items.at(-1)?.message).toContain(
      "Diagnostic: not enabled (no user-agent pi-peers.json)",
    );
  });

  test("Reset disposal cannot set participation disabled after shutdown and a new session", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    await seedManaged(box, stub.executable);
    const disposing = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const hold = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    hold.mockImplementationOnce(async () => {
      disposing.resolve(undefined);
      await release.promise;
    });
    const host = extensionHost(box, {
      menu: terminalMenu(box.signal, { keepResult: true }),
      setup: { ...offline(), runtime: holdOriginalDisposal(hold) },
    });
    await host.start();
    const reset = host.command("reset");
    await answer(host.menu, 0, "Turn off peers");
    await disposing.promise;
    await host.shutdown("new");
    await host.start();
    release.resolve(undefined);
    await reset;
    await host.command("status");
    expect(host.notifications.items.at(-1)?.message).toContain(
      "Diagnostic: not enabled (no user-agent pi-peers.json)",
    );
  });

  test("Reset finishing after session shutdown leaves the new runtime open", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const { paths } = await seedManaged(box, stub.executable);
    const disposed: Array<string> = [];
    const host = extensionHost(box, {
      menu: terminalMenu(box.signal, { keepResult: true }),
      setup: {
        ...offline(),
        runtime: async (...args) =>
          fakeRuntime(args, () => {
            disposed.push(args[0].machineId);
          }),
      },
    });
    await host.start();
    const pending = holdResetCompletion(join(paths.directory, "reset.json"));
    try {
      const reset = host.command("reset");
      await answer(host.menu, 0, "Turn off peers");
      await pending.archived;
      await absent(paths.adapter);
      await host.shutdown("new");
      const next = localPlan(defaultChoices("new-desk"), paths.socket);
      await writeFile(paths.adapter, JSON.stringify(next.adapter), { mode: 0o600 });
      await host.start();
      await host.command("status");
      expect(host.notifications.items.at(-1)?.message).toContain("new-desk");
      pending.release(undefined);
      await reset;
      expect(disposed).toStrictEqual(["desk"]);
    } finally {
      pending.restore();
    }
  });

  test.each(["print", "json", "rpc"] as const)(
    "Setup and Reset refuse to open in %s mode",
    async (mode) => {
      const box = await sandbox();
      const setup = offline();
      const host = extensionHost(box, { mode, setup });
      await host.start();
      await host.command("setup");
      await host.command("reset");
      expect(host.notifications.items).toStrictEqual([
        { message: "/peers setup needs Pi's terminal UI.", level: "warning" },
        { message: "/peers reset needs Pi's terminal UI.", level: "warning" },
      ]);
      expect(host.menu.screens).toStrictEqual([]);
      expect(host.consents.items).toStrictEqual([]);
      expect(setup.backend.acquire).not.toHaveBeenCalled();
      await absent(box.agentDir);
    },
  );

  test("Closing terminal setup without Apply changes nothing", async () => {
    const box = await sandbox();
    const setup = offline();
    const host = extensionHost(box, { setup });
    await host.start();
    const command = host.command("setup");
    const form = await answer(host.menu, 0, undefined);
    expect(form.title).toMatch(/^Setup/u);
    expect(form).toMatchObject({ choices: expect.arrayContaining(["Apply: Ready"]) as unknown });
    await command;
    expect(host.notifications.items).toStrictEqual([]);
    expect(host.reports.items).toStrictEqual([]);
    expect(host.consents.items).toStrictEqual([]);
    expect(setup.backend.acquire).not.toHaveBeenCalled();
    await absent(box.agentDir);
  });

  test.each(["missing state", "regular file"])(
    "Reset reports no targets and offers no consent for %s",
    async (state) => {
      await expectNoResetTarget(state);
    },
  );

  test("Explicit reconnect without settings emits one plain notice and no consent", async () => {
    const box = await sandbox();
    const host = extensionHost(box, { setup: offline() });
    await host.start();
    await host.command("reconnect");
    expect(host.notifications.items).toStrictEqual([
      {
        level: "error",
        message: expect.stringMatching(/^Reconnect failed: [^.!?]+\. [^!?]+\.$/u) as unknown,
      },
    ]);
    expect(host.notifications.items[0]?.message).not.toMatch(
      /generation|bounded|replayed|accounting/u,
    );
    expect(host.consents.items).toStrictEqual([]);
    expect(host.menu.screens).toStrictEqual([]);
    await absent(box.agentDir);
  });

  test.each(["exclusive", "shutdown in acquisition", "shutdown in runtime creation"] as const)(
    "An approved fresh Apply respects session ownership: %s",
    async (scenario) => {
      await expectFreshOwnership(scenario);
    },
  );

  test.each(["Apply", "Reconnect", "Turn off peers"] as const)(
    "A held %s confirmation cannot borrow another action's ownership",
    async (choice) => {
      await expectHeldConsent(choice);
    },
  );

  test("a held Apply cannot proceed after a rival action has already finished", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const { paths } = await seedManaged(box, stub.executable);
    const original = await readFile(paths.adapter);
    const setup = offline();
    const host = extensionHost(box, {
      setup: { ...setup, runtime: async (...args) => fakeRuntime(args) },
    });
    await host.start();
    const pending = host.command("setup");
    await answer(host.menu, 0, "Label: desk");
    await answer(host.menu, 1, "Renamed");
    await answer(host.menu, 2, "Apply: Ready");
    const stale = await host.menu.screen(3);
    await host.command("reconnect");
    stale.answer("Apply");
    await pending;
    expect(host.notifications.items.at(-1)).toStrictEqual({
      message: "Peers changed while this menu was open. Reopen it to review the current settings.",
      level: "warning",
    });
    expect(host.consents.items).toStrictEqual([]);
    expect(host.reports.items).toStrictEqual([]);
    expect(setup.backend.acquire).not.toHaveBeenCalled();
    await expect(readFile(paths.adapter)).resolves.toStrictEqual(original);
  });

  test("a confirmation from an ended session cannot start Apply after a new session opens", async () => {
    const box = await sandbox();
    const setup = offline();
    const host = extensionHost(box, { setup });
    await host.start();
    const pending = host.command("setup");
    await answer(host.menu, 0, "Apply: Ready");
    const prompt = await host.menu.screen(1);
    await host.shutdown("new");
    await host.start();
    expect(prompt.signal?.aborted).toBe(true);
    prompt.answer("Apply");
    await pending;
    expect(host.consents.items).toStrictEqual([]);
    expect(host.reports.items).toStrictEqual([]);
    expect(setup.backend.acquire).not.toHaveBeenCalled();
    await absent(box.agentDir);
  });

  test.each([false, true])(
    "Keep and reconnect uses saved or current settings without setup progress (active runtime: %s)",
    async (active) => {
      await expectKeepReconnect(active);
    },
  );
  test.each([
    {
      idleOnApply: true,
      idleAfterRegistration: true,
      expected: [
        "consent:Apply",
        "create",
        "register",
        "claim",
        "dispose:original",
        "finish:active",
      ],
    },
    {
      idleOnApply: true,
      idleAfterRegistration: false,
      expected: ["consent:Apply", "create", "register", "dispose:candidate", "finish:pending"],
    },
    {
      idleOnApply: false,
      idleAfterRegistration: false,
      expected: ["consent:Apply", "finish:pending"],
    },
  ])(
    "Manage claims the edited runtime only if Pi stays idle (idle on Apply: $idleOnApply, after registration: $idleAfterRegistration)",
    async (scenario) => {
      await expectReplacement(scenario);
    },
  );
  test("An approved Reset owns the session until disposal completes and rejects a held Reconnect", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const { paths } = await seedManaged(box, stub.executable);
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const trace: Array<string> = [];
    const runtime: RuntimeFactory = async (...args) => {
      const current = fakeRuntime(args);
      current.reconnect.mockImplementation(async () => {
        trace.push("start:Reconnect");
      });
      return {
        ...current,
        dispose: async () => {
          trace.push("start:Disable");
          entered.resolve(undefined);
          await release.promise;
          await current.dispose();
        },
      };
    };
    const setup = offline();
    const host = extensionHost(box, {
      setup: {
        ...setup,
        runtime,
        observe: { consented: (action) => trace.push(`consent:${action}`) },
      },
    });
    await host.start();
    const losing = host.command("");
    await answer(host.menu, 0, "Reconnect");
    const stale = await host.menu.screen(1);
    const winner = terminalMenu();
    const winning = host.command("reset", winner);
    const reset = await winner.screen(0);
    expect(trace).toStrictEqual([]);
    reset.answer("Turn off peers");
    await entered.promise;
    stale.answer("Reconnect");
    expect(stale.title).toContain("Retry connecting this Pi. It never restarts a shared gateway.");
    await losing;
    expect(trace).toStrictEqual(["consent:Disable", "start:Disable"]);
    release.resolve(undefined);
    await winning;
    const reports = host.reports.items.map(({ data }) => storedOutcome(data)?.headline);
    expect(reports).toStrictEqual(["✓ Peers turned off"]);
    trace.push(...reports.map(() => "finish:Disable"));
    expect(trace).toStrictEqual(["consent:Disable", "start:Disable", "finish:Disable"]);
    await absent(paths.adapter);
    expect(setup.backend.acquire).not.toHaveBeenCalled();
  });

  test("Explicit reconnect keeps the registered connection, unread inbox and saved settings", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const { paths, config } = await seedManaged(box, stub.executable);
    const original = await readFile(paths.adapter);
    const wire = await wirePeer(box, config.socketPath);
    const setup = offline();
    const restart = vi.fn<() => never>();
    const host = extensionHost(box, { setup: { ...setup, restart } });
    await host.start();
    const { frame, reply: register, connection } = await wire.registration(0);
    const identity = {
      machineId: config.machineId,
      sessionId: frame.sessionId,
      runtimeNonce: frame.runtimeNonce,
    };
    register({ tag: "ok", value: { peer: identity, scopeIds: ["local"] } });
    await host.statuses.matching(({ text }) => text?.startsWith("peers ✓") === true);
    const delivery = wireDelivery(1);
    connection.send({
      ...delivery,
      from: { ...delivery.from, machineId: config.machineId },
      to: identity,
      scopeId: "local",
    });
    const admission = await wire.frame(1);
    expect(admission.frame).toMatchObject({
      op: "result",
      forOp: "deliver",
      outcome: { tag: "admitted" },
    });
    await host.messages.at(0);
    await host.command("reconnect");
    await host.command("status");
    expect(host.notifications.items.map(({ message }) => message)).toStrictEqual([
      expect.stringContaining("✓ Reconnected"),
      expect.stringContaining("Inbox: 1"),
    ]);
    expect(wire.frames.map(({ frame: observed }) => observed.op)).toStrictEqual([
      "register",
      "result",
    ]);
    expect(host.messages.items).toHaveLength(1);
    expect(host.consents.items).toStrictEqual([]);
    expect(host.menu.screens).toStrictEqual([]);
    expect(restart).not.toHaveBeenCalled();
    expect(setup.backend.acquire).not.toHaveBeenCalled();
    await expect(readFile(paths.adapter)).resolves.toStrictEqual(original);
  });

  test("Shutdown silences a Doctor already checking the gateway and later commands from the old session", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box, { version: { hold: true } });
    await seedManaged(box, stub.executable);
    const host = extensionHost(box, {
      setup: { ...offline(), runtime: async (...args) => fakeRuntime(args) },
    });
    await host.start();
    const diagnosis = host.command("doctor");
    await expect(stub.called(0)).resolves.toStrictEqual(["--version", "--json"]);
    const status = host.command("status");
    await host.shutdown();
    await stub.releaseVersion();
    await Promise.all([diagnosis, status]);
    await host.command("doctor");
    expect(host.notifications.items).toStrictEqual([]);
  });
});

async function expectNoResetTarget(state: string) {
  const box = await sandbox();
  const setup = offline();
  const directory = setupPaths(box.agentDir).directory;
  if (state === "regular file") {
    await mkdir(box.agentDir, { mode: 0o700 });
    await writeFile(directory, "not a directory", { mode: 0o600 });
  }
  const host = extensionHost(box, { setup });
  await host.start();
  await host.command("reset");
  await host.command("status");
  expect(host.notifications.items).toStrictEqual([
    { message: "Nothing to reset: peers is not set up.", level: "info" },
    { message: expect.stringContaining("not enabled") as unknown, level: "info" },
  ]);
  expect(host.menu.screens).toStrictEqual([]);
  expect(host.consents.items).toStrictEqual([]);
  expect(host.reports.items).toStrictEqual([]);
  expect(setup.backend.acquire).not.toHaveBeenCalled();
  const contents = await readFile(directory, "utf8").catch((error: unknown) => error);
  const missing: unknown = expect.objectContaining({ code: "ENOENT" });
  const expected = state === "missing state" ? missing : "not a directory";
  expect(contents).toStrictEqual(expected);
}

async function expectFreshOwnership(
  scenario: "exclusive" | "shutdown in acquisition" | "shutdown in runtime creation",
) {
  const box = await sandbox();
  const stub = await gatewayStub(box);
  const acquisitionEntered = Promise.withResolvers<undefined>();
  const acquired = Promise.withResolvers<string>();
  const creationEntered = Promise.withResolvers<undefined>();
  const allowCreation = Promise.withResolvers<undefined>();
  const disposed = vi.fn<() => never>();
  const trace: Array<string> = [];
  const runtime = vi.fn<RuntimeFactory>(async (...args) => {
    trace.push("create");
    const result = fakeRuntime(args, disposed);
    result.session.publishStatus();
    creationEntered.resolve(undefined);
    await allowCreation.promise;
    return result;
  });
  const acquire = vi.fn<() => Promise<string>>(async () => {
    trace.push("start:Apply");
    acquisitionEntered.resolve(undefined);
    return acquired.promise;
  });
  const host = extensionHost(box, {
    setup: {
      runtime,
      backend: { acquire },
      description: "Offline verified pin",
      observe: { consented: (action) => trace.push(`consent:${action}`) },
    },
  });
  await host.start();
  const command = host.command("setup");
  await answer(host.menu, 0, "Apply: Ready");
  await answer(host.menu, 1, "Apply");
  await acquisitionEntered.promise;
  expect(trace).toStrictEqual(["consent:Apply", "start:Apply"]);
  expectSettingUp(host);
  if (scenario === "exclusive") {
    await expectBusyMenus(host, trace);
  } else if (scenario === "shutdown in acquisition") {
    await host.shutdown();
  }
  acquired.resolve(stub.executable);
  if (scenario !== "shutdown in acquisition") {
    await creationEntered.promise;
    expectSettingUp(host);
    if (scenario === "shutdown in runtime creation") {
      await host.shutdown();
    }
    allowCreation.resolve(undefined);
  }
  if (scenario === "exclusive") {
    await expectClaimAndShutdown(host, command, trace, disposed);
  } else {
    await expectNoClaimAfterShutdown(
      host,
      command,
      runtime,
      disposed,
      scenario === "shutdown in acquisition" ? 0 : 1,
    );
  }
  expect(acquire).toHaveBeenCalledTimes(1);
  expect(host.consents.items).toStrictEqual(["Apply"]);
  expect(
    stub.calls().filter(([arg]) => arg === "--managed" || arg === "--request-restart"),
  ).toStrictEqual([]);
  await expect(stat(setupPaths(box.agentDir).adapter)).resolves.toMatchObject({
    mode: expect.any(Number) as unknown,
  });
}

async function expectHeldConsent(staleChoice: "Apply" | "Reconnect" | "Turn off peers") {
  const box = await sandbox();
  const stub = await gatewayStub(box);
  const { paths } = await seedManaged(box, stub.executable);
  const original = await readFile(paths.adapter);
  const entered = Promise.withResolvers<undefined>();
  const released = Promise.withResolvers<undefined>();
  const trace: Array<string> = [];
  const restart = vi.fn<() => never>();
  const runtime = vi.fn<RuntimeFactory>(async (...args) => {
    const result = fakeRuntime(args);
    result.reconnect.mockImplementation(async () => {
      trace.push("start:Reconnect");
      entered.resolve(undefined);
      await released.promise;
    });
    return result;
  });
  const host = extensionHost(box, {
    setup: {
      ...offline(),
      runtime,
      restart,
      observe: { consented: (action) => trace.push(`consent:${action}`) },
    },
  });
  await host.start();
  let index = 0;
  const pending = host.command(
    { Apply: "setup", "Turn off peers": "reset", Reconnect: "" }[staleChoice],
  );
  if (staleChoice === "Apply") {
    await answer(host.menu, index++, "Label: desk");
    await answer(host.menu, index++, "Renamed");
    await answer(host.menu, index++, "Apply: Ready");
  } else if (staleChoice === "Reconnect") {
    await answer(host.menu, index++, "Reconnect");
  }
  const stale = await host.menu.screen(index);
  expect(stale).toMatchObject({ choices: ["Back", staleChoice], permission: true });
  const winner = terminalMenu();
  const winning = host.command("", winner);
  await answer(winner, 0, "Reconnect");
  await answer(winner, 1, "Reconnect");
  await entered.promise;
  stale.answer(staleChoice);
  await pending;
  expect(host.notifications.items).toStrictEqual([{ level: "warning", message: busy }]);
  expect(trace).toStrictEqual(["consent:Reconnect", "start:Reconnect"]);
  released.resolve(undefined);
  await winning;
  const report = storedOutcome(host.reports.items[0]?.data);
  trace.push(`finish:${report?.ok === true ? "Reconnect" : "failed"}`);
  expect(trace).toStrictEqual(["consent:Reconnect", "start:Reconnect", "finish:Reconnect"]);
  expect(host.reports.items).toHaveLength(1);
  expect(host.consents.items).toStrictEqual(["Reconnect"]);
  expect(restart).not.toHaveBeenCalled();
  expect(runtime).toHaveBeenCalledTimes(1);
  await expect(readFile(paths.adapter)).resolves.toStrictEqual(original);
}

async function expectKeepReconnect(active: boolean) {
  const box = await sandbox();
  const stub = await gatewayStub(box);
  const { paths } = await seedManaged(box, stub.executable);
  const original = await readFile(paths.adapter);
  const trace: Array<string> = [];
  const restart = vi.fn<() => never>();
  const runtime = vi.fn<RuntimeFactory>(async (...args) => {
    const result = fakeRuntime(args);
    result.reconnect.mockImplementation(async () => {
      trace.push("start:Reconnect");
    });
    return result;
  });
  const host = extensionHost(box, {
    setup: {
      ...offline(),
      runtime,
      restart,
      observe: { consented: (action) => trace.push(`consent:${action}`) },
    },
  });
  if (active) {
    await host.start();
  }
  const command = host.command("setup");
  await answer(host.menu, 0, "Keep and reconnect");
  await answer(host.menu, 1, "Reconnect");
  await command;
  const result = storedOutcome(host.reports.items[0]?.data);
  trace.push(`finish:${result?.ok === true ? "Reconnect" : "failed"}`);
  expect(trace).toStrictEqual(["consent:Reconnect", "start:Reconnect", "finish:Reconnect"]);
  expect(result?.headline).toBe(
    active
      ? "✓ Reconnected with this Pi’s current settings"
      : "✓ Connected with the saved settings",
  );
  expect(host.statuses.items.map(({ text }) => text)).not.toContain("peers ⋯ setting up");
  expect(runtime).toHaveBeenCalledTimes(1);
  expect(restart).not.toHaveBeenCalled();
  await expect(readFile(paths.adapter)).resolves.toStrictEqual(original);
}

async function expectBusyMenus(host: ReturnType<typeof extensionHost>, trace: Array<string>) {
  await host.command("setup");
  await host.command("reset");
  await host.command("reconnect");
  expect(host.notifications.items).toStrictEqual(
    Array.from({ length: 3 }, () => ({ level: "warning", message: busy })),
  );
  const visitor = terminalMenu();
  const viewing = host.command("", visitor);
  const root = await answer(visitor, 0, "Setup: Applying…");
  expect(root).toMatchObject({
    choices: [
      "Status: Not set up",
      "Setup: Applying…",
      "Doctor",
      "Reconnect: Not set up",
      "Reset: Busy",
    ],
  });
  await answer(visitor, 1, "Reset: Busy");
  await answer(visitor, 2, "Reconnect: Not set up");
  await answer(visitor, 3, "Status: Not set up");
  const status = await answer(visitor, 4, "Back");
  expect(status.title).toContain("not enabled");
  await answer(visitor, 5, "Doctor");
  const doctor = await answer(visitor, 6, "Back");
  expect(doctor.title).toMatch(/^Doctor/u);
  await answer(visitor, 7, undefined);
  await viewing;
  expect(trace).toStrictEqual(["consent:Apply", "start:Apply"]);
}

function expectSettingUp(host: ReturnType<typeof extensionHost>) {
  expect(host.statuses.items.filter(({ key }) => key === "peers")).toStrictEqual([
    { key: "peers", text: "peers ⋯ setting up" },
  ]);
}

async function expectClaimAndShutdown(
  host: ReturnType<typeof extensionHost>,
  command: Promise<void>,
  trace: Array<string>,
  disposed: () => void,
) {
  await command;
  const report = storedOutcome(host.reports.items[0]?.data);
  trace.push(`finish:${report?.ok === true ? "Apply" : "failed"}`);
  expect(trace).toStrictEqual(["consent:Apply", "start:Apply", "create", "finish:Apply"]);
  expect(report?.headline).toMatch(/^✓ Peers set up — connected as /u);
  expect(host.reports.items).toHaveLength(1);
  expect(host.statuses.items.at(-1)?.text).toMatch(/^peers ✓/u);
  const published = [...host.statuses.items];
  const noticed = [...host.notifications.items];
  await host.shutdown();
  await host.command("doctor");
  expect(host.statuses.items).toStrictEqual(published);
  expect(host.notifications.items).toStrictEqual(noticed);
  expect(disposed).toHaveBeenCalledTimes(1);
  await host.start();
  expect(host.statuses.items.at(-1)?.text).toMatch(/^peers ✓/u);
  await host.shutdown("reload");
  expect(host.statuses.items.at(-1)).toStrictEqual({ key: "peers", text: undefined });
  expect(disposed).toHaveBeenCalledTimes(2);
}

async function expectNoClaimAfterShutdown(
  host: ReturnType<typeof extensionHost>,
  command: Promise<void>,
  runtime: RuntimeFactory,
  disposed: () => void,
  count: number,
) {
  expect(host.menu.screens).toHaveLength(2);
  await command;
  expect(host.notifications.items).toStrictEqual([]);
  expect(host.reports.items).toStrictEqual([]);
  expectSettingUp(host);
  expect(runtime).toHaveBeenCalledTimes(count);
  expect(disposed).toHaveBeenCalledTimes(count);
}

async function expectReplacement(scenario: {
  idleOnApply: boolean;
  idleAfterRegistration: boolean;
  expected: ReadonlyArray<string>;
}) {
  const box = await sandbox();
  const stub = await gatewayStub(box);
  const { paths } = await seedManaged(box, stub.executable);
  const gateway = await readFile(paths.gateway);
  const trace: Array<string> = [];
  const registration = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const first = Promise.withResolvers<ReturnType<typeof fakeRuntime>>();
  const candidate = Promise.withResolvers<ReturnType<typeof fakeRuntime>>();
  const runtime = vi.fn<RuntimeFactory>(async (...args) => {
    const starting = args[5] !== false;
    const current = fakeRuntime(
      args,
      vi.fn<() => void>(() => {
        trace.push(starting ? "dispose:original" : "dispose:candidate");
      }),
    );
    if (starting) {
      first.resolve(current);
      return current;
    }
    candidate.resolve(current);
    trace.push("create");
    const publish = current.session.publishStatus.bind(current.session);
    vi.spyOn(current.session, "publishStatus").mockImplementation(() => {
      if (args[3](current.session) !== undefined) {
        trace.push("claim");
      }
      publish();
    });
    current.reconnect.mockImplementation(async (_fresh, reviewed) => {
      trace.push("register");
      current.hash.mockReturnValue(reviewed);
      current.session.publishStatus();
      registration.resolve(undefined);
      await release.promise;
    });
    return current;
  });
  const setup = offline();
  const host = extensionHost(box, {
    setup: {
      ...setup,
      runtime,
      observe: { consented: (action) => trace.push(`consent:${action}`) },
    },
  });
  await host.start();
  const original = await first.promise;
  host.setIdle(scenario.idleOnApply);
  const command = host.command("setup");
  await answer(host.menu, 0, "Label: desk");
  await answer(host.menu, 1, "Renamed peer");
  expect(trace).toStrictEqual([]);
  await answer(host.menu, 2, "Apply: Ready");
  await answer(host.menu, 3, "Apply");
  if (scenario.idleOnApply) {
    await registration.promise;
    await expectProvisionalIdentity(original, candidate.promise, trace);
    host.setIdle(scenario.idleAfterRegistration);
    release.resolve(undefined);
  }
  await command;
  const report = storedOutcome(host.reports.items[0]?.data);
  trace.push(`finish:${report?.ok === true ? "active" : "pending"}`);
  expect(trace).toStrictEqual(scenario.expected);
  expect(runtime).toHaveBeenCalledTimes(scenario.idleOnApply ? 2 : 1);
  expect(report?.headline).toBe(
    scenario.idleAfterRegistration
      ? "✓ Settings changed — connected as desk"
      : "! Settings saved but not active yet",
  );
  expect(report?.next?.includes("This Pi is busy and was not replaced")).toBe(
    !scenario.idleAfterRegistration,
  );
  const saved: unknown = JSON.parse(await readFile(paths.adapter, "utf8"));
  expect(saved).toMatchObject({ machineId: "desk", label: "Renamed peer" });
  await expect(readFile(paths.gateway)).resolves.toStrictEqual(gateway);
  expect(host.messages.items).toStrictEqual([]);
  expect(setup.backend.acquire).not.toHaveBeenCalled();
}

async function expectProvisionalIdentity(
  original: ReturnType<typeof fakeRuntime>,
  candidate: Promise<ReturnType<typeof fakeRuntime>>,
  trace: Array<string>,
) {
  expect(trace).toStrictEqual(["consent:Apply", "create", "register"]);
  const next = await candidate;
  expect(next.session.peer.sessionId).toBe(original.session.peer.sessionId);
  expect(next.session.peer.machineId).toBe(original.session.peer.machineId);
  expect(next.session.peer.runtimeNonce).not.toBe(original.session.peer.runtimeNonce);
}
