import assert from "node:assert/strict";
import { describe, expect, test, vi } from "vitest";
import type { EnsureGateway } from "../adapter/client.js";
import type { Frame } from "../protocol/schema.js";
import { adapterSession } from "./support/adapter-session.js";
import { testClock } from "./support/clock.js";
import { config, frameBytes, peer, result } from "./support/frames.js";
import { sandbox } from "./support/sandbox.js";
import { wirePeer } from "./support/unix-gateway.js";

const HASH = "a".repeat(64);
const RID_A = "a".repeat(32);
const RID_B = "b".repeat(32);
const ADMITTED = { tag: "ok", value: { peer: peer(), scopeIds: ["team"] } } as const;
const REMOTE = { machineId: "beta", sessionId: "sender", runtimeNonce: "2".repeat(32) };
const DESCRIPTOR = { peer: REMOTE, label: "other", scopeIds: ["team"] } as const;
const TEAM = { tag: "ok", value: { peers: [DESCRIPTOR], watching: false } } as const;
const find = (rid: string) =>
  ({ v: 2, op: "discover", rid, scopeIds: ["team"], watch: false }) as const;

function observe<T extends Promise<unknown>>(work: T) {
  void work.catch(() => undefined);
  return { done: work };
}

async function fixture() {
  const box = await sandbox();
  const gateway = await wirePeer(box);
  const clock = testClock();
  const ensure = vi.fn<EnsureGateway>().mockResolvedValue({ gatewaySha256: HASH });
  const host = adapterSession({
    config: config({ socketPath: gateway.socketPath }),
    ensureGateway: ensure,
    delay: clock.delay,
  });
  return { ...host, ensure, gateway, clock };
}

function expectSnapshot(
  reply: Awaited<ReturnType<ReturnType<typeof adapterSession>["session"]["client"]["discover"]>>,
  rid: string,
) {
  expect(reply).toStrictEqual({
    v: 2,
    op: "result",
    rid,
    forOp: "discover",
    outcome: {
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
    },
  });
}

describe("discovery while connecting", () => {
  test.each([
    {
      mode: "initiator aborts",
      losing: RID_A,
      keeping: RID_B,
      code: "cancelled",
      stop: async (abort: AbortController, _clock: ReturnType<typeof testClock>) => {
        abort.abort();
      },
    },
    {
      mode: "joiner expires",
      losing: RID_B,
      keeping: RID_A,
      code: "unavailable",
      stop: async (_abort: AbortController, clock: ReturnType<typeof testClock>) =>
        clock.advance(20),
    },
  ])("shared registration survives when the $mode", async ({ losing, keeping, code, stop }) => {
    const { session, gateway, clock, ensure, statuses } = await fixture();
    const { client } = session;
    const abort = new AbortController();
    await expect(client.request(find(RID_A), AbortSignal.abort())).rejects.toMatchObject({
      code: "cancelled",
      possible: false,
    });
    await expect(client.request(find(RID_B), undefined, clock.now() - 1)).rejects.toMatchObject({
      code: "unavailable",
      possible: false,
    });
    expect(ensure).not.toHaveBeenCalled();
    expect(gateway.frames).toStrictEqual([]);
    const initiate = observe(client.request(find(RID_A), abort.signal, clock.now() + 15_000)).done;
    const register = await gateway.registration(0);
    const join = observe(client.request(find(RID_B), undefined, clock.now() + 20)).done;
    const work = new Map([
      [RID_A, initiate],
      [RID_B, join],
    ]);
    const surviving = work.get(keeping);
    assert(surviving);
    await stop(abort, clock);
    await expect(work.get(losing)).rejects.toMatchObject({ code, possible: false });
    expect(client.status()).toStrictEqual({
      connected: false,
      scopes: [],
      status: "disconnected",
      operations: 0,
    });
    expect(statuses.items).toStrictEqual([]);
    expect(gateway.frames.map(({ frame }) => frame.op)).toStrictEqual(["register"]);
    register.reply(ADMITTED);
    const written = await gateway.frame(1);
    expect(written.frame).toStrictEqual({
      v: 2,
      op: "discover",
      rid: keeping,
      scopeIds: ["team"],
      watch: false,
    });
    written.connection.send(result("discover", keeping, TEAM));
    expectSnapshot(await surviving, keeping);
    expect(client.status()).toStrictEqual({
      connected: true,
      scopes: ["team"],
      status: "connected",
      operations: 0,
    });
    expect(statuses.items).toStrictEqual(["peers ✓"]);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(gateway.connections).toHaveLength(1);
    expect(gateway.frames.map(({ frame }) => frame.op)).toStrictEqual(["register", "discover"]);
  });

  test("managed setup cannot satisfy an expired caller before the timer runs", async () => {
    const { session, gateway, clock } = await fixture();
    const short = observe(session.client.recoverForTool({ deadline: clock.now() + 20 })).done;
    const long = session.client.recoverForTool({ deadline: clock.now() + 21 });
    const held = await gateway.registration(0);
    clock.jumpMonotonic(20);
    held.reply(ADMITTED);
    await expect(long).resolves.toBeUndefined();
    await expect(short).rejects.toMatchObject({ code: "unavailable", possible: false });
    expect(session.status()).toMatchObject({ connected: true });
  });

  test("managed preflight counts a shared recovery and frees places on abort and expiry", async () => {
    const { session, gateway, clock, ensure } = await fixture();
    const first = new AbortController();
    const preflight = async (duration: number, signal?: AbortSignal) =>
      observe(
        session.client.recoverForTool({
          deadline: clock.now() + duration,
          signal,
        }),
      ).done;
    const initiating = preflight(15_000, first.signal);
    const waiters = Array.from({ length: 22 }, async () => preflight(15_000));
    const held = await gateway.registration(0);
    expect(session.status().operations).toBe(1);
    await expect(preflight(15_000)).rejects.toMatchObject({ code: "overloaded", possible: false });
    first.abort();
    await expect(initiating).rejects.toMatchObject({ code: "cancelled", possible: false });
    const brief = preflight(20);
    const settled = vi.fn<() => void>();
    void brief.then(settled, settled);
    await clock.advance(19);
    expect(settled).not.toHaveBeenCalled();
    await clock.advance(1);
    await expect(brief).rejects.toMatchObject({ code: "unavailable", possible: false });
    const replacement = preflight(15_000);
    await expect(preflight(15_000)).rejects.toMatchObject({ code: "overloaded", possible: false });
    expect(session.status().operations).toBe(1);
    expect(gateway.frames.map(({ frame }) => frame.op)).toStrictEqual(["register"]);
    held.reply(ADMITTED);
    const settledWaiters = await Promise.all([...waiters, replacement]);
    expect(settledWaiters).toStrictEqual(Array.from({ length: 23 }, () => undefined));
    expect(session.client.status()).toStrictEqual({
      connected: true,
      scopes: ["team"],
      status: "connected",
      operations: 0,
    });
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(gateway.connections).toHaveLength(1);
    expect(gateway.frames.map(({ frame }) => frame.op)).toStrictEqual(["register"]);
  });

  test("successive one-shot discovery snapshots ignore unrelated roster pushes", async () => {
    const { session, gateway, ensure, statuses } = await fixture();
    const opening = observe(session.reconnect()).done;
    const registered = await gateway.registration(0);
    registered.reply(ADMITTED);
    await opening;
    const witness = session.client.connectionWitness();
    const first = observe(session.client.discover(["team"])).done;
    const one = await gateway.frame(1);
    expect(one.frame).toStrictEqual({
      v: 2,
      op: "discover",
      rid: one.frame.rid,
      scopeIds: ["team"],
      watch: false,
    });
    const upsert: Frame = {
      v: 2,
      op: "roster.event",
      rid: "f".repeat(32),
      event: { tag: "upsert", peer: { ...DESCRIPTOR, label: "unsolicited" } },
    };
    one.connection.feed(
      Buffer.concat([frameBytes(upsert), frameBytes(result("discover", one.frame.rid, TEAM))]),
    );
    const snapshot = await first;
    expectSnapshot(snapshot, one.frame.rid);
    const twoPending = observe(session.client.discover(["team"])).done;
    const two = await gateway.frame(2);
    expect(two.frame).toStrictEqual({
      v: 2,
      op: "discover",
      rid: two.frame.rid,
      scopeIds: ["team"],
      watch: false,
    });
    expect(two.frame.rid).not.toBe(one.frame.rid);
    const removal: Frame = {
      v: 2,
      op: "roster.event",
      rid: one.frame.rid,
      event: { tag: "remove", peer: REMOTE },
    };
    two.connection.feed(
      Buffer.concat([frameBytes(removal), frameBytes(result("discover", two.frame.rid, TEAM))]),
    );
    expectSnapshot(await twoPending, two.frame.rid);
    expectSnapshot(snapshot, one.frame.rid);
    expect(witness?.()).toBe(true);
    expect(statuses.items).toStrictEqual(["peers ✓"]);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(session.status().operations).toBe(0);
    expect(gateway.frames.map(({ frame }) => frame.op)).toStrictEqual([
      "register",
      "discover",
      "discover",
    ]);
  });
});
