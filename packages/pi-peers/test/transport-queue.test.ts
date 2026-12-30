import assert from "node:assert/strict";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { sendWithRetries } from "../adapter/send.js";
import type { AdapterSession } from "../adapter/session.js";
import { adapterSession, memoryAdapterSession } from "./support/adapter-session.js";
import { testClock } from "./support/clock.js";
import {
  admitted,
  config,
  hexId,
  message,
  peer,
  remotePeer,
  result,
  sendFrame,
  wireDelivery,
} from "./support/frames.js";
import { sandbox } from "./support/sandbox.js";
import { wirePeer } from "./support/unix-gateway.js";

type Gateway = Awaited<ReturnType<typeof wirePeer>>;
type Send = Awaited<ReturnType<AdapterSession["send"]>>;
const SELF = { machineId: "alpha", sessionId: "me", runtimeNonce: "a".repeat(32) };
const TARGET = { machineId: "beta", sessionId: "them", runtimeNonce: "b".repeat(32) };
const UPDATE_ID = "33333333333333333333333333333333";
const OCCUPIED = { operations: 8, relations: 8 };

const accepted = (messageId: string) => ({
  tag: "admitted",
  messageId,
  correlation: "none",
  durable: false,
});

async function open(scopeIds = ["team"]) {
  const box = await sandbox();
  const gateway = await wirePeer(box);
  const clock = testClock();
  const host = adapterSession({ config: config({ socketPath: gateway.socketPath, scopeIds }) });
  const opening = host.session.reconnect();
  void opening.catch(() => undefined);
  const registration = await gateway.registration(0);
  registration.reply({ tag: "ok", value: { peer: peer(), scopeIds } });
  await opening;
  return { ...host, clock, gateway, connection: registration.connection };
}

async function wireSend(gateway: Gateway, index: number) {
  const { frame, connection } = await gateway.frame(index);
  assert(frame.op === "send", `Expected a send at frame ${index}, got ${frame.op}`);
  return {
    frame,
    connection,
    admit: () => {
      connection.send(result("send", frame.rid, admitted(frame.message.id)));
    },
  };
}

function ids(start: number, count: number) {
  return Array.from({ length: count }, (_, i) => hexId(100 + start + i));
}

function burst(
  session: AdapterSession,
  count: number,
  options: { start?: number; signal?: AbortSignal; deadline?: number } = {},
) {
  const start = options.start ?? 0;
  return ids(start, count).map(async (id, i) =>
    session.send(
      remotePeer(),
      "team",
      message({ id, kind: "request", content: `request ${start + i}` }),
      options.signal,
      options.deadline,
    ),
  );
}

async function wave(
  gateway: Gateway,
  from: number,
  start: number,
  count: number,
  budgetMs = 15_000,
) {
  const expected = ids(start, count).map((id, i) => ({
    id,
    kind: "request",
    format: "text",
    content: `request ${start + i}`,
  }));
  const wires = await Promise.all(expected.map(async (_, i) => wireSend(gateway, from + i)));
  expect(
    wires.map(({ frame: { rid, ...frame } }) => {
      expect(rid).toMatch(/^[\da-f]{32}$/u);
      return frame;
    }),
  ).toStrictEqual(
    expected.map((authored) => ({
      v: 2,
      op: "send",
      to: TARGET,
      scopeId: "team",
      budgetMs,
      message: authored,
    })),
  );
  return wires;
}

function replyTo(wires: Awaited<ReturnType<typeof wave>>) {
  for (const wire of wires) {
    wire.admit();
  }
}

function observed(sending: Promise<Send>) {
  const settled = vi.fn<(outcome: unknown) => void>();
  void sending.then(settled, settled);
  return settled;
}

describe("client operation queue", () => {
  test("eight active and sixteen waiting sends admit in FIFO waves, and the twenty-fifth never dispatches", async () => {
    const { session, gateway } = await open();
    const sending = burst(session, 24);
    const settled = sending.map((send) => observed(send));
    const overflow = session.send(
      remotePeer(),
      "team",
      message({ id: hexId(124), kind: "request", content: "queue overflow" }),
    );
    await expect(overflow).resolves.toStrictEqual({
      tag: "not_admitted",
      messageId: "0000000000000000000000000000007c",
      code: "overloaded",
      resource: "operations",
    });
    for (const start of [0, 8, 16]) {
      const wires = await wave(gateway, start + 1, start, 8);
      expect(session.status()).toMatchObject({ operations: 8, relations: start + 8 });
      expect(gateway.frames).toHaveLength(start + 9);
      replyTo(wires);
    }
    const expected = ids(0, 24).map((id) => accepted(id));
    await expect(Promise.all(sending)).resolves.toStrictEqual(expected);
    expect(settled.map(({ mock }) => mock.calls)).toStrictEqual(
      expected.map((receipt) => [[receipt]]),
    );
    expect(gateway.frames).toHaveLength(25);
    expect(new Set(gateway.frames.map(({ frame }) => frame.rid)).size).toBe(25);
    expect(session.status()).toMatchObject({ operations: 0, relations: 24 });
  });

  test("discovery shares the eight slots while local take bypasses them and the queued send spends its original budget", async () => {
    const { session, gateway, clock, run } = await open();
    const discovery = session.client.discover(["team"]);
    const request = await gateway.frame(1);
    expect(request.frame).toStrictEqual({
      v: 2,
      op: "discover",
      rid: request.frame.rid,
      scopeIds: ["team"],
      watch: false,
    });
    const sending = burst(session, 8);
    const first = await wave(gateway, 2, 0, 7);
    expect(session.status()).toMatchObject({ operations: 8, relations: 7 });
    expect(gateway.frames).toHaveLength(9);
    await expect(run("peers_take")).resolves.toMatchObject({
      details: { value: { messages: [] } },
    });
    expect(session.status()).toMatchObject({ operations: 8, relations: 7 });
    clock.jumpMonotonic(3000);
    request.connection.send(
      result("discover", request.frame.rid, { tag: "ok", value: { peers: [], watching: false } }),
    );
    await expect(discovery).resolves.toStrictEqual({
      v: 2,
      op: "result",
      forOp: "discover",
      rid: request.frame.rid,
      outcome: { tag: "ok", value: { peers: [], watching: false } },
    });
    const last = await wave(gateway, 9, 7, 1, 12_000);
    expect(session.status()).toMatchObject(OCCUPIED);
    replyTo([...first, ...last]);
    await expect(Promise.all(sending)).resolves.toStrictEqual(ids(0, 8).map((id) => accepted(id)));
    expect(gateway.frames).toHaveLength(10);
    expect(session.status()).toMatchObject({ operations: 0, relations: 8 });
  });

  test("managed recovery spends the budget measured at tool entry", async () => {
    const box = await sandbox();
    const gateway = await wirePeer(box);
    const clock = testClock();
    const guard = Promise.withResolvers<{ gatewaySha256: string }>();
    const entered = Promise.withResolvers<undefined>();
    const hash = "d".repeat(64);
    const { session, run } = adapterSession({
      config: config({ socketPath: gateway.socketPath }),
      ensureGateway: async () => {
        entered.resolve(undefined);
        return guard.promise;
      },
    });
    const handle = session.handles.sender(remotePeer(), "team");
    const sending = run("peers_send", {
      to: handle,
      kind: "request",
      content: "request after recovery",
      format: "text",
    });
    await entered.promise;
    expect(gateway.frames).toHaveLength(0);
    clock.jumpMonotonic(3000);
    guard.resolve({ gatewaySha256: hash });
    const registration = await gateway.registration(0);
    expect(registration.frame.expectedConfigSha256).toBe(hash);
    registration.reply({ tag: "ok", value: { peer: peer(), scopeIds: ["team"] } });
    const { frame, admit } = await wireSend(gateway, 1);
    expect(frame).toMatchObject({
      to: TARGET,
      scopeId: "team",
      budgetMs: 12_000,
      message: { kind: "request", content: "request after recovery", format: "text" },
    });
    admit();
    await expect(sending).resolves.toMatchObject({
      details: { value: { outcome: accepted(frame.message.id) } },
    });
    expect(session.status()).toMatchObject({ operations: 0, relations: 1 });
  });

  test.each([
    {
      action: "caller aborts",
      cancel: (_session: AdapterSession, caller: AbortController) => {
        caller.abort();
      },
    },
    {
      action: "session closes",
      cancel: (session: AdapterSession) => {
        session.close();
      },
    },
  ])("when the $action, only the eight written sends are unknown", async ({ cancel }) => {
    const { session, gateway } = await open();
    const caller = new AbortController();
    const sending = burst(session, 9, { signal: caller.signal });
    await wave(gateway, 1, 0, 8);
    expect(session.status()).toMatchObject(OCCUPIED);
    cancel(session, caller);
    await expect(Promise.all(sending.slice(0, 8))).resolves.toStrictEqual(
      ids(0, 8).map((messageId) => ({ tag: "unknown", messageId, code: "cancelled" })),
    );
    await expect(sending[8]).resolves.toStrictEqual({
      tag: "not_admitted",
      messageId: "0000000000000000000000000000006c",
      code: "cancelled",
    });
    expect(session.status()).toMatchObject({ operations: 0, relations: 8 });
    expect(gateway.frames).toHaveLength(9);
    expect(gateway.connections).toHaveLength(1);
  });

  test("the ninth send expires at fifteen seconds without waiting for a slot to free", async () => {
    const { session, gateway, clock } = await open();
    const active = burst(session, 8, { deadline: 16_001 });
    const queued = session.send(
      remotePeer(),
      "team",
      message({ id: hexId(108), kind: "request", content: "request 8" }),
    );
    const pending = observed(queued);
    const wires = await wave(gateway, 1, 0, 8);
    await clock.advance(14_999);
    expect(pending).not.toHaveBeenCalled();
    expect(session.status()).toMatchObject(OCCUPIED);
    await clock.advance(1);
    expect(pending).toHaveBeenCalledTimes(1);
    await expect(queued).resolves.toStrictEqual({
      tag: "not_admitted",
      messageId: "0000000000000000000000000000006c",
      code: "expired",
    });
    expect(session.status()).toMatchObject(OCCUPIED);
    replyTo(wires);
    await expect(Promise.all(active)).resolves.toStrictEqual(ids(0, 8).map((id) => accepted(id)));
    expect(session.status()).toMatchObject({ operations: 0, relations: 8 });
    expect(gateway.frames).toHaveLength(9);
  });

  test("a slot freed one millisecond before expiry can dispatch the ninth send", async () => {
    const { session, gateway, clock } = await open();
    const sending = burst(session, 9);
    const wires = await wave(gateway, 1, 0, 8);
    await clock.advance(14_999);
    wires[0]?.admit();
    const [ninth] = await wave(gateway, 9, 8, 1, 1);
    expect(session.status()).toMatchObject({ operations: 8, relations: 9 });
    ninth?.admit();
    replyTo(wires.slice(1));
    await expect(Promise.all(sending)).resolves.toStrictEqual(ids(0, 9).map((id) => accepted(id)));
    expect(gateway.frames).toHaveLength(10);
  });

  test.each([15_000, 15_001])(
    "a slot freed after %i ms goes to the live send, not the expired waiters",
    async (elapsed) => {
      const { session, gateway, clock } = await open();
      const active = burst(session, 8, { deadline: clock.now() + 17_000 });
      const waiting = observed(
        session.send(remotePeer(), "team", message({ id: hexId(108), content: "expires waiting" })),
      );
      const oversized = observed(
        session.send(
          remotePeer(),
          "team",
          message({ id: hexId(109), content: "\\".repeat(20_000) }),
        ),
      );
      const later = burst(session, 1, { start: 10, deadline: clock.now() + 17_000 });
      const wires = await wave(gateway, 1, 0, 8);
      clock.jumpMonotonic(elapsed);
      expect(waiting).not.toHaveBeenCalled();
      expect(oversized).not.toHaveBeenCalled();
      expect(session.status()).toMatchObject(OCCUPIED);
      expect(gateway.frames).toHaveLength(9);

      wires[0]?.admit();
      const next = await wave(gateway, 9, 10, 1, 17_000 - elapsed);
      expect(waiting.mock.calls).toStrictEqual([
        [{ tag: "not_admitted", messageId: "0000000000000000000000000000006c", code: "expired" }],
      ]);
      expect(oversized.mock.calls).toStrictEqual([
        [{ tag: "not_admitted", messageId: "0000000000000000000000000000006d", code: "expired" }],
      ]);
      expect(session.status()).toMatchObject({ operations: 8, relations: 9 });
      expect(gateway.frames).toHaveLength(10);
      replyTo([...wires.slice(1), ...next]);
      await expect(Promise.all(active)).resolves.toStrictEqual(ids(0, 8).map((id) => accepted(id)));
      await expect(Promise.all(later)).resolves.toStrictEqual([
        accepted("0000000000000000000000000000006e"),
      ]);
      expect(session.status()).toMatchObject({ operations: 0, relations: 9 });
      expect(gateway.frames).toHaveLength(10);
    },
  );

  test.each([
    { code: "expired", remaining: -1, signal: undefined },
    { code: "cancelled", remaining: 15_000, signal: AbortSignal.abort() },
  ])("an already $code send does not acquire a free slot", async ({ code, remaining, signal }) => {
    const { session, gateway, clock } = await open();
    expect(session.status()).toMatchObject({ connected: true, operations: 0, relations: 0 });
    const sending = session.send(
      remotePeer(),
      "team",
      message({ id: UPDATE_ID }),
      signal,
      clock.now() + remaining,
    );
    expect(session.status()).toMatchObject({ operations: 0, relations: 0 });
    await expect(sending).resolves.toStrictEqual({
      tag: "not_admitted",
      messageId: UPDATE_ID,
      code,
    });
    expect(session.status()).toMatchObject({ operations: 0, relations: 0 });
    expect(gateway.frames.map(({ frame }) => frame.op)).toStrictEqual(["register"]);
  });

  test("a reply to a dispatched queued request verifies before the send receipt, but the wrong runtime or scope cannot verify", async () => {
    const { session, gateway, connection } = await open(["team", "other"]);
    const sending = burst(session, 9);
    const waiting = sending[8];
    assert(waiting);
    const pending = observed(waiting);
    const wires = await wave(gateway, 1, 0, 8);
    wires[0]?.admit();
    const ninth = await wireSend(gateway, 9);
    const ninthId = "0000000000000000000000000000006c";
    expect(ninth.frame.message).toStrictEqual({
      id: ninthId,
      kind: "request",
      format: "text",
      content: "request 8",
    });
    expect(session.status()).toMatchObject({ operations: 8, relations: 9 });
    const reply = message({
      id: "b".repeat(32),
      kind: "reply",
      content: "A reply before the send receipt",
      replyTo: { sender: peer(), messageId: ninth.frame.message.id },
    });
    for (const wrong of [
      { from: remotePeer({ runtimeNonce: "e".repeat(32) }), scopeId: "team", digit: "c" },
      { from: remotePeer(), scopeId: "other", digit: "d" },
    ]) {
      connection.send(
        wireDelivery(0, {
          from: wrong.from,
          scopeId: wrong.scopeId,
          rid: wrong.digit.repeat(32),
          message: { ...reply, id: wrong.digit.repeat(32) },
        }),
      );
    }
    connection.send(wireDelivery(0, { rid: "a".repeat(32), message: reply }));
    const receipts = await Promise.all([10, 11, 12].map(async (index) => gateway.frame(index)));
    expect(receipts.map(({ frame }) => frame)).toStrictEqual([
      ...["c", "d"].map((digit) => ({
        v: 2,
        op: "result",
        forOp: "deliver",
        rid: digit.repeat(32),
        outcome: { tag: "not_admitted", messageId: digit.repeat(32), code: "invalid_correlation" },
      })),
      {
        v: 2,
        op: "result",
        forOp: "deliver",
        rid: "a".repeat(32),
        outcome: {
          tag: "admitted",
          messageId: "b".repeat(32),
          correlation: "verified",
          durable: false,
        },
      },
    ]);
    expect(
      session.take(8).messages.map(({ from, to, scopeId, message: authored, correlation }) => ({
        from,
        to,
        scopeId,
        authored,
        correlation,
      })),
    ).toStrictEqual([
      {
        from: TARGET,
        to: SELF,
        scopeId: "team",
        correlation: "verified",
        authored: {
          id: "b".repeat(32),
          kind: "reply",
          format: "text",
          content: "A reply before the send receipt",
          replyTo: { sender: SELF, messageId: ninthId },
        },
      },
    ]);
    expect(pending).not.toHaveBeenCalled();
    ninth.admit();
    await expect(sending[8]).resolves.toStrictEqual(accepted(ninthId));
    replyTo(wires.slice(1));
    await expect(Promise.all(sending)).resolves.toStrictEqual(ids(0, 9).map((id) => accepted(id)));
    expect(session.status()).toMatchObject({ operations: 0, relations: 9 });
    expect(gateway.frames).toHaveLength(13);
  });
});

async function oneShot(gateway: Gateway, index: number) {
  const { frame, connection } = await gateway.frame(index);
  expect(frame).toStrictEqual({
    v: 2,
    op: "discover",
    rid: frame.rid,
    scopeIds: ["team"],
    watch: false,
  });
  return { rid: frame.rid, connection };
}

describe("client one-shot discovery", () => {
  test("a one-shot discovery returns an in-scope roster without starting a watch", async () => {
    const {
      session: { client },
      gateway,
    } = await open(["team", "foreign"]);
    const discovery = client.discover(["team"]);
    const { rid, connection } = await oneShot(gateway, 1);
    connection.send(
      result("discover", rid, {
        tag: "ok",
        value: {
          peers: [{ peer: remotePeer(), label: "Writer", scopeIds: ["team"] }],
          watching: false,
        },
      }),
    );
    await expect(discovery).resolves.toStrictEqual({
      v: 2,
      op: "result",
      forOp: "discover",
      rid,
      outcome: {
        tag: "ok",
        value: { peers: [{ peer: TARGET, label: "Writer", scopeIds: ["team"] }], watching: false },
      },
    });
    expect(client.status()).toStrictEqual({
      status: "connected",
      connected: true,
      scopes: ["team", "foreign"],
      operations: 0,
    });
  });

  test.each([
    { mismatch: "an unrequested peer scope", scopeIds: ["team", "foreign"], watching: false },
    { mismatch: "an unsolicited watch", scopeIds: ["team"], watching: true },
  ])(
    "a one-shot reply claiming $mismatch rejects without returning its roster",
    async ({ scopeIds, watching }) => {
      const {
        session: { client },
        gateway,
      } = await open(["team", "foreign"]);
      const discovery = client.discover(["team"]);
      const { rid, connection } = await oneShot(gateway, 1);
      connection.send(
        result("discover", rid, {
          tag: "ok",
          value: { peers: [{ peer: remotePeer(), label: "Writer", scopeIds }], watching },
        }),
      );
      await expect(discovery).rejects.toMatchObject({ code: "protocol_error", possible: true });
      expect(client.status()).toStrictEqual({
        status: "protocol_error",
        connected: false,
        scopes: [],
        operations: 0,
      });
    },
  );

  test("aborting an unanswered discovery settles before its deadline and leaves the connection usable", async () => {
    const {
      session: { client },
      gateway,
      clock,
      connection,
    } = await open();
    const caller = new AbortController();
    const discovery = client.discover(["team"], caller.signal);
    const settled = vi.fn<(outcome: unknown) => void>();
    void discovery.then(settled, settled);
    const written = await oneShot(gateway, 1);
    expect(written.connection).toBe(connection);
    expect(settled).not.toHaveBeenCalled();
    expect(client.status()).toMatchObject({ connected: true, operations: 1 });
    const now = clock.now();
    caller.abort();
    await clock.advance(0);
    expect(clock.now()).toBe(now);
    expect(settled).toHaveBeenCalledTimes(1);
    await expect(discovery).rejects.toMatchObject({ code: "cancelled", possible: true });
    expect(client.status()).toStrictEqual({
      status: "connected",
      connected: true,
      scopes: ["team"],
      operations: 0,
    });

    const later = client.discover(["team"]);
    const followUp = await oneShot(gateway, 2);
    expect(followUp.connection).toBe(connection);
    expect(followUp.rid).not.toBe(written.rid);
    followUp.connection.send(
      result("discover", followUp.rid, {
        tag: "ok",
        value: { peers: [], watching: false },
      }),
    );
    await expect(later).resolves.toStrictEqual({
      v: 2,
      op: "result",
      forOp: "discover",
      rid: followUp.rid,
      outcome: { tag: "ok", value: { peers: [], watching: false } },
    });
    expect(client.status()).toMatchObject({ connected: true, operations: 0 });
    expect(gateway.connections).toHaveLength(1);
    expect(gateway.frames).toHaveLength(3);
  });
});

describe("client send receipt recovery", () => {
  test.each([
    {
      receipt: "a refusal",
      outcome: { tag: "not_admitted", messageId: UPDATE_ID, code: "forbidden" } as const,
      expected: { tag: "unknown", messageId: UPDATE_ID, code: "unavailable" },
    },
    { receipt: "a bound admission", outcome: admitted(UPDATE_ID), expected: accepted(UPDATE_ID) },
  ])(
    "a lost receipt followed by $receipt retries only the same message",
    async ({ outcome, expected }) => {
      const { session, clock, gateway, statuses } = await open();
      const randomness = vi.spyOn(Math, "random").mockReturnValue(0);
      onTestFinished(() => {
        randomness.mockRestore();
      });
      const recipient = memoryAdapterSession({ peer: remotePeer() });
      await recipient.register();
      const update = message({ id: UPDATE_ID, content: "bounded authored content" });
      const enteredBackoff = Promise.withResolvers<undefined>();
      const sending = sendWithRetries({
        sender: peer(),
        recipient: remotePeer(),
        scopeId: "team",
        message: update,
        deadline: 16_000,
        delay: async (milliseconds) => {
          enteredBackoff.resolve(undefined);
          await clock.delay(milliseconds);
        },
        request: async (rid, deadline) =>
          session.client.request(
            sendFrame({ rid, budgetMs: deadline - clock.now(), message: update }),
            undefined,
            deadline,
          ),
      });
      const first = await wireSend(gateway, 1);
      const original = first.frame;
      expect(original).toStrictEqual({
        v: 2,
        op: "send",
        rid: original.rid,
        to: TARGET,
        scopeId: "team",
        budgetMs: 15_000,
        message: {
          id: UPDATE_ID,
          kind: "update",
          format: "text",
          content: "bounded authored content",
        },
      });
      expect(
        recipient.deliver(
          wireDelivery(0, {
            rid: original.rid,
            from: peer(),
            to: original.to,
            message: original.message,
          }),
        ).outcome,
      ).toStrictEqual(accepted(UPDATE_ID));
      await first.connection.close();
      await statuses.matching((text) => text === "peers ✕ offline");
      expect(gateway.frames).toHaveLength(2);
      await enteredBackoff.promise;
      await clock.advance(100);
      const registration = await gateway.registration(1);
      registration.reply({ tag: "ok", value: { peer: peer(), scopeIds: ["team"] } });
      const retry = await wireSend(gateway, 3);
      expect(retry.frame).toStrictEqual({
        v: 2,
        op: "send",
        rid: retry.frame.rid,
        to: TARGET,
        scopeId: "team",
        budgetMs: 14_900,
        message: {
          id: UPDATE_ID,
          kind: "update",
          format: "text",
          content: "bounded authored content",
        },
      });
      expect(original.rid).toMatch(/^[\da-f]{32}$/u);
      expect(retry.frame.rid).toMatch(/^[\da-f]{32}$/u);
      expect(retry.frame.rid).not.toBe(original.rid);
      retry.connection.send(result("send", retry.frame.rid, outcome));
      await expect(sending).resolves.toStrictEqual(expected);
      await clock.advance(15_000);
      expect(gateway.frames.map(({ frame }) => frame.op)).toStrictEqual([
        "register",
        "send",
        "register",
        "send",
      ]);
      expect(
        recipient.session.take(8).messages.map(({ message: authored }) => authored),
      ).toStrictEqual([
        { id: UPDATE_ID, kind: "update", format: "text", content: "bounded authored content" },
      ]);
      expect(session.status()).toMatchObject({ operations: 0, relations: 0 });
    },
  );

  test("an admitted receipt with the right request ID but wrong message ID is unknown and is never retried", async () => {
    const { session, clock, gateway } = await open();
    const sending = session.send(
      remotePeer(),
      "team",
      message({ id: UPDATE_ID, content: "bounded authored content" }),
    );
    const { frame, connection } = await wireSend(gateway, 1);
    expect(frame.message).toStrictEqual({
      id: UPDATE_ID,
      kind: "update",
      format: "text",
      content: "bounded authored content",
    });
    connection.send(result("send", frame.rid, admitted("f".repeat(32))));
    await expect(sending).resolves.toStrictEqual({
      tag: "unknown",
      messageId: UPDATE_ID,
      code: "protocol_error",
    });
    await clock.advance(15_000);
    expect(gateway.frames.map(({ frame: written }) => written.op)).toStrictEqual([
      "register",
      "send",
    ]);
    expect(gateway.connections).toHaveLength(1);
    expect(session.status()).toMatchObject({ connected: false, scopes: [], operations: 0 });
  });
});
