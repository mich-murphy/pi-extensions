import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { LinkFrame } from "../adapter/transport.js";
import { hostFor, offline, runtimeRecorder, status } from "./onboarding/live-support.js";
import { adapterSession } from "./support/adapter-session.js";
import { testClock } from "./support/clock.js";
import { config, frameBytes, peer, result } from "./support/frames.js";
import { memoryTransport } from "./support/memory-transport.js";
import { sandbox } from "./support/sandbox.js";
import { wirePeer } from "./support/unix-gateway.js";

const A = "a".repeat(64);
const since = 1_700_000_000_000;
const nextProbe = 1_700_000_030_000;

function link(rid: string, state: LinkFrame["state"]): LinkFrame {
  return {
    v: 2,
    op: "link.state",
    rid,
    machineId: "beta",
    state,
    since,
    ...(state === "down" ? { nextProbe } : null),
  };
}

function observe<T extends Promise<unknown>>(work: T) {
  void work.catch(() => undefined);
  return { done: work };
}

describe("live connection witnesses", () => {
  test("readable EOF reports unavailable once without waiting for close", async () => {
    testClock();
    const transport = memoryTransport();
    const opening = transport.open(2000);
    const socket = await transport.sockets.at(0);
    socket.accept();
    const connection = await opening;
    expect(connection.isOpen()).toBe(true);
    const pending = observe(
      connection.request({ v: 2, op: "close", rid: "c".repeat(32) }, 2000),
    ).done;
    await socket.writes.at(0);
    socket.endReadable();
    expect(transport.disconnected.items).toStrictEqual(["unavailable"]);
    expect(connection.isOpen()).toBe(false);
    socket.emit("close", false);
    expect(transport.disconnected.items).toStrictEqual(["unavailable"]);
    await expect(pending).rejects.toMatchObject({
      code: "unavailable",
      possible: true,
      peerClosed: true,
    });
    expect(connection.pendingCount()).toBe(0);
  });

  test.each([
    {
      state: "readable ended",
      stop: (socket: Awaited<ReturnType<ReturnType<typeof memoryTransport>["sockets"]["at"]>>) => {
        socket.removeAllListeners("end");
        socket.endReadable();
      },
    },
    {
      state: "writable ended",
      stop: (socket: Awaited<ReturnType<ReturnType<typeof memoryTransport>["sockets"]["at"]>>) => {
        socket.end();
      },
    },
    {
      state: "destroyed",
      stop: (socket: Awaited<ReturnType<ReturnType<typeof memoryTransport>["sockets"]["at"]>>) => {
        socket.destroy();
      },
    },
  ])("a $state socket is not open before the close event", async ({ stop }) => {
    testClock();
    const transport = memoryTransport();
    const opening = transport.open(2000);
    const socket = await transport.sockets.at(0);
    socket.accept();
    const connection = await opening;
    expect(connection.isOpen()).toBe(true);
    stop(socket);
    expect(transport.disconnected.items).toStrictEqual([]);
    expect(connection.isOpen()).toBe(false);
  });
});

describe("registration-bound link updates", () => {
  test("status keeps the link and valid times when a wire timestamp is outside the Date range", async () => {
    const box = await sandbox();
    const gateway = await wirePeer(box);
    const recorder = runtimeRecorder();
    const host = hostFor(box, {
      setup: {
        backend: { acquire: offline },
        description: "Offline gateway",
        runtime: recorder.runtime,
      },
    });
    await mkdir(box.agentDir, { recursive: true });
    await writeFile(
      join(box.agentDir, "pi-peers.json"),
      JSON.stringify(config({ socketPath: gateway.socketPath })),
    );
    await host.start();
    const { frame, connection } = await gateway.registration(0);
    const identity = {
      machineId: "alpha",
      sessionId: frame.sessionId,
      runtimeNonce: frame.runtimeNonce,
    };
    connection.feed(
      Buffer.concat([
        frameBytes(
          result("register", frame.rid, {
            tag: "ok",
            value: { peer: identity, scopeIds: frame.scopeIds },
          }),
        ),
        frameBytes({ ...link(frame.rid, "down"), since: 8_640_000_000_000_001, nextProbe }),
        frameBytes({ ...link(frame.rid, "up"), machineId: "gamma", since: 8_640_000_000_000_000 }),
      ]),
    );
    await host.statuses.matching(({ text }) => text?.includes("✓") === true);
    const report = await status(host);
    expect(report).toContain(
      "Link to beta: Down — sends to it fail at once; the gateway keeps retrying (next try 22:13:50 UTC)",
    );
    expect(report).toContain("Link to gamma: Up (since 00:00:00 UTC)");
  });

  test("only current link pushes change the footer and listed peers, and recovery clears stale links", async () => {
    const box = await sandbox();
    const gateway = await wirePeer(box);
    const { session, statuses, run } = adapterSession({
      config: config({ socketPath: gateway.socketPath }),
      ensureGateway: async () => ({ gatewaySha256: A }),
    });
    const admission = { tag: "ok", value: { peer: peer(), scopeIds: ["team"] } } as const;
    const opening = observe(session.reconnect()).done;
    const first = await gateway.registration(0);
    expect(first.frame).toStrictEqual({
      v: 2,
      op: "register",
      rid: first.frame.rid,
      expectedConfigSha256: A,
      sessionId: "me",
      runtimeNonce: "a".repeat(32),
      scopeIds: ["team"],
      label: "Pi",
    });
    first.reply(admission);
    await opening;
    const witness = session.client.connectionWitness();
    const listing = async (wireIndex: number, frame: LinkFrame) => {
      const pending = observe(run("peers_list", {})).done;
      const { frame: request, connection } = await gateway.frame(wireIndex);
      expect(request).toStrictEqual({
        v: 2,
        op: "discover",
        rid: request.rid,
        scopeIds: ["team"],
        watch: false,
      });
      connection.feed(
        Buffer.concat([
          frameBytes(frame),
          frameBytes(
            result("discover", request.rid, {
              tag: "ok",
              value: {
                peers: [
                  {
                    peer: { machineId: "beta", sessionId: "sender", runtimeNonce: "2".repeat(32) },
                    label: "other",
                    scopeIds: ["team"],
                  },
                ],
                watching: false,
              },
            }),
          ),
        ]),
      );
      return pending;
    };
    first.connection.send(link(first.frame.rid, "down"));
    await expect(statuses.at(1)).resolves.toBe("peers ✓ ! beta down");
    const listedDown = await listing(1, link(first.frame.rid, "down"));
    expect(listedDown).toMatchObject({
      details: {
        value: { peers: [{ machine: "beta", label: "other", self: false, linkDown: true }] },
      },
    });
    expect(listedDown.content[0]?.text).toMatch(/^s-[a-f0-9]{4} \(link down\) · beta · other$/u);
    expect(session.linkStates()).toStrictEqual([
      { machineId: "beta", state: "down", since: 1_700_000_000_000, nextProbe: 1_700_000_030_000 },
    ]);
    expect(statuses.items).toStrictEqual(["peers ✓", "peers ✓ ! beta down"]);
    expect(session.client.linkDown("beta")).toBe(true);
    const listedUp = await listing(2, link(first.frame.rid, "up"));
    expect(listedUp).toMatchObject({
      details: { value: { peers: [{ machine: "beta", label: "other", self: false }] } },
    });
    expect(listedUp.content[0]?.text).toMatch(/^s-[a-f0-9]{4} · beta · other$/u);
    expect(session.linkStates()).toStrictEqual([
      { machineId: "beta", state: "up", since: 1_700_000_000_000 },
    ]);
    expect(statuses.items).toStrictEqual(["peers ✓", "peers ✓ ! beta down", "peers ✓"]);
    expect(session.client.linkDown("beta")).toBe(false);
    const listedProbing = await listing(3, link(first.frame.rid, "probing"));
    expect(listedProbing).toMatchObject({
      details: { value: { peers: [{ machine: "beta", self: false, linkDown: true }] } },
    });
    await first.connection.close();
    const second = await gateway.registration(1);
    expect(witness?.()).toBe(false);
    expect(session.linkStates()).toStrictEqual([]);
    expect(statuses.items.at(-1)).toBe("peers ✕ offline");
    const recovered = observe(session.reconnect()).done;
    second.reply(admission);
    await recovered;
    expect(session.linkStates()).toStrictEqual([]);
    expect(statuses.items.at(-1)).toBe("peers ✓");
    const from = statuses.items.length;
    const pending = observe(session.client.discover(["team"])).done;
    const request = await gateway.frame(5);
    expect(request.connection).toBe(second.connection);
    second.connection.feed(
      Buffer.concat([
        frameBytes(link("f".repeat(32), "down")),
        frameBytes(link(second.frame.rid, "down")),
        frameBytes(
          result("discover", request.frame.rid, {
            tag: "ok",
            value: { peers: [], watching: false },
          }),
        ),
      ]),
    );
    await expect(pending).rejects.toMatchObject({ code: "protocol_error", possible: true });
    await second.connection.closed;
    const third = await gateway.registration(2);
    expect(session.linkStates()).toStrictEqual([]);
    expect(session.client.status()).toMatchObject({
      status: "protocol_error",
      connected: false,
      scopes: [],
    });
    const recovering = observe(session.reconnect()).done;
    third.reply(admission);
    await recovering;
    expect(statuses.items.slice(from)).toStrictEqual(["peers ✕ offline", "peers ✓"]);
    expect(session.client.linkDown("beta")).toBe(false);
    expect(session.linkStates()).toStrictEqual([]);
    expect(witness?.()).toBe(false);
    expect(session.client.connectionWitness()?.()).toBe(true);
    expect(gateway.frames.map(({ frame }) => frame.op)).toStrictEqual([
      "register",
      "discover",
      "discover",
      "discover",
      "register",
      "discover",
      "register",
    ]);
  });
});
