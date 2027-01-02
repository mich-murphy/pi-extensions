import { describe, expect, test, vi } from "vitest";
import { frameBodyLength } from "../protocol/wire.js";
import { testClock } from "./support/clock.js";
import { frameBytes, hexId, result } from "./support/frames.js";
import { memoryTransport } from "./support/memory-transport.js";

const ID = "11111111111111111111111111111111";
const CLOSE = { v: 2, op: "close", rid: ID } as const;
const REMOVE = `{"v":2,"rid":"${ID}","op":"roster.event","event":{"tag":"remove","peer":{"machineId":"beta","sessionId":"them","runtimeNonce":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}}}`;
const REMOVAL = {
  v: 2,
  rid: ID,
  op: "roster.event",
  event: {
    tag: "remove",
    peer: {
      machineId: "beta",
      sessionId: "them",
      runtimeNonce: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    },
  },
};

function removalBatch() {
  const count = 700;
  const template = REMOVE.replace('"them"', '""');
  const capacity = 262_144 - count * (4 + Buffer.byteLength(template));
  const frames = Array.from({ length: count }, (_, index) => {
    const length = Math.floor((capacity + index) / count);
    const sessionId = String(index).padStart(length, "s");
    return {
      bytes: frameBytes(REMOVE.replace('"them"', `"${sessionId}"`)),
      event: { ...REMOVAL, event: { tag: "remove", peer: { ...REMOVAL.event.peer, sessionId } } },
    };
  });
  return {
    bytes: Buffer.concat(frames.map(({ bytes }) => bytes)),
    events: frames.map(({ event }) => event),
  };
}

async function open() {
  const clock = testClock();
  const transport = memoryTransport();
  const opening = transport.open(2000);
  const socket = await transport.sockets.at(0);
  socket.accept();
  return { clock, ...transport, socket, connection: await opening };
}

describe("transport framing and request slots", () => {
  test.each([
    [-10, 1],
    [0, 1],
    [250, 250],
    [50_000, 5000],
  ])("bounds a silent socket handshake with %i ms left to %i ms", async (remaining, wait) => {
    const clock = testClock();
    const transport = memoryTransport();
    const opening = transport.open(clock.now() + remaining);
    const rejected = vi.fn<(error: unknown) => void>();
    void opening.catch(rejected);
    const socket = await transport.sockets.at(0);
    const detached = vi.spyOn(socket, "off");
    const connectListener = socket.listeners("connect").at(-1);
    const setupErrorListener = socket.listeners("error").at(-1);
    await clock.advance(wait - 1);
    expect(rejected).not.toHaveBeenCalled();
    expect(socket.destroyed).toBe(false);
    await clock.advance(1);
    expect(rejected).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ code: "unavailable", possible: false, peerClosed: false }),
    );
    expect(socket.destroyed).toBe(true);
    expect(detached).toHaveBeenCalledWith("connect", connectListener);
    expect(detached).toHaveBeenCalledWith("error", setupErrorListener);
    expect(transport.disconnected.items).toStrictEqual([]);
    expect(clock.timerCount()).toBe(0);
  });

  test.each([
    {
      order: "before",
      preopen: (caller: AbortController) => {
        caller.abort();
      },
    },
    { order: "after", preopen: (_caller: AbortController) => undefined },
  ])("cancels a handshake $order dialing", async ({ preopen }) => {
    const clock = testClock();
    const transport = memoryTransport();
    const caller = new AbortController();
    preopen(caller);
    const opening = transport.open(2000, caller.signal);
    const rejected = vi.fn<(error: unknown) => void>();
    void opening.catch(rejected);
    const socket = await transport.sockets.at(0);
    caller.abort();
    await clock.advance(0);
    expect(rejected).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ code: "cancelled", possible: false, peerClosed: false }),
    );
    expect(socket.destroyed).toBe(true);
    expect(transport.disconnected.items).toStrictEqual([]);
    expect(clock.timerCount()).toBe(0);
  });

  test.each(["error", "close"])(
    "a socket %s clears the assembly deadline and fails a write as peer-closed",
    async (event) => {
      const { clock, connection, socket, disconnected } = await open();
      const pending = connection.request(CLOSE, 2000);
      const rejected = vi.fn<(error: unknown) => void>();
      void pending.catch(rejected);
      socket.feed(frameBytes(REMOVE).subarray(0, 2));
      expect(clock.timerCount()).toBe(2);
      socket.emit(event, new Error("socket dropped"));
      await clock.advance(0);
      expect(rejected).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ code: "unavailable", possible: true, peerClosed: true }),
      );
      expect(disconnected.items).toStrictEqual(["unavailable"]);
      expect(socket.destroyed).toBe(true);
      expect(clock.timerCount()).toBe(0);
    },
  );

  test("rejects a link frame if the connection has no link consumer", async () => {
    const { clock, connection, socket, disconnected } = await open();
    const pending = connection.request(CLOSE, 2000);
    const rejected = vi.fn<(error: unknown) => void>();
    void pending.catch(rejected);
    socket.send({ v: 2, op: "link.state", rid: ID, machineId: "beta", state: "down", since: 10 });
    await clock.advance(0);
    expect(rejected).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ code: "protocol_error", possible: true, peerClosed: false }),
    );
    expect(disconnected.items).toStrictEqual(["protocol_error"]);
  });

  test("cleans up the request listener both on a reply and on a write rejected before dispatch", async () => {
    const { clock, connection, socket } = await open();
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, "addEventListener");
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const reply = result("close", ID, { tag: "ok", value: {} });
    const pending = connection.request(CLOSE, 2000, controller.signal);
    socket.send(reply);
    await expect(pending).resolves.toStrictEqual(reply);
    expect(remove).toHaveBeenNthCalledWith(1, "abort", add.mock.calls[0]?.[1]);
    await expect(
      connection.request({ ...CLOSE, rid: "not-an-id" }, 2000, controller.signal),
    ).rejects.toMatchObject({ code: "protocol_error", possible: false, peerClosed: false });
    expect(remove).toHaveBeenNthCalledWith(2, "abort", add.mock.calls[1]?.[1]);
    expect(controller.signal.aborted).toBe(false);
    expect(clock.timerCount()).toBe(0);
    expect(connection.pendingCount()).toBe(0);
    expect(socket.writes.items).toHaveLength(1);
  });

  test("eight discovery slots fill, a ninth request cannot write, and abort frees all slots", async () => {
    const { connection, socket, disconnected } = await open();
    const abort = new AbortController();
    const requests = Array.from(
      { length: 8 },
      (_, i) =>
        ({
          v: 2,
          op: "discover",
          rid: hexId(i + 10),
          scopeIds: ["team"],
          watch: false,
        }) as const,
    );
    const pending = requests.map(async (request) =>
      connection.request(request, 2000, abort.signal),
    );
    expect(connection.pendingCount()).toBe(8);
    await expect(connection.request(CLOSE, 2000)).rejects.toMatchObject({
      code: "overloaded",
      possible: false,
    });
    expect(socket.writes.items.map(({ frame }) => frame)).toStrictEqual(requests);
    abort.abort();
    await Promise.all(
      pending.map(async (reply) =>
        expect(reply).rejects.toMatchObject({
          code: "cancelled",
          possible: true,
          message: "Session communication cancelled",
        }),
      ),
    );
    expect(connection.pendingCount()).toBe(0);
    expect(connection.isOpen()).toBe(true);
    expect(disconnected.items).toStrictEqual([]);
  });

  test("a ten-millisecond request times out without poisoning the connection", async () => {
    const { clock, connection, socket, disconnected } = await open();
    await expect(connection.request(CLOSE, 1010, AbortSignal.abort())).rejects.toMatchObject({
      code: "cancelled",
      possible: false,
    });
    await expect(connection.request(CLOSE, 999)).rejects.toMatchObject({
      code: "unavailable",
      possible: false,
    });
    const atDeadline = connection.request(CLOSE, clock.now());
    void atDeadline.catch(() => undefined);
    expect(socket.writes.items).toHaveLength(0);
    await expect(atDeadline).rejects.toMatchObject({ code: "unavailable", possible: false });
    const caller = new AbortController();
    const remove = vi.spyOn(caller.signal, "removeEventListener");
    const pending = connection.request(CLOSE, 1010, caller.signal);
    const settled = vi.fn<(outcome: unknown) => void>();
    void pending.then(settled, settled);
    expect(socket.writes.items.map(({ frame }) => frame)).toStrictEqual([
      { v: 2, op: "close", rid: ID },
    ]);
    await clock.advance(9);
    expect(settled).not.toHaveBeenCalled();
    expect(connection.pendingCount()).toBe(1);
    await clock.advance(1);
    await expect(pending).rejects.toMatchObject({ code: "unavailable", possible: true });
    expect(remove).toHaveBeenCalledExactlyOnceWith("abort", expect.any(Function));
    expect(connection.pendingCount()).toBe(0);
    socket.send(result("close", ID, { tag: "ok", value: {} }));
    expect(connection.isOpen()).toBe(true);
    expect(disconnected.items).toStrictEqual([]);
    const rid = "22222222222222222222222222222222";
    const live = connection.request({ ...CLOSE, rid }, 2000);
    socket.send(result("close", rid, { tag: "ok", value: {} }));
    await expect(live).resolves.toStrictEqual({
      v: 2,
      op: "result",
      forOp: "close",
      rid,
      outcome: { tag: "ok", value: {} },
    });
    socket.feed(Buffer.from([0, 0, 0, 0]));
    expect(disconnected.items).toStrictEqual(["protocol_error"]);
    expect(socket.destroyed).toBe(true);
    await expect(connection.request(CLOSE, 2000)).rejects.toMatchObject({
      code: "unavailable",
      possible: false,
    });
    expect(socket.writes.items).toHaveLength(2);
  });

  test("frame prefixes allow lengths one through 32764 and reject zero and 32765", async () => {
    expect(frameBodyLength(Buffer.from([0, 0, 0, 1]))).toBe(1);
    expect(frameBodyLength(Buffer.from([0, 0, 127, 252]))).toBe(32_764);
    expect(() => frameBodyLength(Buffer.from([0, 0, 0, 0]))).toThrow(
      "Invalid session communication frame",
    );
    expect(() => frameBodyLength(Buffer.from([0, 0, 127, 253]))).toThrow(
      "Invalid session communication frame",
    );
    const { clock, socket, events, disconnected } = await open();
    const largest = frameBytes(REMOVE.padEnd(32_764));
    expect(largest).toHaveLength(32_768);
    socket.feed(largest);
    expect(events.items).toStrictEqual([REMOVAL]);
    expect(clock.timerCount()).toBe(0);
    socket.feed(Buffer.from([0, 0, 127, 253]));
    expect(disconnected.items).toStrictEqual(["protocol_error"]);
    expect(socket.destroyed).toBe(true);
  });

  test("an idle connection has no assembly deadline and dripping bytes cannot extend one", async () => {
    const { clock, connection, socket, events, disconnected } = await open();
    const bytes = frameBytes(REMOVE);
    expect(clock.timerCount()).toBe(0);
    await clock.advance(20_000);
    expect(connection.isOpen()).toBe(true);
    socket.feed(bytes.subarray(0, 3));
    await clock.advance(3000);
    socket.feed(bytes.subarray(3, 20));
    await clock.advance(1999);
    expect(connection.isOpen()).toBe(true);
    expect(events.items).toStrictEqual([]);
    expect(disconnected.items).toStrictEqual([]);
    await clock.advance(1);
    expect(disconnected.items).toStrictEqual(["unavailable"]);
    expect(socket.destroyed).toBe(true);
  });

  test("a new partial frame gets its own deadline even in the read that finishes the last frame", async () => {
    const { clock, connection, socket, events, disconnected } = await open();
    const bytes = frameBytes(REMOVE);
    socket.feed(bytes.subarray(0, 10));
    await clock.advance(3000);
    socket.feed(Buffer.concat([bytes.subarray(10), bytes.subarray(0, 6)]));
    expect(events.items).toStrictEqual([REMOVAL]);
    await clock.advance(4999);
    expect(connection.isOpen()).toBe(true);
    expect(disconnected.items).toStrictEqual([]);
    await clock.advance(1);
    expect(disconnected.items).toStrictEqual(["unavailable"]);
    expect(socket.destroyed).toBe(true);
    expect(events.items).toStrictEqual([REMOVAL]);
  });

  test("one read of exactly 262144 bytes publishes every roster removal", async () => {
    const { clock, connection, socket, events, disconnected } = await open();
    const batch = removalBatch();
    expect(batch.bytes).toHaveLength(262_144);
    socket.feed(batch.bytes);
    expect(events.items).toStrictEqual(batch.events);
    expect(connection.isOpen()).toBe(true);
    expect(disconnected.items).toStrictEqual([]);
    expect(clock.timerCount()).toBe(0);
  });

  test.each([0, 1])(
    "one byte past the read ceiling publishes nothing with %i bytes already buffered",
    async (buffered) => {
      const { socket, events, disconnected } = await open();
      const batch = removalBatch();
      const oversized = Buffer.concat([batch.bytes, Buffer.alloc(1)]);
      expect(oversized).toHaveLength(262_145);
      for (let index = 0; index < buffered; index += 1) {
        socket.feed(oversized.subarray(index, index + 1));
      }
      socket.feed(oversized.subarray(buffered));
      expect(events.items).toStrictEqual([]);
      expect(disconnected.items).toStrictEqual(["protocol_error"]);
      expect(socket.destroyed).toBe(true);
    },
  );
});
