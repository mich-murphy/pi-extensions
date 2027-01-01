import { getEventListeners } from "node:events";
import net from "node:net";
import { join } from "node:path";
import { Effect, Fiber, Schema } from "effect";
import { Value } from "typebox/value";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createHerdrClient, createSocketTransport, resolveHerdrEnvironment } from "../client.ts";
import type { HerdrTransport } from "../client.ts";
import {
  HerdrAbortedError,
  HerdrConnectionError,
  HerdrProtocolError,
  HerdrRpcError,
  HerdrTimeoutError,
} from "../protocol.ts";
import {
  AGENT_PROMPT_PARAMS,
  AGENT_READ_PARAMS,
  AGENT_SEND_KEYS_PARAMS,
  AGENT_START_PARAMS,
  AGENT_WAIT_PARAMS,
  PANE_READ_PARAMS,
  PANE_SEND_KEYS_PARAMS,
  PANE_SPLIT_PARAMS,
  PANE_WAIT_OUTPUT_PARAMS,
} from "../schemas.ts";
import { openPeer, reply } from "./support/peer.ts";
import { read, snapshot } from "./support/rows.ts";

const noDeadline = { timeoutMs: null };

function memoryWire() {
  const socket = new net.Socket();
  const connect = vi.spyOn(net.Socket.prototype, "connect").mockImplementation(() => socket);
  const write = vi.spyOn(socket, "write").mockReturnValue(true);
  const data = (chunk: Buffer | string) => socket.emit("data", chunk);
  const transport = createSocketTransport("in-memory");
  const begin = async (
    params: Parameters<typeof transport.request>[1] = {},
    options: Parameters<typeof transport.request>[2] = noDeadline,
  ) => {
    const pending = Effect.runPromise(transport.request("agent.list", params, options));
    socket.emit("connect");
    return pending;
  };
  return { socket, connect, write, data, transport, begin };
}

describe("Herdr wire protocol", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test.each([
    ["LF", ""],
    ["CRLF", "\r"],
  ] as const)(
    "Reassembles a UTF-8 frame ending in %s and ignores later frames",
    async (_delimiter, beforeLf) => {
      const wire = memoryWire();
      const pending = wire.begin({ text: "界\n" });
      expect(wire.write.mock.calls).toStrictEqual([
        ['{"id":"pi-herdr:1","method":"agent.list","params":{"text":"界\\n"}}\n'],
      ]);
      const frame = Buffer.from('{"id":"pi-herdr:1","result":{"version":"v-界"}}');
      const offset = frame.indexOf(Buffer.from("界"));
      wire.data(frame.subarray(0, 5));
      wire.data(frame.subarray(5, offset + 1));
      wire.data(frame.subarray(offset + 1, offset + 2));
      wire.data(frame.subarray(offset + 2));
      wire.data(beforeLf);
      wire.data("\nnot-json\n");
      await expect(pending).resolves.toStrictEqual({ version: "v-界" });
      expect(wire.socket.destroyed).toBe(true);
    },
  );

  test.each([0xff, 0xfe, 0xc3, 0xe2])(
    "Rejects malformed UTF-8 byte %i in a JSON string",
    async (byte) => {
      const wire = memoryWire();
      const pending = wire.begin();
      wire.data(
        Buffer.concat([
          Buffer.from('{"id":"pi-herdr:1","result":"'),
          Buffer.from([byte]),
          Buffer.from('"}\n'),
        ]),
      );
      await expect(pending).rejects.toStrictEqual(
        new HerdrProtocolError({ method: "agent.list", reason: "invalid UTF-8 in response" }),
      );
      expect(wire.socket.destroyed).toBe(true);
    },
  );

  const cap = 8_388_608;
  const beforeVersion = '{"id":"pi-herdr:1","result":{"version":"';
  const afterVersion = '"}}';

  test.each([
    ["Allows a valid first line exactly at the byte cap", cap - 43, "\n", 8_388_608],
    ["Allows a valid first line one byte below the cap", cap - 44, "\n", 8_388_607],
    [
      "Ignores coalesced bytes after a valid near-limit first line",
      cap - 96,
      `\n${"x".repeat(512)}`,
      8_388_555,
    ],
  ] as const)("%s", async (_title, versionLength, suffix, frameLength) => {
    const wire = memoryWire();
    const pending = wire.begin();
    const version = "v".repeat(versionLength);
    const frame = Buffer.from(`${beforeVersion}${version}${afterVersion}${suffix}`);
    expect(frame.indexOf(0x0a)).toBe(frameLength);
    wire.data(frame.subarray(0, 4_000_000));
    wire.data(frame.subarray(4_000_000));
    await expect(pending).resolves.toStrictEqual({ version });
  });

  test.each([
    ["Rejects a first line one byte over the cap before EOF even with LF", "\n"],
    ["Rejects a first line one byte over the cap before EOF without LF", ""],
  ] as const)("%s", async (_title, terminator) => {
    const wire = memoryWire();
    const pending = wire.begin();
    const frame = Buffer.alloc(cap + 1, 0x76);
    wire.data(frame.subarray(0, cap));
    expect(wire.socket.destroyed).toBe(false);
    wire.data(Buffer.concat([frame.subarray(cap), Buffer.from(terminator)]));
    await expect(pending).rejects.toStrictEqual(
      new HerdrProtocolError({ method: "agent.list", reason: "response exceeded 8388608 bytes" }),
    );
    expect(wire.socket.destroyed).toBe(true);
  });

  test.each([
    [
      "Rejects a reply for another request",
      '{"id":"wrong-id","result":{}}\n',
      "mismatched response id (expected pi-herdr:1, got wrong-id)",
    ],
    [
      "Rejects an otherwise valid reply with a differently cased ID",
      '{"id":"PI-HERDR:1","result":{"type":"agent_list","agents":[]}}\n',
      "mismatched response id (expected pi-herdr:1, got PI-HERDR:1)",
    ],
    ["Rejects malformed JSON", "not-json\n", "invalid JSON response envelope"],
    [
      "Rejects an envelope with both result and error",
      '{"id":"pi-herdr:1","result":{},"error":{"code":"oops","message":"failed"}}\n',
      "invalid JSON response envelope",
    ],
    [
      "Rejects an envelope with neither result nor error",
      '{"id":"pi-herdr:1"}\n',
      "invalid JSON response envelope",
    ],
    ["Rejects an envelope without a reply ID", '{"result":42}\n', "invalid JSON response envelope"],
    [
      "Rejects a non-string error code",
      '{"id":"pi-herdr:1","error":{"code":4,"message":"failed"}}\n',
      "invalid JSON response envelope",
    ],
  ] as const)("%s", async (_title, response, reason) => {
    vi.useFakeTimers();
    const wire = memoryWire();
    const { signal } = new AbortController();
    const pending = wire.begin({}, { timeoutMs: 5000, signal });
    wire.data(response);
    await expect(pending).rejects.toStrictEqual(
      new HerdrProtocolError({ method: "agent.list", reason }),
    );
    expect(wire.socket.destroyed).toBe(true);
    expect(getEventListeners(signal, "abort")).toStrictEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("Rejects a matching RPC error with method, code and detail", async () => {
    const wire = memoryWire();
    const pending = Effect.runPromise(
      wire.transport.request("agent.prompt", { target: "reviewer", text: "private" }),
    );
    wire.data(
      '{"id":"pi-herdr:1","error":{"code":"agent_blocked","message":"Waiting on approval"}}\n',
    );
    await expect(pending).rejects.toStrictEqual(
      new HerdrRpcError({
        method: "agent.prompt",
        code: "agent_blocked",
        detail: "Waiting on approval",
      }),
    );
    expect(wire.socket.destroyed).toBe(true);
    await expect(pending).rejects.toHaveProperty("_tag", "HerdrRpcError");
  });

  test("A bare close settles an unbounded request", async () => {
    const wire = memoryWire();
    const pending = wire.begin();
    wire.socket.emit("close", false);
    await expect(pending).rejects.toStrictEqual(
      new HerdrConnectionError({ endpoint: "in-memory", reason: "connection closed unexpectedly" }),
    );
    await expect(pending).rejects.toHaveProperty("_tag", "HerdrConnectionError");
    expect(wire.socket.destroyed).toBe(true);
  });

  test("Cyclic parameters reject before connecting while plain JSON can be sent", async () => {
    const wire = memoryWire();
    const params: Record<string, never> = {};
    Reflect.set(params, "self", params);
    await expect(
      Effect.runPromise(wire.transport.request("agent.list", params)),
    ).rejects.toStrictEqual(
      new HerdrProtocolError({
        method: "agent.list",
        reason: "request params are not JSON-serializable",
      }),
    );
    expect(wire.connect).not.toHaveBeenCalled();
    expect(wire.write).not.toHaveBeenCalled();
    const pending = Effect.runPromise(
      createSocketTransport("in-memory").request("agent.list", { target: "helper" }),
    );
    wire.socket.emit("connect");
    expect(wire.write.mock.calls).toStrictEqual([
      ['{"id":"pi-herdr:1","method":"agent.list","params":{"target":"helper"}}\n'],
    ]);
    wire.data('{"id":"pi-herdr:1","result":{"agents":[]}}\n');
    await expect(pending).resolves.toStrictEqual({ agents: [] });
  });

  test.each([
    ["The default deadline expires at thirty seconds", {}, 30_000],
    ["An explicit shorter deadline expires at its own limit", { timeoutMs: 17 }, 17],
    ["An explicit longer deadline outlasts the default", { timeoutMs: 30_001 }, 30_001],
    ["A non-finite deadline falls back to the default", { timeoutMs: Infinity }, 30_000],
  ] as const)("%s", async (_title, options, deadline) => {
    vi.useFakeTimers();
    const wire = memoryWire();
    const { signal } = new AbortController();
    const pending = wire.begin({}, { ...options, signal });
    const settled = vi.fn<() => void>();
    void pending.then(settled, settled);
    await vi.advanceTimersByTimeAsync(deadline - 1);
    expect(settled).not.toHaveBeenCalled();
    expect(wire.socket.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledTimes(1);
    await expect(pending).rejects.toStrictEqual(
      new HerdrTimeoutError({ method: "agent.list", timeoutMs: deadline }),
    );
    expect(settled).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        _tag: "HerdrTimeoutError",
        message: `Herdr request agent.list timed out after ${deadline}ms`,
      }),
    );
    expect(wire.socket.destroyed).toBe(true);
    expect(getEventListeners(signal, "abort")).toStrictEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("An explicit zero output wait expires at the ten-second local deadline", async () => {
    vi.useFakeTimers();
    const wire = memoryWire();
    const client = createHerdrClient(wire.transport);
    const pending = Effect.runPromise(
      client.pane.waitOutput({
        pane_id: "w2:p3",
        source: "visible",
        match: { type: "substring", value: "done" },
        timeout_ms: 0,
      }),
    );
    wire.socket.emit("connect");
    expect(wire.write.mock.calls).toStrictEqual([
      [
        '{"id":"pi-herdr:1","method":"pane.wait_for_output","params":{"pane_id":"w2:p3","source":"visible","match":{"type":"substring","value":"done"},"timeout_ms":0}}\n',
      ],
    ]);
    const settled = vi.fn<() => void>();
    void pending.then(settled, settled);
    await vi.advanceTimersByTimeAsync(9999);
    expect(settled).not.toHaveBeenCalled();
    expect(wire.socket.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledTimes(1);
    await expect(pending).rejects.toHaveProperty(
      "message",
      "Herdr request pane.wait_for_output timed out after 10000ms",
    );
    expect(wire.socket.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each([
    ["omitted", {}],
    ["null", { timeout_ms: null }],
  ] as const)("An output wait with %s timeout schedules no timer", async (_title, options) => {
    vi.useFakeTimers();
    const wire = memoryWire();
    const client = createHerdrClient(wire.transport);
    const pending = Effect.runPromise(
      client.pane.waitOutput({
        pane_id: "w2:p3",
        source: "visible",
        match: { type: "substring", value: "done" },
        ...options,
      }),
    );
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(wire.socket.destroyed).toBe(false);
    wire.socket.emit("close", false);
    await expect(pending).rejects.toBeInstanceOf(HerdrConnectionError);
  });

  test("A null deadline schedules no timer and a late reply cleans up", async () => {
    vi.useFakeTimers();
    const wire = memoryWire();
    const { signal } = new AbortController();
    const pending = wire.begin({}, { timeoutMs: null, signal });
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(signal, "abort")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(wire.socket.destroyed).toBe(false);
    wire.data('{"id":"pi-herdr:1","result":{"agents":[]}}\n');
    await expect(pending).resolves.toStrictEqual({ agents: [] });
    expect(wire.socket.destroyed).toBe(true);
    expect(getEventListeners(signal, "abort")).toStrictEqual([]);
  });

  test("A timely valid reply clears the timer, listener and socket even if followed by close", async () => {
    vi.useFakeTimers();
    const wire = memoryWire();
    const destroy = vi.spyOn(wire.socket, "destroy");
    const { signal } = new AbortController();
    const pending = wire.begin({}, { timeoutMs: 5000, signal });
    expect(vi.getTimerCount()).toBe(1);
    expect(getEventListeners(signal, "abort")).toHaveLength(1);
    wire.data('{"id":"pi-herdr:1","result":{"agents":[]}}\n');
    await expect(pending).resolves.toStrictEqual({ agents: [] });
    expect(wire.socket.destroyed).toBe(true);
    wire.socket.emit("close", false);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(getEventListeners(signal, "abort")).toStrictEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each([
    [2_147_473_646, 2_147_483_646],
    [2_147_473_647, 2_147_483_647],
    [2_147_473_648, 2_147_483_647],
  ])("Buffers and safely caps a pane wait of %i ms", async (timeout_ms, deadline) => {
    vi.useFakeTimers();
    const timer = vi.spyOn(globalThis, "setTimeout");
    const wire = memoryWire();
    const client = createHerdrClient(wire.transport);
    const pending = Effect.runPromise(
      client.pane.waitOutput({
        pane_id: "w2:p3",
        source: "visible",
        match: { type: "substring", value: "ok" },
        timeout_ms,
      }),
    );
    wire.socket.emit("connect");
    expect(timer).toHaveBeenCalledExactlyOnceWith(expect.any(Function), deadline);
    const settled = vi.fn<() => void>();
    void pending.then(settled, settled);
    await vi.advanceTimersByTimeAsync(40);
    expect(settled).not.toHaveBeenCalled();
    wire.data(
      `${JSON.stringify({ id: "pi-herdr:1", result: { type: "output_matched", pane_id: "w9:p7", revision: 94, read } })}\n`,
    );
    await expect(pending).resolves.toStrictEqual({
      type: "output_matched",
      pane_id: "w9:p7",
      revision: 94,
      read,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each([
    [0, "Herdr protocol 0 is older than required protocol 22"],
    [21, "Herdr protocol 21 is older than required protocol 22"],
    [22.5, "unexpected result"],
  ])("Snapshot rejects unsupported protocol %s", async (protocol, detail) => {
    const wire = memoryWire();
    const pending = Effect.runPromise(createHerdrClient(wire.transport).snapshot());
    wire.data(
      `${JSON.stringify({ id: "pi-herdr:1", result: { type: "session_snapshot", snapshot: { ...snapshot, protocol } } })}\n`,
    );
    await expect(pending).rejects.toBeInstanceOf(HerdrProtocolError);
    await expect(pending).rejects.toMatchObject({
      _tag: "HerdrProtocolError",
      method: "session.snapshot",
    });
    await expect(pending).rejects.toThrow(detail);
  });

  const future = {
    ...snapshot,
    protocol: 99,
    future_session: "metadata",
    workspaces: snapshot.workspaces.map((row) => ({ ...row, future_workspace: true })),
    tabs: snapshot.tabs.map((row) => ({ ...row, future_tab: -4 })),
    panes: snapshot.panes.map((row) => ({ ...row, future_pane: "" })),
    layouts: snapshot.layouts.map((row) => ({ ...row, future_layout: 5 })),
    agents: snapshot.agents.map((row) => ({ ...row, future_agent: false })),
  };

  test.each([
    ["Accepts the minimum supported snapshot protocol", snapshot, snapshot],
    [
      "Accepts a future snapshot protocol with extra fields at every row level",
      future,
      { ...snapshot, protocol: 99 },
    ],
  ] as const)("%s", async (_title, response, expected) => {
    const wire = memoryWire();
    const pending = Effect.runPromise(createHerdrClient(wire.transport).snapshot());
    wire.socket.emit("connect");
    expect(wire.write.mock.calls).toStrictEqual([
      ['{"id":"pi-herdr:1","method":"session.snapshot","params":{}}\n'],
    ]);
    wire.data(
      `${JSON.stringify({ id: "pi-herdr:1", result: { type: "session_snapshot", snapshot: response } })}\n`,
    );
    await expect(pending).resolves.toStrictEqual(expected);
  });

  test("Future snapshot fields do not excuse a malformed required row field", async () => {
    const wire = memoryWire();
    const pending = Effect.runPromise(createHerdrClient(wire.transport).snapshot());
    wire.data(
      `${JSON.stringify({ id: "pi-herdr:1", result: { type: "session_snapshot", snapshot: { ...future, panes: [{ ...future.panes[0], terminal_id: undefined }] } } })}\n`,
    );
    await expect(pending).rejects.toBeInstanceOf(HerdrProtocolError);
    await expect(pending).rejects.toThrow("terminal_id");
  });
});

const readKey = Schema.decodeUnknownSync(
  Schema.Struct({ key: Schema.Literals(["a", "b", "c", "d", "e", "f"]) }),
);

function concurrentPayload(key: string, message: string | null | undefined) {
  return message === null
    ? { result: { version: `v-${key}` } }
    : { error: { code: "boom", message } };
}

const success = (version: string) => ({ status: "fulfilled", value: { version } });
const failed = (detail: string) => ({
  status: "rejected",
  reason: new HerdrRpcError({ method: "agent.list", code: "boom", detail }),
});

describe("Herdr transport lifetime", () => {
  test("Transport pre-abort leaves no listener and does not connect", async () => {
    await using peer = await openPeer();
    const signal = AbortSignal.abort();
    await expect(
      Effect.runPromise(
        createSocketTransport(peer.endpoint).request("agent.list", {}, { signal, timeoutMs: 5000 }),
      ),
    ).rejects.toStrictEqual(new HerdrAbortedError({ method: "agent.list" }));
    expect(getEventListeners(signal, "abort")).toStrictEqual([]);
    expect(peer.accepted).toStrictEqual([]);
  });

  test(
    "Transport abort after accept closes the socket and removes its listener",
    { timeout: 500 },
    async () => {
      await using peer = await openPeer();
      const controller = new AbortController();
      const pending = Effect.runPromise(
        createSocketTransport(peer.endpoint).request(
          "agent.list",
          {},
          { signal: controller.signal, timeoutMs: 5000 },
        ),
      );
      const exchange = await peer.next();
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
      controller.abort();
      await expect(pending).rejects.toStrictEqual(new HerdrAbortedError({ method: "agent.list" }));
      await exchange.closed;
      expect(getEventListeners(controller.signal, "abort")).toStrictEqual([]);
      expect(peer.accepted).toHaveLength(1);
    },
  );

  test(
    "Interrupting the running Effect closes the socket and removes its listener",
    { timeout: 500 },
    async () => {
      await using peer = await openPeer();
      const { signal } = new AbortController();
      const fiber = Effect.runFork(
        createSocketTransport(peer.endpoint).request("agent.list", {}, { signal, timeoutMs: 5000 }),
      );
      const exchange = await peer.next();
      expect(getEventListeners(signal, "abort")).toHaveLength(1);
      await Effect.runPromise(Fiber.interrupt(fiber));
      await expect(Effect.runPromise(Fiber.await(fiber))).resolves.toMatchObject({
        _tag: "Failure",
      });
      await exchange.closed;
      expect(getEventListeners(signal, "abort")).toStrictEqual([]);
      expect(peer.accepted).toHaveLength(1);
    },
  );

  test.each(["missing\0suffix.sock"])(
    "Connection to private endpoint %j fails as a typed connection error",
    async (name) => {
      await using peer = await openPeer();
      const endpoint = join(peer.dir, name);
      const pending = Effect.runPromise(
        createSocketTransport(endpoint).request("agent.list", {}, { timeoutMs: 500 }),
      );
      await expect(pending).rejects.toBeInstanceOf(HerdrConnectionError);
      await expect(pending).rejects.toHaveProperty("endpoint", endpoint);
      await expect(pending).rejects.toThrow(`Herdr socket error (${endpoint}): `);
      expect(peer.accepted).toStrictEqual([]);
    },
  );

  test("Rejects malformed UTF-8 at socket EOF without a newline", async () => {
    await using peer = await openPeer();
    const transport = createSocketTransport(peer.endpoint);
    const pending = Effect.runPromise(transport.request("agent.list", {}, noDeadline));
    const exchange = await peer.next();
    exchange.socket.end(
      Buffer.concat([
        Buffer.from('{"id":"pi-herdr:1","result":"'),
        Buffer.from([0xff]),
        Buffer.from('"}'),
      ]),
    );
    await expect(pending).rejects.toStrictEqual(
      new HerdrProtocolError({ method: "agent.list", reason: "invalid UTF-8 in response" }),
    );
    await exchange.closed;
  });

  test.each([1, 3])(
    "A fresh request succeeds after %i empty peer drop(s) without replay",
    async (drops) => {
      await using peer = await openPeer();
      const transport = createSocketTransport(peer.endpoint);
      for (let index = 0; index < drops; index += 1) {
        const pending = Effect.runPromise(transport.request("agent.list", {}, noDeadline));
        const exchange = await peer.next();
        exchange.socket.end();
        await expect(pending).rejects.toStrictEqual(
          new HerdrProtocolError({
            method: "agent.list",
            reason: "connection closed before a response line arrived",
          }),
        );
        await exchange.closed;
      }
      const pending = Effect.runPromise(transport.request("agent.list", {}, noDeadline));
      const recovered = await peer.next();
      reply(recovered, { type: "agent_list", agents: [] });
      await expect(pending).resolves.toStrictEqual({ type: "agent_list", agents: [] });
      await recovered.closed;
      expect(peer.accepted).toHaveLength(drops + 1);
      expect(peer.exchanges.map(({ request }) => request)).toStrictEqual(
        Array.from({ length: drops + 1 }, (_, index) => ({
          id: `pi-herdr:${index + 1}`,
          method: "agent.list",
          params: {},
        })),
      );
    },
  );

  test("Each execution of one constructed request sends one fresh wire ID", async () => {
    await using peer = await openPeer();
    const request = createSocketTransport(peer.endpoint).request(
      "agent.list",
      { token: "é界" },
      noDeadline,
    );
    for (const id of ["pi-herdr:1", "pi-herdr:2", "pi-herdr:3"]) {
      const pending = Effect.runPromise(request);
      const exchange = await peer.next();
      reply(exchange, { token: id });
      await expect(pending).resolves.toStrictEqual({ token: id });
      await exchange.closed;
    }
    expect(peer.exchanges.map(({ line }) => line)).toStrictEqual([
      '{"id":"pi-herdr:1","method":"agent.list","params":{"token":"é界"}}\n',
      '{"id":"pi-herdr:2","method":"agent.list","params":{"token":"é界"}}\n',
      '{"id":"pi-herdr:3","method":"agent.list","params":{"token":"é界"}}\n',
    ]);
    expect(peer.accepted).toHaveLength(3);
  });

  const expectedBatch = [
    { id: "pi-herdr:1", method: "agent.list", params: { key: "a" } },
    { id: "pi-herdr:2", method: "agent.list", params: { key: "b" } },
    { id: "pi-herdr:3", method: "agent.list", params: { key: "c" } },
    { id: "pi-herdr:4", method: "agent.list", params: { key: "d" } },
    { id: "pi-herdr:5", method: "agent.list", params: { key: "e" } },
    { id: "pi-herdr:6", method: "agent.list", params: { key: "f" } },
  ];
  test.each([
    [
      "Concurrent mixed replies stay with their requests in reverse accept order",
      ["a", "b", "c", "d", "e", "f"],
      [null, "err-b", null, "err-d", "err-e", null],
      [
        success("v-a"),
        failed("err-b"),
        success("v-c"),
        failed("err-d"),
        failed("err-e"),
        success("v-f"),
      ],
    ],
    [
      "Concurrent successes stay with their requests in reverse accept order",
      ["a", "b"],
      [null, null],
      [success("v-a"), success("v-b")],
    ],
    [
      "Concurrent failures stay with their requests in reverse accept order",
      ["a", "b", "c"],
      ["err-a", "err-b", "err-c"],
      [failed("err-a"), failed("err-b"), failed("err-c")],
    ],
  ] as const)("%s", async (_title, ids, errors, expected) => {
    await using peer = await openPeer();
    const transport = createSocketTransport(peer.endpoint);
    const results = Promise.allSettled(
      ids.map(async (key) =>
        Effect.runPromise(transport.request("agent.list", { key }, noDeadline)),
      ),
    );
    const overlapping = await Promise.all(ids.map(async () => peer.next()));
    expect(overlapping.map(({ socket }) => socket.destroyed)).toStrictEqual(ids.map(() => false));
    const responses = new Map<string, ReturnType<typeof concurrentPayload>>(
      ids.map((key, index) => [key, concurrentPayload(key, errors[index])]),
    );
    for (const exchange of overlapping.toReversed()) {
      const { key } = readKey(exchange.request.params);
      exchange.socket.write(
        `${JSON.stringify({ id: exchange.request.id, ...responses.get(key) })}\n`,
      );
      await exchange.closed;
    }
    await expect(results).resolves.toStrictEqual(expected);
    expect(
      peer.exchanges.map(({ request }) => request).toSorted((a, b) => a.id.localeCompare(b.id)),
    ).toStrictEqual(expectedBatch.slice(0, ids.length));
  });
});

type Client = ReturnType<typeof createHerdrClient>;
const pane = {
  pane_id: "w2:p3",
  source: "visible",
  match: { type: "substring", value: "done" },
} as const;
const target = { target: "helper" };
const start = { name: "helper", kind: "claude", pane_id: "w2:p3" };
const prompt = { target: "helper", text: "hello" };

const cases = [
  [
    "Output wait without a wire timeout disables its local deadline",
    (c, s) => c.pane.waitOutput(pane, { signal: s }),
    "pane.wait_for_output",
    { pane_id: "w2:p3", source: "visible", match: { type: "substring", value: "done" } },
    null,
  ],
  [
    "Output wait with null timeout disables its local deadline",
    (c, s) => c.pane.waitOutput({ ...pane, timeout_ms: null }, { signal: s }),
    "pane.wait_for_output",
    {
      pane_id: "w2:p3",
      source: "visible",
      match: { type: "substring", value: "done" },
      timeout_ms: null,
    },
    null,
  ],
  [
    "Output wait buffers just the local deadline",
    (c, s) => c.pane.waitOutput({ ...pane, timeout_ms: 1000 }, { signal: s }),
    "pane.wait_for_output",
    {
      pane_id: "w2:p3",
      source: "visible",
      match: { type: "substring", value: "done" },
      timeout_ms: 1000,
    },
    11_000,
  ],
  [
    "Agent wait without a wire timeout disables its local deadline",
    (c, s) => c.agent.wait(target, { signal: s }),
    "agent.wait",
    { target: "helper" },
    null,
  ],
  [
    "Agent wait with null timeout disables its local deadline",
    (c, s) => c.agent.wait({ ...target, timeout_ms: null }, { signal: s }),
    "agent.wait",
    { target: "helper", timeout_ms: null },
    null,
  ],
  [
    "Agent wait buffers just the local deadline",
    (c, s) => c.agent.wait({ ...target, timeout_ms: 1000 }, { signal: s }),
    "agent.wait",
    { target: "helper", timeout_ms: 1000 },
    11_000,
  ],
  [
    "Agent start without a wire timeout uses a forty second local budget",
    (c, s) => c.agent.start(start, { signal: s }),
    "agent.start",
    { name: "helper", kind: "claude", pane_id: "w2:p3" },
    40_000,
  ],
  [
    "Agent start with null timeout uses a forty second local budget",
    (c, s) => c.agent.start({ ...start, timeout_ms: null }, { signal: s }),
    "agent.start",
    { name: "helper", kind: "claude", pane_id: "w2:p3", timeout_ms: null },
    40_000,
  ],
  [
    "Agent start buffers just the supplied local deadline",
    (c, s) => c.agent.start({ ...start, timeout_ms: 5000 }, { signal: s }),
    "agent.start",
    { name: "helper", kind: "claude", pane_id: "w2:p3", timeout_ms: 5000 },
    15_000,
  ],
  [
    "Agent prompt with no wait uses a thirty second local budget",
    (c, s) => c.agent.prompt(prompt, { signal: s }),
    "agent.prompt",
    { target: "helper", text: "hello" },
    30_000,
  ],
  [
    "Agent prompt with null wait uses a thirty second local budget",
    (c, s) => c.agent.prompt({ ...prompt, wait: null }, { signal: s }),
    "agent.prompt",
    { target: "helper", text: "hello", wait: null },
    30_000,
  ],
  [
    "Agent prompt with an empty wait object has no local deadline",
    (c, s) => c.agent.prompt({ ...prompt, wait: {} }, { signal: s }),
    "agent.prompt",
    { target: "helper", text: "hello", wait: {} },
    null,
  ],
  [
    "Agent prompt with a null wait timeout has no local deadline",
    (c, s) => c.agent.prompt({ ...prompt, wait: { timeout_ms: null } }, { signal: s }),
    "agent.prompt",
    { target: "helper", text: "hello", wait: { timeout_ms: null } },
    null,
  ],
  [
    "Agent prompt buffers just the local wait deadline",
    (c, s) => c.agent.prompt({ ...prompt, wait: { timeout_ms: 1000 } }, { signal: s }),
    "agent.prompt",
    { target: "helper", text: "hello", wait: { timeout_ms: 1000 } },
    11_000,
  ],
] satisfies Array<
  [
    string,
    (client: Client, signal: AbortSignal) => Effect.Effect<unknown, unknown>,
    string,
    unknown,
    number | null,
  ]
>;

describe("Herdr client deadlines", () => {
  test.each(cases)("%s", async (_title, call, method, params, timeoutMs) => {
    const { signal } = new AbortController();
    const calls: Array<Parameters<HerdrTransport["request"]>> = [];
    const failure = new HerdrTimeoutError({ method, timeoutMs: 1 });
    const client = createHerdrClient({
      request: (...args) => {
        calls.push(args);
        return Effect.fail(failure);
      },
    });
    await expect(Effect.runPromise<unknown, unknown>(call(client, signal))).rejects.toBe(failure);
    expect(calls).toStrictEqual([[method, params, { signal, timeoutMs }]]);
    expect(calls[0]?.[2]?.signal).toBe(signal);
  });
});

const readCases = [
  ["omitted lines", {}, true],
  ["one line", { lines: 1 }, true],
  ["the largest line limit", { lines: 4_294_967_295 }, true],
  ["zero lines", { lines: 0 }, false],
  ["a line limit beyond uint32", { lines: 4_294_967_296 }, false],
  ["fractional lines", { lines: 1.5 }, false],
  ["visible output", { source: "visible" }, true],
  ["recent output", { source: "recent" }, true],
  ["recent unwrapped output", { source: "recent_unwrapped" }, true],
  ["detection output", { source: "detection" }, true],
  ["an unknown output source", { source: "history" }, false],
] as const;

describe("Herdr input schemas", () => {
  test.each([
    ["Pane read", PANE_READ_PARAMS, { pane_id: "w1:p2" }],
    ["Agent read", AGENT_READ_PARAMS, { target: "reviewer" }],
    ["Output wait", PANE_WAIT_OUTPUT_PARAMS, { pane_id: "w1:p2", match: "ok" }],
  ] as const)("%s validates line and source bounds", (_title, schema, base) => {
    expect(
      readCases.map(([name, options]) => [name, Value.Check(schema, { ...base, ...options })]),
    ).toStrictEqual(readCases.map(([name, , accepted]) => [name, accepted]));
  });

  const readFormats = [
    ["text", true],
    ["ansi", true],
    ["html", false],
    [undefined, true],
  ] as const;
  test.each([
    ["Pane read", PANE_READ_PARAMS, { pane_id: "w1:p2" }],
    ["Agent read", AGENT_READ_PARAMS, { target: "reviewer" }],
  ] as const)("%s restricts the output format", (_title, schema, base) => {
    expect(readFormats.map(([format]) => Value.Check(schema, { ...base, format }))).toStrictEqual([
      true,
      true,
      false,
      true,
    ]);
  });

  test.each([
    ["omits the timeout", {}, true],
    ["accepts 3001 ms", { timeout_ms: 3001 }, true],
    ["accepts 300000 ms", { timeout_ms: 300_000 }, true],
    ["rejects 3000 ms", { timeout_ms: 3000 }, false],
    ["rejects 300001 ms", { timeout_ms: 300_001 }, false],
    ["rejects fractional milliseconds", { timeout_ms: 3001.5 }, false],
  ] as const)("Agent start %s", (_title, options, valid) => {
    expect(
      Value.Check(AGENT_START_PARAMS, {
        name: "reviewer",
        kind: "codex",
        pane_id: "w1:p2",
        ...options,
      }),
    ).toBe(valid);
  });

  test.each([
    ["accepts right with no ratio", { direction: "right" }, true],
    ["accepts down with a fractional ratio", { direction: "down", ratio: 0.3 }, true],
    ["rejects left", { direction: "left" }, false],
    ["rejects up", { direction: "up" }, false],
    ["rejects ratio minus one half", { direction: "right", ratio: -0.5 }, false],
    ["rejects ratio zero", { direction: "right", ratio: 0 }, false],
    ["rejects ratio one", { direction: "right", ratio: 1 }, false],
    ["rejects ratio one and a half", { direction: "right", ratio: 1.5 }, false],
    ["rejects ratio ninety-nine", { direction: "right", ratio: 99 }, false],
  ] as const)("Pane split %s", (_title, input, valid) => {
    expect(Value.Check(PANE_SPLIT_PARAMS, input)).toBe(valid);
  });

  test.each([
    ["Pane keys", PANE_SEND_KEYS_PARAMS, { pane_id: "w1:p2" }],
    ["Agent keys", AGENT_SEND_KEYS_PARAMS, { target: "reviewer" }],
  ] as const)("%s require at least one nonempty key", (_title, schema, base) => {
    expect(
      [["enter"], ["esc", "enter"], [], ["esc", ""]].map((keys) =>
        Value.Check(schema, { ...base, keys }),
      ),
    ).toStrictEqual([true, true, false, false]);
  });

  test.each([
    ["Agent wait", AGENT_WAIT_PARAMS, { target: "reviewer" }],
    ["Agent prompt", AGENT_PROMPT_PARAMS, { target: "reviewer", text: "hello" }],
  ] as const)("%s permits only nonempty lists of known statuses", (_title, schema, base) => {
    expect(
      [["idle"], ["working"], ["blocked"], ["done"], ["unknown"], [], ["ready"]].map((until) =>
        Value.Check(schema, { ...base, until }),
      ),
    ).toStrictEqual([true, true, true, true, true, false, false]);
    expect(Value.Check(schema, base)).toBe(true);
  });

  test.each([
    ["Agent wait", AGENT_WAIT_PARAMS, { target: "reviewer" }],
    ["Agent prompt", AGENT_PROMPT_PARAMS, { target: "reviewer", text: "hello" }],
    ["Output wait", PANE_WAIT_OUTPUT_PARAMS, { pane_id: "w1:p2", match: "ok" }],
  ] as const)(
    "%s permits zero timeout but not negative or fractional timeouts",
    (_title, schema, base) => {
      expect(
        [0, 1000, -1, 1.5].map((timeout_ms) => Value.Check(schema, { ...base, timeout_ms })),
      ).toStrictEqual([true, true, false, false]);
      expect(Value.Check(schema, base)).toBe(true);
    },
  );

  test.each(["match", "regex"])("Output wait rejects an empty %s", (key) => {
    expect(Value.Check(PANE_WAIT_OUTPUT_PARAMS, { pane_id: "w1:p2", [key]: "ok" })).toBe(true);
    expect(Value.Check(PANE_WAIT_OUTPUT_PARAMS, { pane_id: "w1:p2", [key]: "" })).toBe(false);
  });
});

const noCaller = { workspace_id: null, tab_id: null, pane_id: null };
const inactive = { active: false };

describe("Herdr environment mapping", () => {
  test.each([
    ["missing opt-in and endpoint", {}],
    ["socket path alone", { HERDR_SOCKET_PATH: "/tmp/offline.sock" }],
    ["noncanonical opt-in", { HERDR_ENV: "true", HERDR_SOCKET_PATH: "/tmp/offline.sock" }],
    [
      "opt-in with surrounding spaces",
      { HERDR_ENV: " 1 ", HERDR_SOCKET_PATH: "/tmp/offline.sock" },
    ],
    ["opt-in without a path", { HERDR_ENV: "1" }],
    ["opt-in with a blank path", { HERDR_ENV: "1", HERDR_SOCKET_PATH: " \t" }],
  ] as const)("Activation rejects %s", (_title, env) => {
    expect(resolveHerdrEnvironment(env, "darwin")).toStrictEqual(inactive);
  });

  test.each([
    [
      { HERDR_WORKSPACE_ID: " w1 ", HERDR_TAB_ID: " w1:t1\t", HERDR_PANE_ID: " w1:p1 " },
      { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1" },
    ],
    [{ HERDR_WORKSPACE_ID: "", HERDR_PANE_ID: " \t" }, noCaller],
  ] as const)("Normalizes caller IDs without changing a Unix socket path: %j", (ids, caller) => {
    expect(
      resolveHerdrEnvironment(
        { HERDR_ENV: "1", HERDR_SOCKET_PATH: " /tmp/offline.sock\t ", ...ids },
        "linux",
      ),
    ).toStrictEqual({ active: true, endpoint: "/tmp/offline.sock", caller });
  });

  test.each([
    ["herdr-pipe", String.raw`\\.\pipe\herdr-pipe`],
    [String.raw`\\.\pipe\a`, String.raw`\\.\pipe\a`],
    [
      String.raw`\\.\PIPE\name-0_a12345678901234567`,
      String.raw`\\.\PIPE\name-0_a12345678901234567`,
    ],
    [String.raw`\\?\pipe\other`, String.raw`\\?\pipe\other`],
  ] as const)("Windows pipe normalization is idempotent for %s", (path, endpoint) => {
    expect(
      resolveHerdrEnvironment({ HERDR_ENV: "1", HERDR_SOCKET_PATH: path }, "win32"),
    ).toStrictEqual({ active: true, endpoint, caller: noCaller });
    expect(
      resolveHerdrEnvironment({ HERDR_ENV: "1", HERDR_SOCKET_PATH: endpoint }, "win32"),
    ).toStrictEqual({ active: true, endpoint, caller: noCaller });
  });

  test("A pipe prefix appearing inside a Windows path is not a root namespace", () => {
    const path = String.raw`relative\\.\pipe\name`;
    expect(
      resolveHerdrEnvironment({ HERDR_ENV: "1", HERDR_SOCKET_PATH: path }, "win32"),
    ).toStrictEqual({
      active: true,
      endpoint: String.raw`\\.\pipe\name`.replace("name", path),
      caller: noCaller,
    });
  });

  test("Windows leaves a blank endpoint inactive", () => {
    expect(
      resolveHerdrEnvironment({ HERDR_ENV: "1", HERDR_SOCKET_PATH: " " }, "win32"),
    ).toStrictEqual(inactive);
  });
});
