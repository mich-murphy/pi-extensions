import { describe, expect, onTestFinished, test, vi } from "vitest";
import { validateBoundReply } from "../adapter/replies.js";
import type { Reply, Request } from "../adapter/transport.js";
import { adapterSession } from "./support/adapter-session.js";
import { testClock } from "./support/clock.js";
import {
  config,
  frameBytes,
  hexId,
  message,
  peer,
  remotePeer,
  result,
  sendFrame,
} from "./support/frames.js";
import { memoryTransport } from "./support/memory-transport.js";

const REGISTER = "register";
const DISCONNECTED = "disconnected";
const SELF = { machineId: "alpha", sessionId: "me", runtimeNonce: "a".repeat(32) };
const FAILURE = { code: "protocol_error", possible: true };
const OK = { tag: "ok", value: {} } as const;

function discover(rid: string, scope: string) {
  return { v: 2, op: "discover", rid, scopeIds: [scope], watch: false } as const;
}

function discovered(rid: string, watching = false, scopes: Array<string> = []) {
  return result("discover", rid, {
    tag: "ok",
    value: {
      watching,
      peers: scopes.length === 0 ? [] : [{ peer: remotePeer(), label: "Writer", scopeIds: scopes }],
    },
  });
}

async function registering(scope: string) {
  testClock();
  const { session } = adapterSession({ config: config({ scopeIds: [scope, "extra"] }) });
  const { client } = session;
  const io = memoryTransport({
    validateReply: (request, reply) => {
      validateBoundReply(request, reply, session.peer);
    },
    disconnected: (code) => {
      client[DISCONNECTED](code);
    },
  });
  const lifetime = new AbortController();
  onTestFinished(() => {
    lifetime.abort();
  });
  const opening = io.open(2000, lifetime.signal);
  const socket = await io.sockets.at(0);
  socket.accept();
  const connection = await opening;
  const registration = client[REGISTER](connection, {
    expected: undefined,
    deadline: 2000,
    signal: lifetime.signal,
    current: () => connection.isOpen(),
  });
  const { frame } = await socket.writes.at(0);
  return { ...io, client, connection, socket, registration, rid: frame.rid };
}

async function registered(scope: string) {
  const io = await registering(scope);
  io.socket.send(
    result("register", io.rid, { tag: "ok", value: { peer: peer(), scopeIds: [scope] } }),
  );
  await io.registration;
  return io;
}

describe("transport reply binding", () => {
  test("a matching registration can publish a strict subset of the requested scopes", async () => {
    const { client, socket, disconnected, rid } = await registered("other");
    expect(socket.writes.items.map(({ frame }) => frame)).toStrictEqual([
      {
        v: 2,
        op: "register",
        rid,
        sessionId: "me",
        runtimeNonce: SELF.runtimeNonce,
        scopeIds: ["other", "extra"],
        label: "Pi",
      },
    ]);
    expect(rid).toMatch(/^[\da-f]{32}$/u);
    expect(client.status()).toStrictEqual({
      status: "connected",
      connected: true,
      scopes: ["other"],
      operations: 0,
    });
    expect(disconnected.items).toStrictEqual([]);
  });

  test.each([
    { label: "foreign scope", scope: "team", responsePeer: SELF, scopes: ["team", "foreign"] },
    {
      label: "wrong peer",
      scope: "other",
      responsePeer: { machineId: "remote", sessionId: "sender", runtimeNonce: "a".repeat(32) },
      scopes: ["other"],
    },
  ])(
    "a registration with a $label cannot publish a connection",
    async ({ scope, responsePeer, scopes }) => {
      const { client, socket, disconnected, registration, rid } = await registering(scope);
      socket.send(
        result("register", rid, { tag: "ok", value: { peer: responsePeer, scopeIds: scopes } }),
      );
      await expect(registration).rejects.toMatchObject(FAILURE);
      expect(client.status()).toMatchObject({ connected: false, scopes: [] });
      expect(socket.destroyed).toBe(true);
      expect(disconnected.items).toStrictEqual(["protocol_error"]);
    },
  );

  const mismatches: ReadonlyArray<{
    label: string;
    scope: string;
    index: number;
    split: number;
    request: (rid: string, scope: string) => Request;
    reply: (rid: string, scope: string) => Reply;
  }> = [
    {
      label: "operation",
      scope: "team",
      index: 10,
      split: 1,
      request: (rid) => ({ v: 2, op: "close", rid }),
      reply: (rid) => discovered(rid),
    },
    {
      label: "message ID",
      scope: "other",
      index: 1000,
      split: 25,
      request: (rid) => sendFrame({ rid, scopeId: "other", message: message({ id: hexId(1000) }) }),
      reply: (rid) =>
        result("send", rid, {
          tag: "admitted",
          messageId: hexId(1001),
          correlation: "none",
          durable: false,
        }),
    },
    {
      label: "descriptor scopes",
      scope: "team",
      index: 99,
      split: 3,
      request: discover,
      reply: (rid, scope) => discovered(rid, false, [scope, "foreign"]),
    },
    {
      label: "watch flag",
      scope: "other",
      index: 512,
      split: 12,
      request: discover,
      reply: (rid) => discovered(rid, true),
    },
  ];

  test.each(mismatches)(
    "a stale wrong operation is ignored but a live mismatch in $label disconnects",
    async ({ scope, index, split, request, reply }) => {
      const { client, connection, socket, disconnected } = await registered(scope);
      const abort = new AbortController();
      const staleRid = hexId(index - 1);
      const liveRid = hexId(index);
      const stale = connection.request({ v: 2, op: "close", rid: staleRid }, 2000, abort.signal);
      const live = connection.request(request(liveRid, scope), 2000);
      const settled = vi.fn<(outcome: unknown) => void>();
      void live.then(settled, settled);
      expect(socket.writes.items.slice(1).map(({ frame }) => frame.rid)).toStrictEqual([
        staleRid,
        liveRid,
      ]);
      abort.abort();
      await expect(stale).rejects.toMatchObject({ code: "cancelled", possible: true });
      socket.send(discovered(staleRid));
      const bad = frameBytes(reply(liveRid, scope));
      socket.feed(bad.subarray(0, split));
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();
      expect(connection.pendingCount()).toBe(1);
      expect(client.status()).toMatchObject({ connected: true, scopes: [scope] });
      expect(disconnected.items).toStrictEqual([]);
      socket.feed(bad.subarray(split));
      await expect(live).rejects.toMatchObject(FAILURE);
      expect(settled).toHaveBeenCalledTimes(1);
      expect(connection.pendingCount()).toBe(0);
      expect(client.status()).toMatchObject({ connected: false, scopes: [] });
      expect(disconnected.items).toStrictEqual(["protocol_error"]);
      expect(socket.writes.items).toHaveLength(3);
    },
  );

  test.each([
    { boundary: "after the first prefix byte", split: 1, scope: "team", index: 10 },
    { boundary: "inside the JSON body", split: 25, scope: "other", index: 1000 },
    { boundary: "exactly between frames", split: Infinity, scope: "team", index: 150 },
  ])(
    "a valid close result survives a malformed frame with a split $boundary",
    async ({ split, scope, index }) => {
      const { client, connection, socket, disconnected } = await registered(scope);
      const rid = hexId(index);
      const pending = connection.request({ v: 2, op: "close", rid }, 2000);
      const settled = vi.fn<(outcome: unknown) => void>();
      void pending.then(settled, settled);
      const bytes = frameBytes(result("close", rid, OK));
      const boundary = Math.min(split, bytes.length);
      socket.feed(bytes.subarray(0, boundary));
      expect(disconnected.items).toStrictEqual([]);
      socket.feed(Buffer.concat([bytes.subarray(boundary), Buffer.alloc(4)]));
      const expected = {
        v: 2,
        op: "result",
        forOp: "close",
        rid,
        outcome: { tag: "ok", value: {} },
      };
      await expect(pending).resolves.toStrictEqual(expected);
      expect(settled.mock.calls).toStrictEqual([[expected]]);
      expect(client.status()).toMatchObject({ connected: false, scopes: [] });
      expect(connection.pendingCount()).toBe(0);
      expect(disconnected.items).toStrictEqual(["protocol_error"]);
    },
  );
});
