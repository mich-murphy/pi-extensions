import { existsSync } from "node:fs";
import { copyFile, chmod, readFile, rm, writeFile } from "node:fs/promises";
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
import { gatewayVersion } from "../onboarding/managed.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import { prepareSetup } from "../onboarding/setup.js";
import type { ActivatePlan } from "../onboarding/upgrade.js";
import {
  builtGateway,
  dialog,
  nativeFixture,
  nativeIncarnation,
  nativeUntil,
  noPins,
  setupCommand,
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

  await writeFile(
    executable,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$1" >> ${JSON.stringify(calls)}`,
      `if [ "$1" = "--version" ] && [ "$2" = "--json" ]; then echo '${version}'; exit 0; fi`,
      `exec ${JSON.stringify(real)} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o500 },
  );

  return { executable, calls };
}

async function builtVersion(): Promise<string> {
  const version = await gatewayVersion(builtGateway);

  if (version === undefined) {
    throw new Error("The built gateway reported no version");
  }

  return version;
}

function pinning(version: string): GatewayCatalog {
  return {
    nix: null,
    native: { sourceRevision: "a".repeat(40), version, manifestSha256: "b".repeat(64) },
  };
}

describe("updating a working older gateway to the pinned version", () => {
  let fixture: Awaited<ReturnType<typeof nativeFixture>>;
  let agent: string;
  beforeEach(async () => {
    fixture = await nativeFixture();
    vi.stubEnv("HOME", fixture.root);
    agent = join(fixture.root, "agent");
  });
  afterEach(async () => {
    await nativeUntil(async () => !existsSync(setupPaths(agent).socket));
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  });
  test("Update records the new program without interrupting the old gateway and uses it next start", async () => {
    const pinned = await builtVersion();
    const catalog = pinning(pinned);
    const old = await oldGateway(fixture.root, fixture.executable);
    const selected = localPlan(defaultChoices("Update"), setupPaths(agent).socket);

    const setup = await applyLocal(
      agent,
      selected,
      { acquire: async () => old.executable },
      () => undefined,
    );

    const peer = {
      machineId: selected.adapter.machineId,
      sessionId: freshId(),
      runtimeNonce: freshId(),
    };

    const live = new GatewayClient({
      config: selected.adapter,
      peer,
      incoming: () => {
        throw new Error("Unexpected authored request");
      },
      statusChanged: () => undefined,
      ensureGateway: reloadManagedLauncher(agent, selected.adapter, setup),
    });

    const replacement = join(fixture.root, "pi-gateway-new");
    await copyFile(builtGateway, replacement);
    await chmod(replacement, 0o500);
    const acquire = vi.fn<SetupBackend["acquire"]>(async () => replacement);
    const supplied = { backend: { acquire }, description: "TEST pinned gateway" };
    const activate = vi.fn<ActivatePlan>();

    const reconnect = vi.fn<(fresh?: boolean) => Promise<void>>(async (fresh) =>
      live.reconnect(undefined, fresh),
    );

    try {
      await live.reconnect();
      await expect(
        prepareSetup(agent, activate, supplied, reconnect, { catalog }),
      ).resolves.toMatchObject({ value: "Update available" });
      await expect(
        prepareSetup(agent, activate, supplied, reconnect, noPins),
      ).resolves.toMatchObject({ value: "Manage" });
      expect(acquire).not.toHaveBeenCalled();

      const oldSocket = await nativeIncarnation(setup.socketPath);
      const ctx = dialog(["Update gateway", "APPLY"]);
      await setupCommand(agent, ctx, activate, supplied, reconnect, { catalog });
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining(`Gateway ${pinned} installed`),
        "info",
      );
      expect(acquire).toHaveBeenCalledOnce();
      expect(reconnect).not.toHaveBeenCalled();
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
      await expect(nativeIncarnation(setup.socketPath)).resolves.toBe(oldSocket);
      live.close();
      await nativeUntil(async () => !existsSync(setup.socketPath));
      const next = new GatewayClient({
        config: selected.adapter,
        peer,
        incoming: () => {
          throw new Error("Unexpected authored request");
        },
        statusChanged: () => undefined,
        ensureGateway: reloadManagedLauncher(agent, selected.adapter, setup),
      });
      try {
        await next.reconnect();
        await expect(nativeIncarnation(setup.socketPath)).resolves.not.toBe(oldSocket);
        await expect(next.discover(["local"], false)).resolves.toMatchObject({
          outcome: { tag: "ok", value: { peers: [{ peer }] } },
        });
        await expect(readFile(old.calls, "utf8")).resolves.toBe(calls);
      } finally {
        next.close();
      }
      await expect(
        prepareSetup(agent, activate, supplied, reconnect, { catalog }),
      ).resolves.toMatchObject({ value: "Manage" });
    } finally {
      live.close();
    }
  }, 75_000);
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
