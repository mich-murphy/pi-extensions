import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as immediate } from "node:timers/promises";
import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GatewayClient } from "../adapter/client.js";
import type { EnsureGateway } from "../adapter/client.js";
import { loadConfiguration } from "../adapter/config.js";
import { AdapterSession } from "../adapter/session.js";
import { freshId } from "../adapter/transport.js";
import {
  applyLocal,
  inspectSetup,
  readManaged,
  reloadManagedLauncher,
  resetLocal,
  setupPaths,
} from "../onboarding/backend.js";
import type { ManagedSetup } from "../onboarding/managed.js";
import { localPlan } from "../onboarding/plan.js";
import type { LocalPlan } from "../onboarding/plan.js";
import {
  dialog,
  nativeFixture,
  nativeUntil,
  nativeParticipants,
  nativeIncarnation,
  setupCommand,
} from "./onboarding-fixtures.js";

const local = "Local only — no remote connections (recommended)";
const narrow = [local, "Edit choices", "Permissions", "Deny", "Allow", "APPLY"];

function requiredSetup(setup: ManagedSetup | undefined): ManagedSetup {
  if (setup === undefined) {
    throw new Error("Expected committed native setup");
  }

  return setup;
}

async function peersOf(client: GatewayClient) {
  const reply = await client.discover(["local"], false);

  if (reply.forOp !== "discover" || reply.outcome.tag !== "ok") {
    throw new Error("Expected actual native roster");
  }

  return reply.outcome.value.peers;
}

describe("managed generation admission with actual native helper", { timeout: 75_000 }, () => {
  let fixture: Awaited<ReturnType<typeof nativeFixture>>;
  let agent: string;
  let participants: ReturnType<typeof nativeParticipants>;
  let cleanupFailure: { cause: unknown } | undefined;
  beforeEach(async () => {
    if (cleanupFailure !== undefined) {
      throw new Error("Prior native cleanup failed; refusing a new fixture", cleanupFailure);
    }

    fixture = await nativeFixture();
    vi.stubEnv("HOME", fixture.root);
    agent = join(fixture.root, "agent");
    participants = nativeParticipants();
  });
  afterEach(async () => {
    if (cleanupFailure !== undefined) {
      return;
    }

    try {
      await participants.close();
      await nativeUntil(async () => !existsSync(setupPaths(agent).socket), 12_000);
      vi.unstubAllEnvs();
      await rm(fixture.root, { recursive: true, force: true });
    } catch (error) {
      cleanupFailure = { cause: error };
      throw error;
    }
  }, 80_000);

  async function owned(body: () => Promise<void>) {
    const thisTestsParticipants = participants;

    return thisTestsParticipants.run(body);
  }

  function client(plan: LocalPlan, setup: ManagedSetup, ensure?: EnsureGateway) {
    const instance = new GatewayClient({
      config: plan.adapter,
      peer: { machineId: plan.adapter.machineId, sessionId: freshId(), runtimeNonce: freshId() },
      incoming: () => {
        throw new Error("Unexpected authored request");
      },
      statusChanged: () => undefined,
      ensureGateway: ensure ?? reloadManagedLauncher(agent, plan.adapter, setup),
    });

    participants.own(instance);

    return instance;
  }

  async function installed() {
    const state = await inspectSetup(agent);
    const plan = localPlan(state.choices, state.paths.socket);

    const setup = await applyLocal(
      agent,
      plan,
      { acquire: async () => fixture.executable },
      () => undefined,
    );

    const survivor = client(plan, setup);
    await survivor.reconnect();

    return { plan, setup, survivor };
  }

  test("owned cleanup drains a timed-out body and refuses its late participant", async () => {
    const owner = nativeParticipants();
    const close = vi.fn<() => void>();
    const { promise: gate, resolve: release } = Promise.withResolvers<undefined>();

    const body = owner.run(async () => {
      await gate;
      owner.own({ close });
    });

    const result = body.catch(Schema.decodeUnknownSync(Schema.instanceOf(Error)));
    let drained = false;

    const cleanup = (async () => {
      await owner.close();
      drained = true;
    })();

    await immediate();
    expect(drained).toBe(false);
    expect(close).not.toHaveBeenCalled();
    release(undefined);
    await expect(result).resolves.toHaveProperty(
      "message",
      "Native fixture is stopping; late participant refused",
    );
    await cleanup;
    expect(close).toHaveBeenCalledOnce();
    expect(drained).toBe(true);
  });
  test(
    "a narrower fresh Apply stays pending until the surviving old gateway exits",
    async () =>
      owned(async () => {
        const { survivor, setup: old } = await installed();
        const before = await nativeIncarnation(old.socketPath);
        await resetLocal(agent);
        const activate = vi.fn<(plan: LocalPlan, setup: ManagedSetup) => Promise<void>>();
        const ctx = dialog([...narrow]);
        await setupCommand(agent, ctx, activate, {
          backend: { acquire: async () => fixture.executable },
          description: "TEST immutable native helper",
        });
        const state = await inspectSetup(agent);
        const selected = localPlan({ ...state.choices, permissions: ["push"] }, state.paths.socket);
        const setup = requiredSetup(await readManaged(agent, selected.adapter));
        expect(setup.gatewaySha256).not.toBe(old.gatewaySha256);
        const blocked = client(selected, setup);
        await expect(blocked.reconnect()).rejects.toThrow("unavailable");
        expect(blocked.status()).toMatchObject({
          connected: false,
          status: "activation_pending",
          scopes: [],
        });
        await expect(peersOf(survivor)).resolves.toHaveLength(1);
        await expect(nativeIncarnation(old.socketPath)).resolves.toBe(before);
        expect(activate).not.toHaveBeenCalled();
        expect(ctx.ui.notify).toHaveBeenCalledWith(
          expect.stringContaining("Settings saved but not active yet"),
          "warning",
        );
        survivor.close();
        await nativeUntil(async () => !existsSync(old.socketPath));
        await blocked.reconnect();
        await expect(blocked.discover(["local"], false)).resolves.toMatchObject({
          outcome: { tag: "error", code: "forbidden" },
        });
      }),
    75_000,
  );
  test("reviewed activation of narrowed saved grants leaves the surviving old policy disconnected and pending", async () =>
    owned(async () => {
      const { plan, setup } = await installed();

      const session = new AdapterSession(
        plan.adapter,
        { machineId: plan.adapter.machineId, sessionId: freshId(), runtimeNonce: freshId() },
        { sendMessage: () => undefined, getActiveTools: () => ["peers_take"] },
        () => undefined,
        () => undefined,
        reloadManagedLauncher(agent, plan.adapter, setup),
      );

      participants.own(session.client);
      await session.reconnect();
      const peer = session.peer;
      const state = session.state;
      const before = session.status();
      await resetLocal(agent);
      const activate = vi.fn<(plan: LocalPlan, setup: ManagedSetup) => Promise<void>>();
      await setupCommand(agent, dialog([...narrow]), activate, {
        backend: { acquire: async () => fixture.executable },
        description: "TEST immutable helper",
      });
      expect(session.status().connected).toBe(true);

      const reconnect = vi.fn<(fresh?: boolean) => Promise<void>>(async (fresh) =>
        session.reconnect(fresh),
      );

      const ctx = dialog(["Activate saved configuration", "APPLY"]);
      await setupCommand(agent, ctx, activate, undefined, reconnect);
      const reviewed = await loadConfiguration(agent);
      assert.ok(reviewed);
      const committed = requiredSetup(await readManaged(agent, reviewed));
      expect(committed.gatewaySha256).not.toBe(setup.gatewaySha256);
      expect(reconnect).toHaveBeenCalledExactlyOnceWith(true, {
        config: reviewed,
        setup: committed,
      });
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("Running machine ID: unknown"),
        "warning",
      );
      expect(ctx.ui.notify).not.toHaveBeenCalledWith(
        expect.stringContaining("Saved configuration activated"),
        "info",
      );
      expect(session.status()).toMatchObject({
        connected: false,
        scopes: [],
        receipts: before.receipts,
        relations: before.relations,
      });
      expect(session.peer).toBe(peer);
      expect(session.state).toBe(state);
      expect(activate).not.toHaveBeenCalled();
      session.close();
    }));
  test("explicit activation of a live generation keeps runtime identity/state and leaves the gateway alone", async () =>
    owned(async () => {
      const { plan, setup, survivor } = await installed();
      await resetLocal(agent);
      const activate = vi.fn<(plan: LocalPlan, setup: ManagedSetup) => Promise<void>>();
      const ctx = dialog([local, "APPLY"]);
      await setupCommand(agent, ctx, activate, {
        backend: { acquire: async () => fixture.executable },
        description: "TEST immutable helper",
      });
      expect(activate).not.toHaveBeenCalled();
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("Settings saved but not active yet"),
        "warning",
      );
      expect(ctx.ui.notify).not.toHaveBeenCalledWith(
        expect.stringContaining("Configured and connected"),
        "info",
      );
      expect(survivor.status().connected).toBe(true);

      const session = new AdapterSession(
        plan.adapter,
        { machineId: plan.adapter.machineId, sessionId: freshId(), runtimeNonce: freshId() },
        { sendMessage: () => undefined, getActiveTools: () => ["peers_take"] },
        () => undefined,
        () => undefined,
        reloadManagedLauncher(agent, plan.adapter, setup),
      );

      participants.own(session.client);
      const peer = session.peer;
      const state = session.state;
      await session.reconnect();
      const before = session.status();
      const cancel = dialog(["Activate saved configuration", "Back", "Back", undefined]);
      const entries = await readdir(setupPaths(agent).directory);
      const metadata = await readFile(setupPaths(agent).metadata);
      await setupCommand(agent, cancel, activate, undefined, async (fresh) =>
        session.reconnect(fresh),
      );
      await expect(readdir(setupPaths(agent).directory)).resolves.toStrictEqual(entries);
      await expect(readFile(setupPaths(agent).metadata)).resolves.toStrictEqual(metadata);
      const oldSocket = await nativeIncarnation(setupPaths(agent).socket);
      expect(oldSocket).toBeDefined();
      const explicit = dialog(["Activate saved configuration", "APPLY"]);
      await setupCommand(agent, explicit, activate, undefined, async (fresh) =>
        session.reconnect(fresh),
      );
      const newSocket = await nativeIncarnation(setupPaths(agent).socket);
      expect(newSocket).toBeDefined();
      expect(newSocket).toBe(oldSocket);
      expect(explicit.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("Saved configuration activated"),
        "info",
      );
      expect(session.peer).toBe(peer);
      expect(session.state).toBe(state);
      expect(session.status()).toMatchObject({
        peer: before.peer,
        connected: true,
        scopes: before.scopes,
        receipts: before.receipts,
        relations: before.relations,
      });
      expect(activate).not.toHaveBeenCalled();
      session.close();
    }));
  test("reachable launcher returns hash from the same reload snapshot without starting a daemon", async () =>
    owned(async () => {
      const { setup } = await installed();
      const { managedLauncher } = await import("../onboarding/managed.js");
      let current = setup;
      const reload = vi.fn<() => Promise<ManagedSetup>>(async () => current);
      const ensure = managedLauncher(setup, reload);
      const entries = await readdir(setupPaths(agent).directory);
      await expect(
        ensure(performance.now() + 5000, new AbortController().signal),
      ).resolves.toStrictEqual({ gatewaySha256: setup.gatewaySha256 });
      current = { ...setup, gatewaySha256: "d".repeat(64) };
      await expect(
        ensure(performance.now() + 5000, new AbortController().signal),
      ).resolves.toStrictEqual({ gatewaySha256: current.gatewaySha256 });
      expect(reload).toHaveBeenCalledTimes(2);
      await expect(readdir(setupPaths(agent).directory)).resolves.toStrictEqual(entries);
    }));
});
