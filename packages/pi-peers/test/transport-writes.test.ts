import { describe, expect, test, vi } from "vitest";
import { sendWithRetries } from "../adapter/send.js";
import { memoryAdapterSession } from "./support/adapter-session.js";
import { testClock } from "./support/clock.js";
import {
  frameBytes,
  hexId,
  message,
  peer,
  remotePeer,
  result,
  sendFrame,
  wireDelivery,
} from "./support/frames.js";
import { memoryTransport } from "./support/memory-transport.js";

const ID = "11111111111111111111111111111111";
const DELIVERY_ID = "000000000000000000000000000001f3";
const CONTROL = {
  v: 2,
  op: "state.get",
  rid: ID,
  from: remotePeer(),
  publisher: peer(),
  scopeId: "team",
  key: "task",
} as const;
const FORBIDDEN = `{"v":2,"rid":"${ID}","op":"result","forOp":"state.get","outcome":{"tag":"error","code":"forbidden"}}`;
const ORDINARY_OVERHEAD =
  Buffer.byteLength(
    '{"v":2,"rid":"11111111111111111111111111111111","op":"send","to":{"machineId":"beta","sessionId":"them","runtimeNonce":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"},"scopeId":"team","budgetMs":1000,"message":{"id":"22222222222222222222222222222222","kind":"update","content":"","format":"text"}}',
  ) + 4;
const FORBIDDEN_FRAME: unknown = JSON.parse(FORBIDDEN);
const REGISTER_OVERHEAD =
  4 +
  Buffer.byteLength(
    `{"v":2,"rid":"${ID}","op":"register","sessionId":"","runtimeNonce":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","scopeIds":["team"],"label":"Pi"}`,
  );
const CONTROL_BYTES = 4 + Buffer.byteLength(FORBIDDEN);
const ORDINARY_BYTES = ORDINARY_OVERHEAD + 24_000;
const UNAVAILABLE = { code: "unavailable", possible: true };
const CANCELLED = { code: "cancelled", possible: true };
const OVERLOADED = { code: "overloaded", possible: false };

function ordinary(index: number, size = 24_000) {
  return sendFrame({
    rid: hexId(index + 100),
    budgetMs: 1000,
    message: message({ id: hexId(index + 200), content: "x".repeat(size) }),
  });
}

async function open() {
  const clock = testClock();
  const host = memoryAdapterSession();
  await host.register();
  const transport = memoryTransport({ incoming: host.deliver });
  const opening = transport.open(2000);
  const socket = await transport.sockets.at(0);
  socket.accept();
  socket.blockWrites = true;
  return { clock, ...transport, socket, connection: await opening };
}

describe("transport write progress and byte reservations", () => {
  test("a blocked control reply expires after five seconds even without a pending request", async () => {
    const { clock, connection, socket, disconnected } = await open();
    await clock.advance(20_000);
    expect(connection.isOpen()).toBe(true);
    socket.send(CONTROL);
    expect(socket.writes.items.map(({ frame }) => frame)).toStrictEqual([FORBIDDEN_FRAME]);
    expect(connection.pendingCount()).toBe(0);
    await clock.advance(4999);
    expect(connection.isOpen()).toBe(true);
    expect(disconnected.items).toStrictEqual([]);
    await clock.advance(1);
    expect(socket.destroyed).toBe(true);
    expect(disconnected.items).toStrictEqual(["unavailable"]);
  });

  test("a later control reply cannot extend an ordinary write deadline or make the send definitely refused", async () => {
    const { clock, connection, socket, disconnected } = await open();
    const sending = sendWithRetries({
      sender: peer(),
      recipient: remotePeer(),
      scopeId: "team",
      message: message({ id: ID }),
      deadline: 6001,
      request: async (rid, deadline) =>
        connection.request(sendFrame({ rid, message: message({ id: ID }) }), deadline),
    });
    await socket.writes.at(0);
    await clock.advance(4000);
    socket.send(CONTROL);
    expect(socket.writes.items.map(({ frame }) => frame.op)).toStrictEqual(["send", "result"]);
    await clock.advance(999);
    expect(connection.isOpen()).toBe(true);
    expect(connection.pendingCount()).toBe(1);
    await clock.advance(1);
    await expect(sending).resolves.toStrictEqual({
      tag: "unknown",
      messageId: ID,
      code: "unavailable",
    });
    expect(disconnected.items).toStrictEqual(["unavailable"]);
    expect(connection.pendingCount()).toBe(0);
  });

  test("completing the oldest write promotes the next write at its original deadline", async () => {
    const { clock, connection, socket, disconnected } = await open();
    const first = connection.request(sendFrame({ rid: hexId(1) }), 16_000);
    await clock.advance(1000);
    const second = connection.request(sendFrame({ rid: hexId(2) }), 16_000);
    await clock.advance(1000);
    const third = connection.request(sendFrame({ rid: hexId(3) }), 16_000);
    await clock.advance(1000);
    socket.complete(0);
    const replies = Promise.all(
      [first, second, third].map(async (pending) =>
        expect(pending).rejects.toMatchObject(UNAVAILABLE),
      ),
    );
    await clock.advance(2999);
    expect(connection.isOpen()).toBe(true);
    expect(connection.pendingCount()).toBe(3);
    expect(disconnected.items).toStrictEqual([]);
    await clock.advance(1);
    expect(disconnected.items).toStrictEqual(["unavailable"]);
    expect(connection.pendingCount()).toBe(0);
    await replies;
  });

  test("finishing all callbacks clears write timers and closing ignores a later callback", async () => {
    const { clock, connection, socket, disconnected } = await open();
    socket.send(CONTROL);
    socket.send(CONTROL);
    await clock.advance(4000);
    socket.complete(0);
    socket.complete(1);
    expect(clock.timerCount()).toBe(0);
    await clock.advance(20_000);
    expect(connection.isOpen()).toBe(true);
    socket.send(CONTROL);
    expect(socket.writes.items.map(({ frame }) => frame)).toStrictEqual(
      Array.from({ length: 3 }, () => FORBIDDEN_FRAME),
    );
    connection.close();
    socket.complete(2, new Error("late write failure"));
    await clock.advance(20_000);
    expect(disconnected.items).toStrictEqual(["cancelled"]);
    expect(clock.timerCount()).toBe(0);
  });

  test("a failing write callback disconnects once and clears every pending request", async () => {
    const { clock, connection, socket, disconnected } = await open();
    const first = connection.request(sendFrame({ rid: hexId(1) }), 16_000);
    const second = connection.request(sendFrame({ rid: hexId(2) }), 16_000);
    socket.complete(0, new Error("write failed"));
    expect(socket.destroyed).toBe(true);
    expect(connection.pendingCount()).toBe(0);
    await expect(first).rejects.toMatchObject(UNAVAILABLE);
    await expect(second).rejects.toMatchObject(UNAVAILABLE);
    socket.complete(1, new Error("late failure"));
    expect(disconnected.items).toStrictEqual(["unavailable"]);
    expect(clock.timerCount()).toBe(0);
  });

  test("completing a blocked control reply releases its reservation for the next one", async () => {
    const { connection, socket, disconnected } = await open();
    const fit = Math.floor(32_768 / CONTROL_BYTES);
    for (let index = 0; index < fit; index += 1) {
      socket.send(CONTROL);
    }
    socket.complete(0);
    socket.send(CONTROL);
    expect(connection.isOpen()).toBe(true);
    expect(socket.writes.items).toHaveLength(fit + 1);
    expect(disconnected.items).toStrictEqual([]);
  });

  test.each([5000, 5001])(
    "observes the next write's expired monotonic deadline after %i ms",
    async (elapsed) => {
      const { clock, connection, socket, disconnected } = await open();
      socket.send(CONTROL);
      socket.send(CONTROL);
      clock.jumpMonotonic(elapsed);
      socket.complete(0);
      expect(disconnected.items).toStrictEqual(["unavailable"]);
      expect(connection.isOpen()).toBe(false);
      expect(clock.timerCount()).toBe(0);
    },
  );

  test("a synchronous socket write error disconnects and leaves delivery uncertain", async () => {
    const { clock, connection, socket, disconnected } = await open();
    vi.spyOn(socket, "write").mockImplementationOnce(() => {
      throw new Error("closed during write");
    });
    const pending = connection.request(sendFrame(), 16_000);
    void pending.catch(() => undefined);
    expect(disconnected.items).toStrictEqual(["unavailable"]);
    await expect(pending).rejects.toMatchObject({ ...UNAVAILABLE, peerClosed: false });
    expect(socket.destroyed).toBe(true);
    expect(connection.pendingCount()).toBe(0);
    expect(clock.timerCount()).toBe(0);
  });

  test("control replies cannot borrow unused ordinary capacity", async () => {
    const { connection, socket, disconnected } = await open();
    const fit = Math.floor(32_768 / CONTROL_BYTES);
    for (let index = 0; index < fit; index += 1) {
      socket.send(CONTROL);
    }
    expect(connection.isOpen()).toBe(true);
    expect(connection.pendingCount()).toBe(0);
    expect(socket.writes.items.map(({ bytes }) => bytes.length)).toStrictEqual(
      Array.from({ length: fit }, () => CONTROL_BYTES),
    );
    expect(socket.writableLength).toBe(fit * CONTROL_BYTES);
    socket.send(CONTROL);
    expect(socket.writes.items).toHaveLength(fit);
    expect(socket.destroyed).toBe(true);
    expect(disconnected.items).toStrictEqual(["overloaded"]);
  });

  test.each([
    {
      state: "aborted",
      deadline: 16_000,
      failure: CANCELLED,
      settleLast: async (_clock: ReturnType<typeof testClock>, caller: AbortController) => {
        caller.abort();
      },
    },
    {
      state: "timed out",
      deadline: 1010,
      failure: UNAVAILABLE,
      settleLast: async (clock: ReturnType<typeof testClock>) => clock.advance(10),
    },
  ])(
    "ordinary writes retain their byte share with the eighth request $state, without starving control",
    async ({ deadline, failure, settleLast }) => {
      const { clock, connection, socket, disconnected } = await open();
      const abort = new AbortController();
      const last = new AbortController();
      const first = Array.from({ length: 7 }, async (_, index) =>
        connection.request(ordinary(index), 16_000, abort.signal),
      );
      const eighth = connection.request(ordinary(7), deadline, last.signal);
      expect(connection.pendingCount()).toBe(8);
      abort.abort();
      await Promise.all(
        first.map(async (pending) => expect(pending).rejects.toMatchObject(CANCELLED)),
      );
      await Promise.all([settleLast(clock, last), expect(eighth).rejects.toMatchObject(failure)]);
      expect(connection.pendingCount()).toBe(0);
      expect(socket.writableLength).toBe(8 * ORDINARY_BYTES);
      const ninth = new AbortController();
      const accepted = connection.request(ordinary(8), 16_000, ninth.signal);
      expect(connection.pendingCount()).toBe(1);
      ninth.abort();
      await expect(accepted).rejects.toMatchObject(CANCELLED);
      await expect(connection.request(ordinary(9), 16_000)).rejects.toMatchObject(OVERLOADED);
      expect(socket.writes.items.map(({ bytes }) => bytes.length)).toStrictEqual(
        Array.from({ length: 9 }, () => ORDINARY_BYTES),
      );
      const exact = 229_376 - 9 * ORDINARY_BYTES - ORDINARY_OVERHEAD;
      await expect(connection.request(ordinary(9, exact + 1), 16_000)).rejects.toMatchObject(
        OVERLOADED,
      );
      const fills = connection.request(ordinary(9, exact), 16_000);
      expect(socket.writableLength).toBe(229_376);
      socket.send(CONTROL);
      socket.send(CONTROL);
      expect(socket.writes.items.slice(10).map(({ frame }) => frame)).toStrictEqual([
        FORBIDDEN_FRAME,
        FORBIDDEN_FRAME,
      ]);
      expect(socket.writableLength).toBe(229_376 + 2 * CONTROL_BYTES);
      const controls = Math.floor((32_768 - REGISTER_OVERHEAD) / CONTROL_BYTES);
      for (let index = 2; index < controls; index += 1) {
        socket.send(CONTROL);
      }
      const register = {
        v: 2,
        op: "register",
        rid: ID,
        runtimeNonce: "a".repeat(32),
        scopeIds: ["team"],
        label: "Pi",
      } as const;
      const room = 32_768 - controls * CONTROL_BYTES - REGISTER_OVERHEAD;
      await expect(
        connection.request({ ...register, sessionId: "s".repeat(room + 1) }, 16_000),
      ).rejects.toMatchObject(OVERLOADED);
      expect(socket.writes.items).toHaveLength(10 + controls);
      const finalControl = connection.request({ ...register, sessionId: "s".repeat(room) }, 16_000);
      expect(socket.writableLength).toBe(262_144);
      expect(connection.isOpen()).toBe(true);
      connection.close();
      await expect(fills).rejects.toMatchObject(CANCELLED);
      await expect(finalControl).rejects.toMatchObject(CANCELLED);
      socket.complete(0);
      expect(disconnected.items).toStrictEqual(["cancelled"]);
      expect(connection.pendingCount()).toBe(0);
    },
  );

  test.each([2, 21])(
    "acknowledgement fragments at byte %i free slots but only callbacks free bytes and move write deadlines",
    async (split) => {
      const { clock, connection, socket, disconnected } = await open();
      const abort = new AbortController();
      const slots = [
        connection.request(ordinary(0), 16_000, abort.signal),
        ...Array.from({ length: 7 }, async (_, index) =>
          connection.request(ordinary(index + 1), 16_000),
        ),
      ];
      const lost = Promise.all(
        slots.slice(2).map(async (pending) => expect(pending).rejects.toMatchObject(UNAVAILABLE)),
      );
      expect(connection.pendingCount()).toBe(8);
      await expect(connection.request(ordinary(8), 16_000)).rejects.toMatchObject(OVERLOADED);
      expect(socket.writes.items).toHaveLength(8);
      abort.abort();
      await expect(slots[0]).rejects.toMatchObject(CANCELLED);
      await clock.advance(1000);
      const replacement = connection.request(ordinary(8), 16_000);
      expect(connection.pendingCount()).toBe(8);
      const ack = frameBytes(
        result("send", hexId(101), {
          tag: "admitted",
          messageId: hexId(201),
          correlation: "none",
          durable: false,
        }),
      );
      const deliver = frameBytes(wireDelivery(499));
      socket.feed(ack.subarray(0, split));
      expect(connection.pendingCount()).toBe(8);
      expect(socket.writes.items).toHaveLength(9);
      socket.feed(Buffer.concat([ack.subarray(split), deliver]));
      expect(connection.pendingCount()).toBe(7);
      await expect(slots[1]).resolves.toStrictEqual({
        v: 2,
        op: "result",
        forOp: "send",
        rid: "00000000000000000000000000000065",
        outcome: {
          tag: "admitted",
          messageId: "000000000000000000000000000000c9",
          correlation: "none",
          durable: false,
        },
      });
      expect(socket.writes.items[9]?.frame).toStrictEqual({
        v: 2,
        op: "result",
        forOp: "deliver",
        rid: DELIVERY_ID,
        outcome: { tag: "admitted", messageId: DELIVERY_ID, correlation: "none", durable: false },
      });
      await expect(connection.request(ordinary(9), 16_000)).rejects.toMatchObject(OVERLOADED);
      expect(socket.writes.items).toHaveLength(10);
      socket.complete(8);
      await clock.advance(1000);
      const newest = connection.request(ordinary(9), 16_000);
      const newReplies = Promise.all(
        [replacement, newest].map(async (pending) =>
          expect(pending).rejects.toMatchObject(UNAVAILABLE),
        ),
      );
      expect(socket.writes.items).toHaveLength(11);
      expect(socket.writes.items[10]?.bytes.length).toBe(ORDINARY_BYTES);
      expect(connection.pendingCount()).toBe(8);
      await clock.advance(250);
      for (const index of [0, 1, 2, 3, 4, 5, 6, 7, 9]) {
        socket.complete(index);
      }
      expect(socket.writableLength).toBe(ORDINARY_BYTES);
      await clock.advance(4749);
      expect(connection.isOpen()).toBe(true);
      expect(disconnected.items).toStrictEqual([]);
      expect(connection.pendingCount()).toBe(8);
      await clock.advance(1);
      expect(socket.destroyed).toBe(true);
      expect(disconnected.items).toStrictEqual(["unavailable"]);
      expect(connection.pendingCount()).toBe(0);
      await Promise.all([lost, newReplies]);
      socket.complete(10);
      expect(disconnected.items).toStrictEqual(["unavailable"]);
    },
  );
});
