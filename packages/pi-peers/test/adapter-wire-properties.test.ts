import assert from "node:assert/strict";
import { Socket } from "node:net";
import { setImmediate as socketTurn } from "node:timers/promises";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.js";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.js";
import { connectTransport } from "../adapter/transport.js";
import type { Reply, Request } from "../adapter/transport.js";
import type { Frame } from "../protocol/schema.js";
import { decodeFrame, encodeFrame } from "../protocol/wire.js";
import { inboxFixture, wireDelivery } from "./inbox-session-fixture.js";

type Discovery = Extract<Reply, { forOp: "discover" }>;
type Roster = Extract<Discovery["outcome"], { tag: "ok" }>["value"]["peers"];
type RosterEvent = Extract<Frame, { op: "roster.event" }>["event"];

function scriptedSocket(blocked = false) {
  const socket = new Socket();
  const writes: Array<{ bytes: Buffer; complete: () => void }> = [];
  Reflect.set(socket, "write", (bytes: Buffer, complete: () => void) => {
    writes.push({ bytes, complete });
    if (!blocked) {
      complete();
    }
    return !blocked;
  });
  return {
    socket,
    writes,
    feed: (bytes: Uint8Array) => socket.emit("data", Buffer.from(bytes)),
    receive: (frame: Frame) => socket.emit("data", encodeFrame(frame, "adapter-delivery")),
    last: () => {
      const write = writes.at(-1);
      assert.ok(write);
      return decodeFrame(write.bytes, "local-client");
    },
    complete: (index: number) => {
      const write = writes[index];
      assert.ok(write);
      write.complete();
    },
  };
}

function rid(index: number) {
  return index.toString(16).padStart(32, "0");
}

const self = wireDelivery(0).to;
const remote = wireDelivery(0).from;
const scopes = ["team", "other"];

const registerClient = "register";
const validateReply = "validateReply";
const rosterEvent = "roster";
const disconnectClient = "disconnected";

async function wireClient() {
  const wire = scriptedSocket();
  const { session } = inboxFixture();
  const { client } = session;
  const deadline = performance.now() + 5000;
  const connecting = connectTransport(
    {
      socketPath: "/unused-wire.sock",
      deadline,
      incoming: () => {
        throw new Error("Unexpected inbound request");
      },
      event: (event) => {
        client[rosterEvent](event);
      },
      validateReply: (request, reply) => {
        client[validateReply](request, reply);
      },
      disconnected: (code) => {
        client[disconnectClient](code);
      },
    },
    () => wire.socket,
  );
  wire.socket.emit("connect");
  const connection = await connecting;
  return {
    wire,
    client,
    connection,
    close: () => {
      connection.close();
      session.close();
    },
    register: async () =>
      client[registerClient](connection, {
        expected: undefined,
        deadline,
        signal: new AbortController().signal,
        current: () => true,
      }),
  };
}

type ClientWire = Awaited<ReturnType<typeof wireClient>>;

function closeRequest(index: number): Extract<Request, { op: "close" }> {
  return { v: 2, op: "close", rid: rid(index) };
}

function closeReply(id: string): Reply {
  return { v: 2, op: "result", rid: id, forOp: "close", outcome: { tag: "ok", value: {} } };
}

function registration(id: string, scopeIds: ReadonlyArray<string>, peer = self): Reply {
  return {
    v: 2,
    op: "result",
    rid: id,
    forOp: "register",
    outcome: { tag: "ok", value: { peer, scopeIds } },
  };
}

function discovery(id: string, peers: Roster, watching: boolean): Discovery {
  return {
    v: 2,
    op: "result",
    rid: id,
    forOp: "discover",
    outcome: { tag: "ok", value: { peers, watching } },
  };
}

function sending(index: number, content = "body"): Extract<Request, { op: "send" }> {
  return {
    v: 2,
    op: "send",
    rid: rid(index),
    to: remote,
    scopeId: "team",
    budgetMs: 1000,
    message: { ...wireDelivery(index).message, content },
  };
}

function observe(pending: Promise<unknown>) {
  const settled: Array<unknown> = [];
  const result = pending.then(
    (reply) => {
      return settled.push(reply);
    },
    (error: unknown) => {
      settled.push(error);
    },
  );
  return { settled, result };
}

async function acceptRegistration(fx: ClientWire, scope: string) {
  const waiting = fx.register();
  const request = fx.wire.last();
  assert.equal(request.op, "register");
  fx.wire.receive(registration(request.rid, [scope]));
  await expect(waiting).resolves.toBe(fx.connection);
  expect(fx.client.status()).toMatchObject({ connected: true, scopes: [scope] });
}

const bindingCases = [
  "registration scope",
  "registration identity",
  "operation",
  "message",
  "discovery scope",
  "watch flag",
  "valid before malformed",
] as const;
type Binding = (typeof bindingCases)[number];

async function refuseRegistration(fx: ClientWire, kind: Binding, scope: string) {
  const pending = observe(fx.register());
  const request = fx.wire.last();
  assert.equal(request.op, "register");
  const reply =
    kind === "registration scope"
      ? registration(request.rid, [scope, "foreign"])
      : registration(request.rid, [scope], remote);
  fx.wire.receive(reply);
  await pending.result;
  expect(pending.settled).toMatchObject([{ code: "protocol_error" }]);
  expect(fx.client.status()).toMatchObject({ connected: false, scopes: [] });
}

function bindingReply(kind: Binding, index: number, scope: string): Reply {
  const id = rid(index);
  const replies = {
    operation: discovery(id, [], false),
    message: {
      v: 2,
      op: "result",
      rid: id,
      forOp: "send",
      outcome: { tag: "admitted", messageId: rid(index + 1), correlation: "none", durable: false },
    },
    "discovery scope": discovery(
      id,
      [{ peer: remote, scopeIds: [scope, "foreign"], label: "Remote" }],
      true,
    ),
    "watch flag": discovery(id, [], false),
  } satisfies Partial<Record<Binding, Reply>>;
  const byKind: Partial<Record<Binding, Reply>> = replies;
  return byKind[kind] ?? closeReply(id);
}

async function overlappingBindings(
  { client, wire }: ClientWire,
  kind: Binding,
  index: number,
  scope: string,
  split: number,
) {
  const cancelled = new AbortController();
  const stale = observe(client.request(closeRequest(index - 1), cancelled.signal));
  const request = kind === "message" ? sending(index) : closeRequest(index);
  const watching = kind === "discovery scope" || kind === "watch flag";
  const live = observe(watching ? client.discover([scope], true) : client.request(request));
  await socketTurn();
  cancelled.abort();
  wire.receive(discovery(rid(index - 1), [], false));
  await socketTurn();
  expect(stale.settled).toMatchObject([{ code: "cancelled", possible: true }]);
  expect(live.settled).toStrictEqual([]);
  expect(client.status().connected).toBe(true);
  const reply = { ...bindingReply(kind, index, scope), rid: wire.last().rid };
  const bytes = encodeFrame(reply, "adapter-delivery");
  wire.feed(bytes.subarray(0, split));
  wire.feed(
    kind === "valid before malformed"
      ? Buffer.concat([bytes.subarray(split), Buffer.alloc(4)])
      : bytes.subarray(split),
  );
  await socketTurn();
  expect(live.settled).toMatchObject(
    kind === "valid before malformed" ? [reply] : [{ code: "protocol_error", possible: true }],
  );
  expect(client.status()).toMatchObject({ connected: false, watching: false, scopes: [] });
}

async function checkBindings(tc: TestCase, hit: (label: Binding) => void) {
  const kind = tc.draw(sampledFrom(bindingCases));
  const scope = tc.draw(sampledFrom(scopes));
  const index = tc.draw(integers({ minValue: 10, maxValue: 1000 }));
  const split = tc.draw(integers({ minValue: 1, maxValue: 25 }));
  tc.note(JSON.stringify({ kind, scope, index, split }));
  const fx = await wireClient();
  try {
    if (kind === "registration scope" || kind === "registration identity") {
      await refuseRegistration(fx, kind, scope);
    } else {
      await acceptRegistration(fx, scope);
      await overlappingBindings(fx, kind, index, scope, split);
    }
    hit(kind);
  } finally {
    fx.close();
  }
}

async function openWatch({ client, wire }: ClientWire, scope: string, peers: Roster) {
  const pending = observe(client.discover([scope], true));
  await socketTurn();
  const sent = wire.last();
  expect(sent).toMatchObject({ op: "discover", watch: true, scopeIds: [scope] });
  const snapshot = discovery(sent.rid, peers, true);
  wire.receive(snapshot);
  await socketTurn();
  expect(pending.settled).toStrictEqual([snapshot]);
  return sent.rid;
}

async function assertWatch(
  { client, wire }: ClientWire,
  scope: string,
  roster: ReadonlyMap<string, Roster[number]>,
) {
  const writes = wire.writes.length;
  expect(client.status().watching).toBe(true);
  const reply = await client.discover([scope], true);
  expect(reply.outcome).toStrictEqual({
    tag: "ok",
    value: { watching: true, peers: [...roster.values()] },
  });
  expect(wire.writes).toHaveLength(writes);
}

async function checkWatch(tc: TestCase, hit: (label: string) => void) {
  const scope = tc.draw(sampledFrom(scopes));
  const pick = tc.draw(integers({ minValue: 0, maxValue: 59 }));
  const removeFirst = tc.draw(booleans());
  tc.note(JSON.stringify({ scope, pick, removeFirst }));
  const fx = await wireClient();
  try {
    await acceptRegistration(fx, scope);
    const stale = await openWatch(fx, scope, []);
    fx.wire.receive({ v: 2, op: "roster.event", rid: stale, event: invalidated });
    expect(fx.client.status().watching).toBe(false);
    const peers = Array.from({ length: 61 }, (_, index) => ({
      peer: { ...remote, sessionId: `peer-${index}` },
      scopeIds: [scope],
      label: "Original",
    }));
    const active = await openWatch(fx, scope, peers.slice(0, 60));
    expect(active).not.toStrictEqual(stale);
    hit("rewatch");
    await checkRoster(fx, { stale, active, peers, scope, pick, removeFirst }, hit);
  } finally {
    fx.close();
  }
}

const invalidated = { tag: "invalidated", reason: "policy_changed" } as const;
type WatchTrace = {
  stale: string;
  active: string;
  peers: Roster;
  scope: string;
  pick: number;
  removeFirst: boolean;
};

async function checkRoster(fx: ClientWire, trace: WatchTrace, hit: (label: string) => void) {
  const { stale, active, peers, scope, pick, removeFirst } = trace;
  const model = new Map(peers.slice(0, 60).map((peer) => [peer.peer.sessionId, peer]));
  const selected = peers[pick];
  const extra = peers[60];
  assert.ok(selected && extra);
  const event = (id: string, value: RosterEvent) =>
    fx.wire.receive({ v: 2, op: "roster.event", rid: id, event: value });
  event(stale, invalidated);
  event(stale, { tag: "remove", peer: selected.peer });
  await assertWatch(fx, scope, model);
  hit("stale invalidation");
  const update = { ...selected, label: "Replacement" };
  event(active, { tag: "upsert", peer: update });
  model.set(selected.peer.sessionId, update);
  await assertWatch(fx, scope, model);
  hit("replacement at cap");
  if (removeFirst) {
    event(active, { tag: "remove", peer: selected.peer });
    event(active, { tag: "upsert", peer: extra });
    model.delete(selected.peer.sessionId);
    model.set(extra.peer.sessionId, extra);
    await assertWatch(fx, scope, model);
    hit("slot reused");
  }
  event(active, {
    tag: "upsert",
    peer: { ...extra, peer: { ...extra.peer, sessionId: "overflow" } },
  });
  expect(fx.client.status()).toMatchObject({
    connected: false,
    watching: false,
    status: "protocol_error",
  });
  hit("overflow refused");
}

async function blockedTransport() {
  const wire = scriptedSocket(true);
  const inbox = inboxFixture();
  inbox.register();
  const disconnects: Array<string> = [];
  const connecting = connectTransport(
    {
      socketPath: "/unused-blocked.sock",
      deadline: 5000,
      incoming: (request) => {
        assert.equal(request.op, "deliver");
        return {
          v: 2,
          op: "result",
          rid: request.rid,
          forOp: "deliver",
          outcome: inbox.deliver(request),
        };
      },
      event: () => undefined,
      validateReply: () => undefined,
      disconnected: (code) => {
        disconnects.push(code);
      },
    },
    () => wire.socket,
  );
  wire.socket.emit("connect");
  const connection = await connecting;
  return {
    connection,
    wire,
    disconnects,
    close: () => {
      connection.close();
      inbox.session.close();
    },
  };
}

type BlockedWire = Awaited<ReturnType<typeof blockedTransport>>;

function sendReply(request: ReturnType<typeof sending>): Reply {
  return {
    v: 2,
    op: "result",
    rid: request.rid,
    forOp: "send",
    outcome: {
      tag: "admitted",
      messageId: request.message.id,
      correlation: "none",
      durable: false,
    },
  };
}

function releaseSlot(fx: BlockedWire, reply: Reply, split: number) {
  const delivery = wireDelivery(499);
  const inbound = Buffer.concat([
    encodeFrame(reply, "adapter-delivery"),
    encodeFrame(delivery, "adapter-delivery"),
  ]);
  fx.wire.feed(inbound.subarray(0, split));
  expect(fx.connection.pendingCount()).toBe(8);
  fx.wire.feed(inbound.subarray(split));
  expect(fx.connection.pendingCount()).toBe(7);
  expect(fx.wire.last()).toMatchObject({
    rid: delivery.rid,
    forOp: "deliver",
    outcome: { tag: "admitted", messageId: delivery.message.id },
  });
}

async function checkWriteQueue(
  fx: BlockedWire,
  content: string,
  gap: number,
  split: number,
  hit: (label: string) => void,
) {
  const abort = new AbortController();
  const queue = async (index: number, signal?: AbortSignal) =>
    fx.connection.request(sending(index, content), 15_000, signal);
  const initial = Array.from({ length: 8 }, (_, index) =>
    observe(queue(index, index === 0 ? abort.signal : undefined)),
  );
  await expect(queue(8)).rejects.toMatchObject({ code: "overloaded", possible: false });
  hit("ninth slot refused");
  abort.abort();
  await initial[0]?.result;
  expect(initial[0]?.settled).toMatchObject([{ code: "cancelled", possible: true }]);
  vi.advanceTimersByTime(gap);
  const ninth = observe(queue(8));
  const reply = sendReply(sending(1));
  releaseSlot(fx, reply, split);
  await initial[1]?.result;
  expect(initial[1]?.settled).toStrictEqual([reply]);
  await expect(queue(9)).rejects.toMatchObject({ code: "overloaded", possible: false });
  hit("charged abort with control receipt");
  fx.wire.complete(8);
  vi.advanceTimersByTime(gap);
  const newest = observe(queue(9));
  expect(fx.wire.writes).toHaveLength(11);
  finishOldWrites(fx, gap);
  await newest.result;
  await ninth.result;
  expect(newest.settled).toMatchObject([{ code: "unavailable", possible: true }]);
  expect(ninth.settled).toMatchObject([{ code: "unavailable", possible: true }]);
  expect(fx.connection.pendingCount()).toBe(0);
  hit("out of order completion retains next deadline");
}

function finishOldWrites(fx: BlockedWire, gap: number) {
  for (let index = 0; index < 8; index++) {
    fx.wire.complete(index);
  }
  fx.wire.complete(9);
  vi.advanceTimersByTime(4999);
  expect(fx.disconnects).toStrictEqual([]);
  vi.advanceTimersByTime(1);
  expect(performance.now()).toBe(5000 + 2 * gap);
  expect(fx.disconnects).toStrictEqual(["unavailable"]);
  fx.wire.complete(10);
  expect(fx.disconnects).toStrictEqual(["unavailable"]);
}

async function checkBounds(tc: TestCase, hit: (label: string) => void) {
  const size = tc.draw(integers({ minValue: 23_200, maxValue: 24_000 }));
  const gap = tc.draw(integers({ minValue: 1, maxValue: 2000 }));
  const split = tc.draw(integers({ minValue: 1, maxValue: 25 }));
  tc.note(JSON.stringify({ size, gap, split }));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const fx = await blockedTransport();
  try {
    await checkWriteQueue(fx, "x".repeat(size), gap, split, hit);
  } finally {
    fx.close();
    vi.useRealTimers();
  }
}

describe("adapter wire state", () => {
  test(
    "only matching pending replies can publish adapter results",
    { timeout: propertyTimeout(5000) },
    async () => {
      const reached = await reachRun(propertySettings(), bindingCases, checkBindings);
      expect(reached.size).toBe(bindingCases.length);
    },
  );
  test(
    "invalidated watch epochs cannot change a successor's capped roster",
    { timeout: propertyTimeout(5000) },
    async () => {
      const reached = await reachRun(
        propertySettings(),
        ["rewatch", "stale invalidation", "replacement at cap", "slot reused", "overflow refused"],
        checkWatch,
      );
      expect(reached.size).toBe(5);
    },
  );
  test(
    "stream settlement, write accounting and pending slots stay independent under backpressure",
    { timeout: propertyTimeout(5000) },
    async () => {
      const reached = await reachRun(
        propertySettings(),
        [
          "ninth slot refused",
          "charged abort with control receipt",
          "out of order completion retains next deadline",
        ],
        checkBounds,
      );
      expect(reached.size).toBe(3);
    },
  );
});
