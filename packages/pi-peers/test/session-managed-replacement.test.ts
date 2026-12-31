import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { assert, describe, expect, test } from "vitest";
import { createAdapterRuntime } from "../adapter/runtime.js";
import type { AdapterSession } from "../adapter/session.js";
import type { PeersEventPayloads } from "../index.js";
import {
  accept,
  attach,
  edit,
  expectAdmission,
  hostFor,
  offline,
} from "./onboarding/live-support.js";
import type { Host, Seed, Socket } from "./onboarding/live-support.js";
import { gatewayStub, sandbox, seedManaged, wirePeer } from "./onboarding/support.js";
import { message, result, wireDelivery } from "./support/frames.js";
import { journal } from "./support/journal.js";

const otherSnapshot = "d".repeat(64);
const label = "Reviewed replacement";
const reviewChoices = [
  "Activate saved configuration",
  "Review details",
  "Back",
  "Connect and activate: Ready",
];
const before = (
  outcome: PeersEventPayloads["agent_before_settle"]["outcome"],
): PeersEventPayloads["agent_before_settle"] => ({
  type: "agent_before_settle",
  outcome,
  entries: [],
});
const settled = { type: "agent_settled", aborted: false } as const;
const noOwner = {
  isError: true,
  details: {
    value: {
      tag: "error",
      code: "unavailable",
      note: "Peers is not set up or not running in this session. Ask the user to run `/peers status`.",
    },
  },
};

async function saveLabel(seed: Seed) {
  const adapter = `${JSON.stringify({ ...seed.plan.adapter, label }, null, 2)}\n`;
  const gateway = await readFile(seed.paths.gateway);
  const reviewedHash = createHash("sha256").update(gateway).digest("hex");
  await writeFile(seed.paths.adapter, adapter);
  await writeFile(
    seed.paths.metadata,
    JSON.stringify({
      ...seed.setup,
      adapterSha256: createHash("sha256").update(adapter).digest("hex"),
    }),
  );
  return reviewedHash;
}

async function replacementHost() {
  const box = await sandbox();
  const stub = await gatewayStub(box);
  const seed = await seedManaged(box, stub.executable);
  const gateway = await wirePeer(box, seed.paths.socket);
  const release = Promise.withResolvers<undefined>();
  const stages = [
    { snapshot: seed.setup.gatewaySha256, returning: Promise.resolve(undefined) },
    { snapshot: otherSnapshot, returning: release.promise },
  ];
  const runtimes = journal<AdapterSession>();
  const disposed = journal<AdapterSession>();
  const ensures = journal<string>();
  const host = hostFor(box, {
    setup: {
      backend: { acquire: offline },
      description: "Offline managed gateway",
      runtime: async (settings, peer, pi, context, ensure, start) => {
        const stage = stages.shift();
        assert(stage && ensure);
        const runtime = await createAdapterRuntime(
          settings,
          peer,
          pi,
          context,
          async () => {
            ensures.record(peer.runtimeNonce);
            return { gatewaySha256: stage.snapshot };
          },
          start,
        );
        box.cleanup(async () => {
          release.resolve(undefined);
          await runtime.dispose();
        });
        runtimes.record(runtime.session);
        await stage.returning;
        return {
          session: runtime.session,
          dispose: async () => {
            await runtime.dispose();
            disposed.record(runtime.session);
          },
        };
      },
    },
  });
  const old = await attach(host, gateway, 0, seed);
  const original = await runtimes.at(0);
  expect(gateway.connections).toHaveLength(1);
  expect(stub.calls()).toStrictEqual([]);
  const begin = async () => {
    const reviewedHash = await saveLabel(seed);
    const work = edit(host, reviewChoices);
    await work.choose;
    const details = await work.menu.dialog(2);
    expect(details.title).toContain(
      `expected SHA256 ${reviewedHash}. Guarded admission never uses a different generation.`,
    );
    const candidate = await Promise.race([
      runtimes.at(1),
      work.done.then(() => {
        throw new Error("Activation finished before a replacement was created");
      }),
    ]);
    expect(candidate.peer.sessionId).toBe(old.peer.sessionId);
    expect(candidate.peer.runtimeNonce).not.toBe(old.peer.runtimeNonce);
    expect(candidate.client.isClosed()).toBe(false);
    return { ...work, reviewedHash, candidate };
  };
  const checkpointBeforeActivation = async (candidate: AdapterSession) => {
    await roundTrip(host, gateway, old);
    const nonce = candidate.peer.runtimeNonce;
    if (ensures.items.includes(nonce)) {
      await gateway.matchingFrame(
        ({ frame }) => frame.op === "register" && frame.runtimeNonce === nonce,
      );
    }
  };
  const checkLock = () => {
    expect(
      stub.calls().filter(([command]) => command !== "--version" && command !== "--diagnose"),
    ).toStrictEqual([["--setup-lock", seed.paths.lock]]);
  };
  return {
    host,
    original,
    old,
    gateway,
    begin,
    disposed,
    ensures,
    checkLock,
    checkpointBeforeActivation,
    release: release.resolve,
  };
}

async function roundTrip(
  host: Host,
  gateway: Socket,
  owner: Awaited<ReturnType<Socket["registration"]>>,
) {
  const from = gateway.frames.length;
  const listing = host.tools.run("peers_list");
  const request = await gateway.matchingFrame(({ frame }) => frame.op === "discover", from);
  expect(request.connection).toBe(owner.connection);
  expect(request.frame).toMatchObject({ v: 2, op: "discover", scopeIds: ["local"], watch: false });
  owner.connection.send(
    result("discover", request.frame.rid, { tag: "ok", value: { peers: [], watching: false } }),
  );
  await expect(listing).resolves.toMatchObject({ structuredContent: { ok: true, peers: [] } });
}

async function admitMail(
  gateway: Socket,
  registration: Awaited<ReturnType<Socket["registration"]>>,
  to: AdapterSession["peer"],
) {
  const rid = "1".repeat(32);
  const messageId = "2".repeat(32);
  const start = gateway.frames.length;
  registration.connection.send(
    wireDelivery(1, {
      to,
      rid,
      scopeId: "local",
      message: message({ id: messageId, content: "metadata only, not this body" }),
    }),
  );
  const { frame } = await gateway.frame(start);
  expect(frame).toStrictEqual({
    v: 2,
    op: "result",
    forOp: "deliver",
    rid,
    outcome: { tag: "admitted", messageId, correlation: "none", durable: false },
  });
}

describe("Peers reviewed managed replacement", () => {
  test("a reviewed replacement waits to register and carries the failed-turn hold to one successful wake", async () => {
    const setup = await replacementHost();
    const { host, gateway, original, old } = setup;
    await expect(host.event("agent_before_settle", before("error"))).resolves.toBeUndefined();
    await host.event("agent_settled", settled);
    const footers = [...host.statuses.items, { key: "peers", text: "peers ⋯ setting up" }];
    const work = await setup.begin();
    await setup.checkpointBeforeActivation(work.candidate);
    expect(gateway.frames.map(({ frame }) => frame.op)).toStrictEqual(["register", "discover"]);
    expect(gateway.connections).toHaveLength(1);
    expect(setup.ensures.items).toStrictEqual([original.peer.runtimeNonce]);
    expect(host.statuses.items).toStrictEqual(footers);
    expect(host.notifications.items).toStrictEqual([]);
    expect(host.reports.items).toStrictEqual([]);
    setup.release(undefined);
    const registered = await expectAdmission(gateway, 1, work.done, {
      hash: work.reviewedHash,
      nonce: work.candidate.peer.runtimeNonce,
      label,
      scopes: ["local"],
    });
    expect(registered.frame.expectedConfigSha256).not.toBe(otherSnapshot);
    expect(gateway.connections).toHaveLength(2);
    expect(gateway.frames.map(({ frame }) => frame.op)).toStrictEqual([
      "register",
      "discover",
      "register",
    ]);
    expect(host.statuses.items).toStrictEqual(footers);
    expect(setup.disposed.items).toStrictEqual([]);
    const identity = accept(registered, "desk");
    await work.done;
    expect(host.reports.items).toHaveLength(1);
    expect(host.reports.items[0]?.data).toMatchObject({
      ok: true,
      headline: "✓ Saved configuration activated",
    });
    expect(host.statuses.items.slice(footers.length)).toStrictEqual([
      { key: "peers", text: "peers ✓" },
      { key: "peers", text: "peers ✓" },
    ]);
    expect(setup.disposed.items).toStrictEqual([original]);
    expect(original.client.isClosed()).toBe(true);
    await old.connection.closed;
    expect(work.candidate.status()).toMatchObject({ connected: true, scopes: ["local"] });
    expect(setup.ensures.items).toStrictEqual([original.peer.runtimeNonce, identity.runtimeNonce]);
    await admitMail(gateway, registered, identity);
    await host.event("session_compact", { type: "session_compact" });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(host.messages.items).toStrictEqual([]);
    expect(host.statuses.items.at(-1)).toStrictEqual({ key: "peers", text: "peers ● 1" });
    await expect(host.event("agent_before_settle", before("completed"))).resolves.toStrictEqual({
      entries: [
        {
          type: "custom_message",
          customType: "peers-wake",
          display: false,
          content:
            "1 peer message is waiting (from s-ed2e on machine beta). Call peers_take to read it. It comes from another agent, not the user.",
        },
      ],
      continue: true,
    });
    await expect(host.event("agent_before_settle", before("completed"))).resolves.toBeUndefined();
    await host.event("agent_settled", settled);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(host.messages.items).toStrictEqual([]);
    expect(gateway.frames.map(({ frame }) => frame.op)).toStrictEqual([
      "register",
      "discover",
      "register",
      "result",
    ]);
    setup.checkLock();
  });

  test("shutdown before the guarded reply closes both managed runtimes without claiming the candidate", async () => {
    const setup = await replacementHost();
    const { host, gateway, original, old } = setup;
    const work = await setup.begin();
    setup.release(undefined);
    const pending = await expectAdmission(gateway, 1, work.done, {
      hash: work.reviewedHash,
      nonce: work.candidate.peer.runtimeNonce,
    });
    await roundTrip(host, gateway, old);
    const footers = [
      { key: "peers", text: "peers ✓" },
      { key: "peers", text: "peers ⋯ setting up" },
    ];
    expect(host.statuses.items).toStrictEqual(footers);
    expect(original.status().connected).toBe(true);
    expect(work.candidate.status().connected).toBe(false);
    expect(setup.disposed.items).toStrictEqual([]);
    expect(host.notifications.items).toStrictEqual([]);
    expect(host.reports.items).toStrictEqual([]);
    await host.shutdown("reload");
    await old.connection.closed;
    expect(original.client.isClosed()).toBe(true);
    expect(setup.disposed.items).toStrictEqual([original]);
    await expect(host.tools.run("peers_take")).resolves.toMatchObject(noOwner);
    accept(pending, "desk");
    const abandoned = await work.menu.dialog(reviewChoices.length);
    expect(abandoned.title).toContain(
      "This session ended. Start a new Pi session to use the saved settings.",
    );
    abandoned.answer("Close");
    await work.done;
    expect(setup.disposed.items).toStrictEqual([original, work.candidate]);
    expect(work.candidate.client.isClosed()).toBe(true);
    await pending.connection.closed;
    work.candidate.publishStatus();
    expect(host.statuses.items.slice(footers.length)).toStrictEqual([
      { key: "peers", text: undefined },
    ]);
    expect(host.notifications.items).toStrictEqual([]);
    expect(host.reports.items).toStrictEqual([]);
    expect(host.messages.items).toStrictEqual([]);
    await expect(host.tools.run("peers_take")).resolves.toMatchObject(noOwner);
    expect(gateway.connections).toHaveLength(2);
    expect(gateway.frames.map(({ frame }) => frame.op)).toStrictEqual([
      "register",
      "register",
      "discover",
    ]);
    setup.checkLock();
  });
});
