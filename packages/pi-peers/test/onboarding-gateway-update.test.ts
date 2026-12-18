import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GatewayClient } from "../adapter/client.js";
import { freshId } from "../adapter/transport.js";
import {
  applyLocal,
  readManaged,
  reloadManagedLauncher,
  setupPaths,
} from "../onboarding/backend.js";
import type { SetupBackend } from "../onboarding/backend.js";
import type { GatewayCatalog } from "../onboarding/catalog.js";
import { GATEWAY_REMOTE_SETUP_CAPABILITIES } from "../onboarding/catalog.js";
import { gatewayEnvironment, gatewayVersion } from "../onboarding/managed.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import { prepareSetup } from "../onboarding/setup.js";
import type { ActivatePlan } from "../onboarding/upgrade.js";
import {
  builtGateway,
  dialog,
  nativeFixture,
  nativeIncarnation,
  noPins,
  seedManagedFixture,
  setupCommand,
  stopManagedFixture,
  writeStoppableGateway,
} from "./onboarding-fixtures.js";

async function oldGateway(root: string, real: string) {
  const executable = join(root, "pi-gateway-old");
  const calls = join(root, "old-gateway-calls");

  const version = JSON.stringify({
    name: "pi-gateway",
    version: "0.0.1",
    wireVersions: [2],
    capabilities: ["managed-on-demand-v1", ...GATEWAY_REMOTE_SETUP_CAPABILITIES],
  });

  await writeStoppableGateway(executable, real, [
    `printf '%s\\n' "$1" >> ${JSON.stringify(calls)}`,
    `if [ "$1" = "--version" ] && [ "$2" = "--json" ]; then echo '${version}'; exit 0; fi`,
  ]);

  return { executable, calls };
}

async function builtVersion(): Promise<string> {
  const version = await gatewayVersion(builtGateway);

  if (version === undefined) {
    throw new Error("The built gateway reported no version");
  }

  return version;
}

function runningGateway(live: GatewayClient, machineId: string) {
  return live.status().connected
    ? { machineId, gatewaySha256: live.registeredConfigSha256() }
    : undefined;
}

function pinning(version: string): GatewayCatalog {
  return {
    nix: null,
    native: { sourceRevision: "a".repeat(40), version, manifestSha256: "b".repeat(64) },
  };
}

async function startOlderGateway(executable: string, config: string): Promise<void> {
  const child = spawn(executable, ["--managed", "--config", config], {
    env: gatewayEnvironment(),
    stdio: ["ignore", "pipe", "inherit"],
  });
  const ready = new AbortController();
  const signal = AbortSignal.any([ready.signal, AbortSignal.timeout(5000)]);
  try {
    await Promise.race([
      once(child.stdout, "data", { signal }),
      once(child, "exit", { signal }).then(() => {
        throw new Error("Older fixture gateway exited before announcing readiness");
      }),
    ]);
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  } finally {
    ready.abort();
  }
}

async function workingGateway(root: string, executable: string, machineId: string) {
  const agent = join(root, machineId);
  await mkdir(agent, { mode: 0o700 });
  const old = await oldGateway(agent, executable);
  const selected = localPlan({ ...defaultChoices(machineId), machineId }, setupPaths(agent).socket);
  await seedManagedFixture(agent, selected, old.executable);
  const setup = await readManaged(agent, selected.adapter);
  if (setup === undefined) {
    throw new Error("Missing older gateway fixture");
  }
  const peer = { machineId, sessionId: freshId(), runtimeNonce: freshId() };
  const live = new GatewayClient({
    config: selected.adapter,
    peer,
    incoming: () => {
      throw new Error("Unexpected authored request");
    },
    statusChanged: () => undefined,
    ensureGateway: reloadManagedLauncher(agent, selected.adapter, setup),
  });

  return { agent, old, selected, setup, peer, live };
}

type WorkingGateway = Awaited<ReturnType<typeof workingGateway>>;

async function assertUpdate(
  { agent, old, selected, setup, peer, live }: WorkingGateway,
  replacement: string,
  pinned: string,
): Promise<void> {
  const catalog = pinning(pinned);
  const acquire = vi.fn<SetupBackend["acquire"]>(async () => replacement);
  const supplied = { backend: { acquire }, description: "TEST pinned gateway" };
  const activate = vi.fn<ActivatePlan>();
  const reconnect = vi.fn<(fresh?: boolean) => Promise<void>>(async (fresh) =>
    live.reconnect(undefined, fresh),
  );
  await expect(
    prepareSetup(agent, activate, supplied, reconnect, { catalog }),
  ).resolves.toMatchObject({
    value: "Update available",
  });
  await expect(prepareSetup(agent, activate, supplied, reconnect, noPins)).resolves.toMatchObject({
    value: "Manage",
  });
  expect(acquire).not.toHaveBeenCalled();

  const oldSocket = await nativeIncarnation(setup.socketPath);
  const ctx = dialog(["Update gateway", "APPLY"]);
  await setupCommand(agent, ctx, activate, supplied, reconnect, {
    catalog,
    running: () => runningGateway(live, peer.machineId),
  });
  expect(ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining(`Gateway ${pinned} installed`),
    "info",
  );
  expect(acquire).toHaveBeenCalledOnce();
  expect(reconnect.mock.calls).toHaveLength(1);
  expect(reconnect.mock.calls[0]?.[0]).toBe(true);
  expect(activate).not.toHaveBeenCalled();
  await expect(readManaged(agent, selected.adapter)).resolves.toMatchObject({
    executable: replacement,
  });
  await expect(live.discover(["local"], false)).resolves.toMatchObject({
    outcome: { tag: "ok", value: { peers: [{ peer }] } },
  });
  const calls = await readFile(old.calls, "utf8");
  expect(calls.split("\n").filter((line) => line === "--managed")).toHaveLength(1);
  expect(calls.split("\n").filter((line) => line === "--request-restart")).toHaveLength(0);
  await expect(nativeIncarnation(setup.socketPath)).resolves.not.toBe(oldSocket);
  await expect(
    prepareSetup(agent, activate, supplied, reconnect, { catalog }),
  ).resolves.toMatchObject({ value: "Manage" });
}

describe("updating a working older gateway to the pinned version", () => {
  let fixture: Awaited<ReturnType<typeof nativeFixture>>;
  let agent: string;
  let replacement: string;
  beforeEach(async () => {
    fixture = await nativeFixture();
    vi.stubEnv("HOME", fixture.root);
    agent = join(fixture.root, "agent");
    replacement = join(fixture.root, "pi-gateway-new");
    await writeStoppableGateway(replacement, fixture.executable);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  });
  test("one reviewed Update per machine restarts and reconnects only that machine's gateway", async () => {
    const pinned = await builtVersion();
    const desk = await workingGateway(fixture.root, fixture.executable, "desk");
    const laptop = await workingGateway(fixture.root, fixture.executable, "laptop");
    try {
      await Promise.all([
        startOlderGateway(desk.old.executable, desk.setup.gatewayPath),
        startOlderGateway(laptop.old.executable, laptop.setup.gatewayPath),
      ]);
      await Promise.all([desk.live.reconnect(), laptop.live.reconnect()]);
      const laptopSocket = await nativeIncarnation(laptop.setup.socketPath);
      await assertUpdate(desk, replacement, pinned);
      await expect(nativeIncarnation(laptop.setup.socketPath)).resolves.toBe(laptopSocket);
      await assertUpdate(laptop, replacement, pinned);
    } finally {
      desk.live.close();
      laptop.live.close();
      await Promise.all(
        [desk.agent, laptop.agent].map(async (dir) => stopManagedFixture(setupPaths(dir))),
      );
    }
  }, 75_000);
  test("Update reconnects after the superseded helper is pruned and separates installation from live version", async () => {
    const pinned = await builtVersion();
    const catalog = pinning(pinned);
    const desk = await workingGateway(fixture.root, fixture.executable, "desk");
    const activation = vi.fn<ActivatePlan>();
    const reconnect = vi.fn<() => Promise<void>>(async () => desk.live.reconnect(undefined, true));
    try {
      await startOlderGateway(desk.old.executable, desk.setup.gatewayPath);
      await desk.live.reconnect();
      const before = await nativeIncarnation(desk.setup.socketPath);
      const ctx = dialog(["Update gateway", "APPLY"]);
      const supplied = {
        description: "Pruned superseded fixture",
        backend: {
          acquire: async () => {
            await rm(desk.old.executable);
            return replacement;
          },
        },
      };
      const running = () => runningGateway(desk.live, desk.peer.machineId);
      await setupCommand(desk.agent, ctx, activation, supplied, reconnect, { catalog, running });
      expect(reconnect).toHaveBeenCalledOnce();
      await expect(nativeIncarnation(desk.setup.socketPath)).resolves.not.toBe(before);
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining(`Gateway ${pinned} installed`),
        "info",
      );
      const activate = dialog(["Activate saved configuration", "APPLY"]);
      await setupCommand(desk.agent, activate, activation, undefined, reconnect, {
        catalog,
        running,
      });
      expect(activate.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("running gateway version could not be verified"),
        "info",
      );
    } finally {
      desk.live.close();
      await stopManagedFixture(setupPaths(desk.agent));
    }
  }, 30_000);

  test("a lost Update request never reports the still-running binary as upgraded", async () => {
    const pinned = await builtVersion();
    const catalog = pinning(pinned);
    const desk = await workingGateway(fixture.root, fixture.executable, "desk");
    const activate = vi.fn<ActivatePlan>();
    const restart = vi.fn<() => Promise<"uncertain">>(async () => "uncertain");
    const reconnect = vi.fn<() => Promise<void>>(async () => desk.live.reconnect(undefined, true));
    try {
      await startOlderGateway(desk.old.executable, desk.setup.gatewayPath);
      await desk.live.reconnect();
      const before = await nativeIncarnation(desk.setup.socketPath);
      const supplied = {
        description: "Unacknowledged restart fixture",
        backend: { acquire: async () => replacement },
        restart,
      };
      const running = () => runningGateway(desk.live, desk.peer.machineId);
      const update = dialog(["Update gateway", "APPLY"]);
      await setupCommand(desk.agent, update, activate, supplied, reconnect, { catalog, running });
      expect(update.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("the restart was not confirmed"),
        "info",
      );
      const joining = dialog(["Activate saved configuration", "APPLY"]);
      await setupCommand(desk.agent, joining, activate, supplied, reconnect, { catalog, running });
      expect(joining.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("running gateway version could not be verified"),
        "info",
      );
      expect(restart).toHaveBeenCalledOnce();
      await expect(nativeIncarnation(desk.setup.socketPath)).resolves.toBe(before);
    } finally {
      desk.live.close();
      await stopManagedFixture(setupPaths(desk.agent));
    }
  }, 30_000);

  test("a gateway at or above the pin is not offered an update", async () => {
    const pinned = await builtVersion();
    const selected = localPlan(defaultChoices("Update"), setupPaths(agent).socket);
    await applyLocal(agent, selected, { acquire: async () => fixture.executable }, () => undefined);
    const acquire = vi.fn<SetupBackend["acquire"]>();
    const supplied = { backend: { acquire }, description: "TEST" };

    await expect(
      prepareSetup(agent, vi.fn<ActivatePlan>(), supplied, undefined, {
        catalog: pinning(pinned),
      }),
    ).resolves.toMatchObject({ value: "Manage" });
    await expect(
      prepareSetup(agent, vi.fn<ActivatePlan>(), supplied, undefined, {
        catalog: pinning("0.0.1"),
      }),
    ).resolves.toMatchObject({ value: "Manage" });
    expect(acquire).not.toHaveBeenCalled();
  });
});
