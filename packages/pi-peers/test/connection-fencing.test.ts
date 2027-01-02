import { describe, expect, onTestFinished, test, vi } from "vitest";
import { GatewayClient } from "../adapter/client.js";
import type { EnsureGateway } from "../adapter/client.js";
import type { Request } from "../adapter/transport.js";
import { adapterSession } from "./support/adapter-session.js";
import { testClock } from "./support/clock.js";
import {
  admitted as sendAdmitted,
  config,
  frameBytes,
  hexId,
  message,
  peer,
  remotePeer,
  result,
  wireDelivery,
} from "./support/frames.js";
import { journal } from "./support/journal.js";
import { sandbox } from "./support/sandbox.js";
import { wirePeer } from "./support/unix-gateway.js";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const ID = "00000000000000000000000000000001";
const unavailable = { tag: "error", code: "unavailable" } as const;
const cancelled = { code: "cancelled", possible: false };
const empty = { tag: "ok", value: { peers: [], watching: false } } as const;
const beta = { machineId: "beta", sessionId: "sender", runtimeNonce: "2".repeat(32) };
const otherPeer = {
  tag: "ok",
  value: { peers: [{ peer: beta, label: "other", scopeIds: ["other"] }], watching: false },
} as const;
const admission = (scope = "team") =>
  ({ tag: "ok", value: { peer: peer(), scopeIds: [scope] } }) as const;
const discover = (rid: string, scope = "team"): Request => ({
  v: 2,
  op: "discover",
  rid,
  scopeIds: [scope],
  watch: false,
});

function observe<T extends Promise<unknown>>(work: T) {
  void work.catch(() => undefined);
  return { done: work };
}

async function fixture(ensureGateway: EnsureGateway, onFrame?: Parameters<typeof wirePeer>[2]) {
  const box = await sandbox();
  const gateway = await wirePeer(box, undefined, onFrame);
  const clock = testClock();
  const delays = journal<number>();
  const configuration = config({ socketPath: gateway.socketPath, scopeIds: ["team", "other"] });
  const host = adapterSession({
    config: configuration,
    ensureGateway,
    delay: async (ms, signal) => {
      delays.record(ms);
      return clock.delay(ms, signal);
    },
  });
  return { ...host, gateway, clock, delays, configuration };
}

function expectTrace(
  gateway: Awaited<ReturnType<typeof wirePeer>>,
  ops: ReadonlyArray<string>,
  hashes: ReadonlyArray<string>,
) {
  expect(gateway.frames.map(({ frame }) => frame.op)).toStrictEqual(ops);
  expect(
    gateway.frames.flatMap(({ frame }) =>
      frame.op === "register"
        ? [
            {
              hash: frame.expectedConfigSha256,
              sessionId: frame.sessionId,
              nonce: frame.runtimeNonce,
            },
          ]
        : [],
    ),
  ).toStrictEqual(hashes.map((hash) => ({ hash, sessionId: "me", nonce: "a".repeat(32) })));
}

function expectOffline(client: GatewayClient, status = "disconnected") {
  expect(client.status()).toMatchObject({ connected: false, scopes: [], status });
  expect([...client.effectiveScopes()]).toStrictEqual([]);
  expect(client.registeredConfigSha256()).toBeUndefined();
}

type Contender = {
  abort: AbortController;
  contender: Promise<unknown>;
  nextWrite: () => ReturnType<Awaited<ReturnType<typeof wirePeer>>["frame"]>;
};

function answerDiscovery(
  received: Awaited<ReturnType<Awaited<ReturnType<typeof wirePeer>>["frame"]>>,
  outcome: typeof empty | typeof otherPeer,
  scope = "team",
) {
  expect(received.frame).toStrictEqual({
    v: 2,
    op: "discover",
    rid: received.frame.rid,
    scopeIds: [scope],
    watch: false,
  });
  received.connection.send(result("discover", received.frame.rid, outcome));
}

function admitRetry(): NonNullable<Parameters<typeof wirePeer>[2]> {
  let sends = 0;
  return ({ frame, connection }) => {
    if (frame.op === "send" && ++sends > 1) {
      connection.send(result("send", frame.rid, sendAdmitted(frame.message.id)));
    }
  };
}

describe("connection fencing", () => {
  test.each([
    { condition: "cancelled", budget: 1000, signal: AbortSignal.abort(), code: "cancelled" },
    {
      condition: "less than one millisecond left",
      budget: 0.5,
      signal: new AbortController().signal,
      code: "unavailable",
    },
  ])(
    "does not launch background recovery when a tool is $condition",
    async ({ budget, signal, code }) => {
      const ensure = vi.fn<EnsureGateway>().mockResolvedValue({ gatewaySha256: A });
      const { session, clock, gateway } = await fixture(ensure);
      const rejected = vi.fn<(error: unknown) => void>();
      void session.client
        .recoverForTool({ deadline: clock.now() + budget, signal })
        .catch(rejected);
      await clock.advance(0);
      expect(rejected).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ code, possible: false }),
      );
      expect(ensure).not.toHaveBeenCalled();
      expect(gateway.frames).toStrictEqual([]);
      expect(session.status().operations).toBe(0);
    },
  );

  test("a connected client does not start tool recovery, even with a cancelled caller", async () => {
    const ensure = vi.fn<EnsureGateway>().mockResolvedValue({ gatewaySha256: A });
    const { session, clock, gateway } = await fixture(ensure);
    const pending = observe(session.reconnect()).done;
    const first = await gateway.registration(0);
    first.reply(admission());
    await pending;
    await expect(
      session.client.recoverForTool({ deadline: clock.now(), signal: AbortSignal.abort() }),
    ).resolves.toBeUndefined();
    expect(ensure).toHaveBeenCalledOnce();
    expect(session.client.connectionWitness()?.()).toBe(true);
    expectTrace(gateway, ["register"], [A]);
  });

  test("shares one recovery episode with 23 tool waiters and releases a cancelled waiter's slot", async () => {
    const held = Promise.withResolvers<{ gatewaySha256: string }>();
    const ensure = vi.fn<EnsureGateway>().mockReturnValue(held.promise);
    const { session, clock, gateway } = await fixture(ensure);
    const caller = new AbortController();
    const deadline = clock.now() + 5000;
    const first = observe(session.client.recoverForTool({ deadline, signal: caller.signal })).done;
    const remaining = Array.from(
      { length: 22 },
      async () => observe(session.client.recoverForTool({ deadline })).done,
    );
    const overloaded = vi.fn<(error: unknown) => void>();
    void session.client.recoverForTool({ deadline }).catch(overloaded);
    await clock.advance(0);
    expect(overloaded).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ code: "overloaded", possible: false }),
    );
    expect(session.status().operations).toBe(1);
    expect(ensure).toHaveBeenCalledOnce();
    caller.abort();
    await expect(first).rejects.toMatchObject(cancelled);
    const replacement = observe(session.client.recoverForTool({ deadline })).done;
    held.resolve({ gatewaySha256: A });
    const registration = await gateway.registration(0);
    registration.reply(admission());
    await expect(Promise.all([...remaining, replacement])).resolves.toHaveLength(23);
    expect(session.status().operations).toBe(0);
    expect(ensure).toHaveBeenCalledOnce();
    expectTrace(gateway, ["register"], [A]);
  });

  test("queued sends and active discovery share the recovery budget and close without writing", async () => {
    const held = Promise.withResolvers<{ gatewaySha256: string }>();
    const { session, clock, gateway } = await fixture(async () => held.promise);
    const deadline = clock.now() + 5000;
    const client = session.client;
    const recovering = observe(client.recoverForTool({ deadline })).done;
    const running = Array.from({ length: 7 }, async () => observe(client.discover(["team"])).done);
    const waiting = Array.from({ length: 16 }, async (_, index) =>
      client.send(beta, "team", message({ id: hexId(index + 1) })),
    );
    const overDiscovery = vi.fn<(error: unknown) => void>();
    const overRecovery = vi.fn<(error: unknown) => void>();
    void client.discover(["team"]).catch(overDiscovery);
    void client.recoverForTool({ deadline }).catch(overRecovery);
    await clock.advance(0);
    expect(client.status().operations).toBe(8);
    for (const observeOverload of [overDiscovery, overRecovery]) {
      expect(observeOverload).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ code: "overloaded", possible: false }),
      );
    }
    client.close();
    held.resolve({ gatewaySha256: A });
    await Promise.all(
      [recovering, ...running].map(async (operation) =>
        expect(operation).rejects.toMatchObject(cancelled),
      ),
    );
    await expect(Promise.all(waiting)).resolves.toStrictEqual(
      Array.from({ length: 16 }, (_, index) => ({
        tag: "not_admitted",
        code: "cancelled",
        messageId: hexId(index + 1),
      })),
    );
    expect(client.status().operations).toBe(0);
    expect(gateway.frames).toStrictEqual([]);
  });

  test("a live fresh fence drops the witness immediately, preserves the inbox and never replays a written send", async () => {
    const held = Promise.withResolvers<{ gatewaySha256: string }>();
    const ensure = vi
      .fn<EnsureGateway>()
      .mockResolvedValueOnce({ gatewaySha256: A })
      .mockReturnValueOnce(held.promise);
    const { session, gateway, statuses, clock } = await fixture(ensure);
    const initial = observe(session.reconnect()).done;
    const first = await gateway.registration(0);
    first.reply(admission());
    await initial;
    const witness = session.client.connectionWitness();
    expect(witness?.()).toBe(true);
    first.connection.send(wireDelivery());
    const receipt = await gateway.frame(1);
    expect(receipt.frame).toStrictEqual({
      v: 2,
      op: "result",
      forOp: "deliver",
      rid: ID,
      outcome: { tag: "admitted", messageId: ID, correlation: "none", durable: false },
    });
    const pending = observe(session.send(remotePeer(), "team", message())).done;
    const sent = await gateway.frame(2);
    expect(sent.frame).toStrictEqual({
      v: 2,
      op: "send",
      rid: sent.frame.rid,
      to: { machineId: "beta", sessionId: "them", runtimeNonce: "b".repeat(32) },
      scopeId: "team",
      budgetMs: 15_000,
      message: { id: ID, kind: "update", format: "text", content: "work" },
    });
    const state = session.state;
    const fresh = observe(session.reconnect(true)).done;
    const passive = [
      observe(session.reconnect()).done,
      observe(session.reconnect()).done,
      observe(session.reconnect()).done,
    ];
    expect(witness?.()).toBe(false);
    expectOffline(session.client);
    await first.connection.closed;
    await expect(pending).resolves.toStrictEqual({
      tag: "unknown",
      messageId: ID,
      code: "cancelled",
    });
    expect(statuses.items).toStrictEqual(["peers ✓", "peers ● 1", "peers ✕ offline"]);
    expect(ensure).toHaveBeenCalledTimes(2);
    expectTrace(gateway, ["register", "result", "send"], [A]);
    held.resolve({ gatewaySha256: B });
    const replacement = await gateway.registration(1);
    expectOffline(session.client);
    replacement.reply(admission());
    await Promise.all([fresh, ...passive]);
    await session.reconnect();
    await clock.advance(15_000);
    expect(ensure).toHaveBeenCalledTimes(2);
    expect(gateway.connections).toHaveLength(2);
    expect(session.client.connectionWitness()?.()).toBe(true);
    expect(witness?.()).toBe(false);
    expect(session.state).toBe(state);
    expect(statuses.items).toStrictEqual(["peers ✓", "peers ● 1", "peers ✕ offline", "peers ● 1"]);
    expect(session.take(1).messages.map(({ message: authored }) => authored.id)).toStrictEqual([
      ID,
    ]);
    expectTrace(gateway, ["register", "result", "send", "register"], [A, B]);
  });

  test.each([
    {
      kind: "passive",
      reconnect: async (session: ReturnType<typeof adapterSession>["session"]) =>
        session.reconnect(),
      outcome: sendAdmitted(ID),
      ops: ["register", "send", "register", "send"],
      hashes: [A, A],
    },
    {
      kind: "reviewed",
      reconnect: async (session: ReturnType<typeof adapterSession>["session"]) =>
        session.reconnect(true, B),
      outcome: { tag: "unknown", messageId: ID, code: "cancelled" },
      ops: ["register", "send", "register"],
      hashes: [A, B],
    },
  ])(
    "a send in retry backoff respects a $kind reconnect",
    async ({ reconnect, outcome, ops, hashes }) => {
      vi.setConfig({ fakeTimers: { fakeNodeBuiltins: true } });
      onTestFinished(() => {
        vi.resetConfig();
      });
      const held = Promise.withResolvers<{ gatewaySha256: string }>();
      const ensure = vi
        .fn<EnsureGateway>()
        .mockResolvedValueOnce({ gatewaySha256: A })
        .mockReturnValueOnce(held.promise)
        .mockResolvedValue({ gatewaySha256: B });
      const { session, gateway, clock } = await fixture(ensure, admitRetry());
      const opening = observe(session.reconnect()).done;
      const first = await gateway.registration(0);
      first.reply(admission());
      await opening;
      const pending = session.send(remotePeer(), "team", message());
      const written = await gateway.frame(1);
      expect(written.frame).toMatchObject({ op: "send", message: { id: ID } });
      await written.connection.close();
      await clock.advance(0);
      const reconnecting = observe(reconnect(session)).done;
      held.resolve({ gatewaySha256: A });
      const second = await gateway.registration(1);
      second.reply(admission());
      await reconnecting;
      await clock.advance(151);
      await expect(pending).resolves.toStrictEqual(outcome);
      expectTrace(gateway, ops, hashes);
      const messageIds = gateway.frames
        .map(({ frame }) => frame)
        .filter((frame) => frame.op === "send")
        .map(({ message: authored }) => authored.id);
      expect(new Set(messageIds)).toStrictEqual(new Set([ID]));
    },
  );

  test.each([
    {
      order: "before",
      finalScope: "team",
      oldScope: "other",
      h: "1",
      next: "2",
      winner: "3",
      release: async (stale: () => Promise<void>, ack: () => Promise<void>) => {
        await stale();
        await ack();
      },
    },
    {
      order: "after",
      finalScope: "other",
      oldScope: "team",
      h: "270e",
      next: "270f",
      winner: "2710",
      release: async (stale: () => Promise<void>, ack: () => Promise<void>) => {
        await ack();
        await stale();
      },
    },
  ])(
    "two fences block the middle ensure released $order the successor admits $finalScope",
    async ({ finalScope, oldScope, h, next, winner, release }) => {
      const held = Promise.withResolvers<{ gatewaySha256: string }>();
      const ensure = vi
        .fn<EnsureGateway>()
        .mockResolvedValueOnce({ gatewaySha256: h.padStart(64, "0") })
        .mockReturnValueOnce(held.promise)
        .mockResolvedValueOnce({ gatewaySha256: winner.padStart(64, "0") });
      const { session, gateway, clock, statuses } = await fixture(ensure);
      const initial = observe(session.reconnect()).done;
      const first = await gateway.registration(0);
      const pending = observe(session.client.request(discover("a".repeat(32)))).done;
      const joined = observe(session.reconnect()).done;
      first.reply(admission(oldScope));
      const middle = observe(session.reconnect(true)).done;
      const latest = observe(session.reconnect(true)).done;
      const passive = observe(session.reconnect()).done;
      await expect(initial).rejects.toMatchObject(cancelled);
      await expect(joined).rejects.toMatchObject(cancelled);
      await expect(pending).rejects.toMatchObject(cancelled);
      await expect(middle).rejects.toMatchObject(cancelled);
      const last = await gateway.registration(1);
      expectOffline(session.client);
      expect(statuses.items).toStrictEqual(["peers ✕ offline", "peers ✕ offline"]);
      await release(
        async () => {
          const before = [...statuses.items];
          await first.connection.closed;
          held.resolve({ gatewaySha256: next.padStart(64, "0") });
          await clock.advance(0);
          expect(statuses.items).toStrictEqual(before);
        },
        async () => {
          last.reply(admission(finalScope));
          await Promise.all([latest, passive]);
        },
      );
      expect(statuses.items).toStrictEqual(["peers ✕ offline", "peers ✕ offline", "peers ✓"]);
      expect(session.client.status()).toStrictEqual({
        status: "connected",
        connected: true,
        scopes: [finalScope],
        operations: 0,
      });
      expect(ensure).toHaveBeenCalledTimes(3);
      expect(gateway.connections).toHaveLength(2);
      expectTrace(
        gateway,
        ["register", "register"],
        [h.padStart(64, "0"), winner.padStart(64, "0")],
      );
    },
  );

  test("a decoded acknowledgement cannot publish if the generation is fenced before its continuation", async () => {
    const box = await sandbox();
    const gateway = await wirePeer(box);
    const successor = Promise.withResolvers<{ readonly done: Promise<void> }>();
    const statuses = journal<ReturnType<GatewayClient["status"]>>();
    const client = new GatewayClient({
      config: config({ socketPath: gateway.socketPath, scopeIds: ["team", "other"] }),
      peer: peer(),
      ensureGateway: vi
        .fn<EnsureGateway>()
        .mockResolvedValueOnce({ gatewaySha256: A })
        .mockResolvedValueOnce({ gatewaySha256: C }),
      incoming: ({ rid }) => {
        successor.resolve(observe(client.reconnect(undefined, true)));
        return result("deliver", rid, { tag: "not_admitted", messageId: ID, code: "forbidden" });
      },
      statusChanged: () => {
        statuses.record(client.status());
      },
    });
    onTestFinished(() => {
      client.close();
    });
    const initial = observe(client.reconnect()).done;
    const first = await gateway.registration(0);
    first.connection.feed(
      Buffer.concat([
        frameBytes(result("register", first.frame.rid, admission("other"))),
        frameBytes(wireDelivery()),
      ]),
    );
    await expect(initial).rejects.toMatchObject(cancelled);
    const last = await gateway.registration(1);
    expectOffline(client);
    last.reply(admission());
    const { done } = await successor.promise;
    await expect(done).resolves.toBeUndefined();
    expect(statuses.items.map(({ status, scopes }) => [status, scopes])).toStrictEqual([
      ["disconnected", []],
      ["connected", ["team"]],
    ]);
    expectTrace(gateway, ["register", "register"], [A, C]);
  });

  test("a stale ensure failure cannot publish or let a request bypass the successor", async () => {
    const stale = Promise.withResolvers<{ gatewaySha256: string }>();
    const current = Promise.withResolvers<{ gatewaySha256: string }>();
    const ensure = vi
      .fn<EnsureGateway>()
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(current.promise);
    const { session, gateway, clock, statuses } = await fixture(ensure);
    const old = observe(session.reconnect()).done;
    const fresh = observe(session.reconnect(true)).done;
    stale.reject(new Error("stale metadata failure"));
    await expect(old).rejects.toMatchObject(cancelled);
    await clock.advance(0);
    const request = observe(session.client.request(discover("b".repeat(32)))).done;
    expect(statuses.items).toStrictEqual(["peers ✕ offline"]);
    expectOffline(session.client);
    expect(gateway.connections).toStrictEqual([]);
    current.resolve({ gatewaySha256: C });
    const register = await gateway.registration(0);
    expectTrace(gateway, ["register"], [C]);
    register.reply(admission());
    await fresh;
    const written = await gateway.frame(1);
    answerDiscovery(written, empty);
    await expect(request).resolves.toStrictEqual({
      v: 2,
      op: "result",
      rid: "b".repeat(32),
      forOp: "discover",
      outcome: { tag: "ok", value: { peers: [], watching: false } },
    });
    expect(ensure).toHaveBeenCalledTimes(2);
    expect(statuses.items).toStrictEqual(["peers ✕ offline", "peers ✓"]);
    expectTrace(gateway, ["register", "discover"], [C]);
  });

  test("a discovery joining after a stale ensure failure is cancelled by the next fence", async () => {
    const stale = Promise.withResolvers<{ gatewaySha256: string }>();
    const middle = Promise.withResolvers<{ gatewaySha256: string }>();
    const ensure = vi
      .fn<EnsureGateway>()
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(middle.promise)
      .mockResolvedValueOnce({ gatewaySha256: C });
    const { session, gateway, clock, statuses } = await fixture(ensure);
    const obsolete = observe(session.reconnect()).done;
    const second = observe(session.reconnect(true)).done;
    stale.reject(new Error("stale metadata failure"));
    await expect(obsolete).rejects.toMatchObject(cancelled);
    await clock.advance(0);
    const waiting = observe(session.client.request(discover("b".repeat(32)))).done;
    expect(statuses.items).toStrictEqual(["peers ✕ offline"]);
    expect(gateway.frames).toStrictEqual([]);
    const fresh = observe(session.reconnect(true)).done;
    await expect(waiting).rejects.toMatchObject(cancelled);
    await expect(second).rejects.toMatchObject(cancelled);
    const next = await gateway.registration(0);
    next.reply(admission());
    await fresh;
    middle.resolve({ gatewaySha256: B });
    await clock.advance(0);
    expect(session.client.registeredConfigSha256()).toBe(C);
    expect(statuses.items).toStrictEqual(["peers ✕ offline", "peers ✕ offline", "peers ✓"]);
    expect(ensure).toHaveBeenCalledTimes(3);
    expectTrace(gateway, ["register"], [C]);
  });

  test.each([
    {
      contender: "send",
      reviewed: "1",
      saved: "2",
      run: async (client: GatewayClient, signal: AbortSignal) =>
        client.send(remotePeer(), "team", message(), signal),
      tail: ["send"],
      settle: async ({ abort, contender, nextWrite }: Contender) => {
        const written = await nextWrite();
        expect(written.frame).toMatchObject({
          op: "send",
          scopeId: "team",
          message: { id: ID, kind: "update", format: "text", content: "work" },
        });
        abort.abort();
        await expect(contender).resolves.toStrictEqual({
          tag: "unknown",
          messageId: ID,
          code: "cancelled",
        });
      },
    },
    {
      contender: "request",
      reviewed: "270f",
      saved: "2710",
      run: async (client: GatewayClient, signal: AbortSignal) =>
        client.request(discover("b".repeat(32)), signal),
      tail: ["discover"],
      settle: async ({ abort, contender, nextWrite }: Contender) => {
        const written = await nextWrite();
        expect(written.frame).toStrictEqual({
          v: 2,
          op: "discover",
          rid: "b".repeat(32),
          scopeIds: ["team"],
          watch: false,
        });
        abort.abort();
        await expect(contender).rejects.toMatchObject({ code: "cancelled", possible: true });
      },
    },
    {
      contender: "unpinned fresh reconnect",
      reviewed: "1000",
      saved: "1001",
      run: async (client: GatewayClient, signal: AbortSignal) => client.reconnect(signal, true),
      tail: [],
      settle: async ({ contender }: Contender) => {
        await expect(contender).resolves.toBeUndefined();
      },
    },
  ])(
    "a $contender cannot bypass the reviewed digest during backoff",
    async ({ run, tail, settle, reviewed, saved }) => {
      const hash = reviewed.padStart(64, "0");
      const snapshot = Promise.withResolvers<{ gatewaySha256: string }>();
      const ensure = vi
        .fn<EnsureGateway>()
        .mockResolvedValueOnce({ gatewaySha256: hash })
        .mockResolvedValueOnce({ gatewaySha256: hash })
        .mockReturnValueOnce(snapshot.promise);
      const { session, gateway, clock, delays, statuses } = await fixture(ensure);
      const old = observe(session.reconnect()).done;
      const oldJoiner = observe(session.reconnect()).done;
      const initial = await gateway.registration(0);
      initial.reply(unavailable);
      await expect(delays.at(0)).resolves.toBe(100);
      const pinned = observe(session.reconnect(true, hash)).done;
      await expect(old).rejects.toMatchObject(cancelled);
      await expect(oldJoiner).rejects.toMatchObject(cancelled);
      const refused = await gateway.registration(1);
      refused.reply(unavailable);
      await expect(delays.at(1)).resolves.toBe(100);
      const controller = new AbortController();
      const contender = observe(run(session.client, controller.signal)).done;
      await expect(session.reconnect(true, C)).rejects.toMatchObject({
        code: "unavailable",
        possible: false,
      });
      await clock.advance(99);
      expect(ensure).toHaveBeenCalledTimes(2);
      expectTrace(gateway, ["register", "register"], [hash, hash]);
      expectOffline(session.client, "activation_unconfirmed");
      await clock.advance(1);
      expect(ensure).toHaveBeenCalledTimes(3);
      expectTrace(gateway, ["register", "register"], [hash, hash]);
      snapshot.resolve({ gatewaySha256: saved.padStart(64, "0") });
      const admitted = await gateway.registration(2);
      expectTrace(gateway, ["register", "register", "register"], [hash, hash, hash]);
      admitted.reply(admission());
      await pinned;
      await settle({
        abort: controller,
        contender,
        nextWrite: async () => {
          const written = await gateway.frame(3);
          expect(written.connection).toBe(admitted.connection);
          return written;
        },
      });
      expect(session.client.registeredConfigSha256()).toBe(hash);
      expect(session.client.status()).toStrictEqual({
        status: "connected",
        connected: true,
        scopes: ["team"],
        operations: 0,
      });
      expect(ensure).toHaveBeenCalledTimes(3);
      expect(delays.items).toStrictEqual([100, 100]);
      expect(statuses.items.at(-1)).toBe("peers ✓");
      expectTrace(gateway, ["register", "register", "register", ...tail], [hash, hash, hash]);
    },
  );

  test("closing cancels a discovery queued behind reviewed recovery without another ensure or write", async () => {
    const ensure = vi.fn<EnsureGateway>().mockResolvedValue({ gatewaySha256: B });
    const { session, gateway, clock, delays, statuses } = await fixture(ensure);
    const reviewed = observe(session.reconnect(true, A)).done;
    const rejected = await gateway.registration(0);
    rejected.reply(unavailable);
    await expect(delays.at(0)).resolves.toBe(100);
    const pending = observe(session.client.discover(["team"])).done;
    await clock.advance(99);
    expectTrace(gateway, ["register"], [A]);
    expect(session.status().operations).toBe(2);
    session.close();
    const publications = [...statuses.items];
    await expect(reviewed).rejects.toMatchObject(cancelled);
    await expect(pending).rejects.toMatchObject(cancelled);
    await clock.advance(15_000);
    expectOffline(session.client);
    expect(session.status().operations).toBe(0);
    expect(statuses.items).toStrictEqual(publications);
    expect(ensure).toHaveBeenCalledTimes(1);
    expectTrace(gateway, ["register"], [A]);
  });

  test("closing during registration cancels the caller and subsequent client operations", async () => {
    const { session, gateway, statuses } = await fixture(async () => ({ gatewaySha256: A }));
    const opening = observe(session.reconnect()).done;
    const held = await gateway.registration(0);
    session.close();
    await expect(opening).rejects.toMatchObject(cancelled);
    await held.connection.closed;
    await expect(session.client.discover(["team"])).rejects.toMatchObject(cancelled);
    await expect(session.client.request(discover("a".repeat(32)))).rejects.toMatchObject(cancelled);
    await expect(session.client.send(remotePeer(), "team", message())).resolves.toStrictEqual({
      tag: "not_admitted",
      messageId: ID,
      code: "cancelled",
    });
    expectOffline(session.client);
    expect(statuses.items).toStrictEqual(["peers ✕ offline"]);
    expectTrace(gateway, ["register"], [A]);
  });

  test("closing during ensure ignores a later successful snapshot", async () => {
    const held = Promise.withResolvers<{ gatewaySha256: string }>();
    const ensure = vi.fn<EnsureGateway>().mockReturnValue(held.promise);
    const { session, gateway, statuses, clock } = await fixture(ensure);
    const opening = observe(session.reconnect()).done;
    expect(ensure).toHaveBeenCalledTimes(1);
    session.close();
    await expect(opening).rejects.toMatchObject(cancelled);
    held.resolve({ gatewaySha256: A });
    await clock.advance(0);
    expectOffline(session.client);
    expect(statuses.items).toStrictEqual(["peers ✕ offline"]);
    expect(gateway.connections).toStrictEqual([]);
    expect(gateway.frames).toStrictEqual([]);
  });

  test("a fence cancels written discovery and the successor can discover independently", async () => {
    const ensure = vi
      .fn<EnsureGateway>()
      .mockResolvedValueOnce({ gatewaySha256: A })
      .mockResolvedValueOnce({ gatewaySha256: B });
    const { session, gateway } = await fixture(ensure);
    const opening = observe(session.reconnect()).done;
    const initial = await gateway.registration(0);
    initial.reply(admission());
    await opening;
    const prior = observe(session.client.discover(["team"])).done;
    const previous = await gateway.frame(1);
    answerDiscovery(previous, empty);
    await expect(prior).resolves.toMatchObject({
      outcome: { tag: "ok", value: { peers: [], watching: false } },
    });
    expect(session.status().operations).toBe(0);
    const old = observe(session.client.discover(["team"])).done;
    const held = await gateway.frame(2);
    const fresh = observe(session.reconnect(true)).done;
    await expect(old).rejects.toMatchObject({ code: "cancelled", possible: true });
    const successor = await gateway.registration(1);
    const discoverOther = observe(session.client.discover(["other"])).done;
    expectTrace(gateway, ["register", "discover", "discover", "register"], [A, B]);
    successor.reply(admission("other"));
    await fresh;
    const written = await gateway.frame(4);
    expect(written.frame.rid).not.toBe(held.frame.rid);
    answerDiscovery(written, otherPeer, "other");
    await expect(discoverOther).resolves.toStrictEqual({
      v: 2,
      op: "result",
      rid: written.frame.rid,
      forOp: "discover",
      outcome: {
        tag: "ok",
        value: {
          peers: [
            {
              peer: { machineId: "beta", sessionId: "sender", runtimeNonce: "2".repeat(32) },
              label: "other",
              scopeIds: ["other"],
            },
          ],
          watching: false,
        },
      },
    });
    expect(session.status().operations).toBe(0);
    const again = observe(session.client.discover(["other"])).done;
    answerDiscovery(await gateway.frame(5), otherPeer, "other");
    await again;
    expect(session.status().operations).toBe(0);
    expect(ensure).toHaveBeenCalledTimes(2);
    const noReply = observe(session.client.discover(["other"])).done;
    const last = await gateway.frame(6);
    expect(last.connection).toBe(successor.connection);
    session.close();
    await expect(noReply).rejects.toMatchObject({ code: "cancelled", possible: true });
    expectOffline(session.client);
    expect(session.status().operations).toBe(0);
    expectTrace(
      gateway,
      ["register", "discover", "discover", "register", "discover", "discover", "discover"],
      [A, B],
    );
  });

  test.each([
    {
      operation: "discover",
      run: async (client: GatewayClient) => client.discover(["team"]),
      check: async (work: Promise<unknown>) => {
        await expect(work).rejects.toMatchObject({ code: "cancelled", possible: true });
      },
    },
    {
      operation: "send",
      run: async (client: GatewayClient) => client.send(remotePeer(), "team", message()),
      check: async (work: Promise<unknown>) => {
        await expect(work).resolves.toStrictEqual({
          tag: "unknown",
          messageId: ID,
          code: "cancelled",
        });
      },
    },
  ])(
    "failed fresh ensure does not replay a written $operation with no reply",
    async ({ run, check, operation }) => {
      const ensure = vi
        .fn<EnsureGateway>()
        .mockResolvedValueOnce({ gatewaySha256: A })
        .mockRejectedValueOnce(new Error("narrowed grants incompatible"));
      const { session, gateway, clock } = await fixture(ensure);
      const opening = observe(session.reconnect()).done;
      const old = await gateway.registration(0);
      old.reply(admission());
      await opening;
      const pending = observe(run(session.client)).done;
      const written = await gateway.frame(1);
      expect(written.frame.op).toBe(operation);
      await expect(session.reconnect(true)).rejects.toThrow("narrowed grants incompatible");
      await check(pending);
      await old.connection.closed;
      await clock.advance(15_000);
      expectOffline(session.client, "activation_unconfirmed");
      expect(session.status().operations).toBe(0);
      expect(ensure).toHaveBeenCalledTimes(2);
      expectTrace(gateway, ["register", operation], [A]);
    },
  );
});
