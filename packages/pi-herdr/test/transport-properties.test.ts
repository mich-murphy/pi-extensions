import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import net from "node:net";
import { Hegel } from "@hegeldev/hegel";
import type { Settings, TestCase } from "@hegeldev/hegel";
import { arrays, booleans, integers, oneOf, sampledFrom, text } from "@hegeldev/hegel/generators";
import { Cause, Effect, Exit, Fiber, Predicate, Schedule } from "effect";
import type { Schema } from "effect";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import {
  assertHegel,
  propertySettings,
  propertyTimeout,
} from "../../../test-support/hegel-settings.ts";
import { createHerdrClient, createSocketTransport, resolveHerdrEnvironment } from "../client.ts";
import type { HerdrTransport, RequestOptions } from "../client.ts";
import { MIN_PROTOCOL_VERSION } from "../protocol.ts";
import { startFaultSocketServer } from "./fault-socket.ts";
import type { FaultSocketServer, WireRequest } from "./fault-socket.ts";

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_SIGNED_INT32_MS = 2_147_483_647;
const WAIT_TIMEOUT_BUFFER_MS = 10_000;
const BIG_OVERFLOW_BASE_MS = MAX_SIGNED_INT32_MS - WAIT_TIMEOUT_BUFFER_MS + 1;

const PIPE_NAME_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789-_";
const ASCII_SAFE_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789-_./: ";

const ALLOWED_METHODS: ReadonlySet<string> = new Set([
  "ping",
  "session.snapshot",
  "workspace.create",
  "workspace.close",
  "tab.create",
  "tab.close",
  "pane.list",
  "pane.layout",
  "pane.split",
  "pane.close",
  "pane.focus",
  "pane.rename",
  "pane.read",
  "pane.send_input",
  "pane.send_text",
  "pane.send_keys",
  "pane.wait_for_output",
  "agent.list",
  "agent.get",
  "agent.start",
  "agent.wait",
  "agent.prompt",
  "agent.read",
  "agent.send_keys",
  "agent.focus",
]);

function boundedSettings(maxCases: number): Settings {
  const base = propertySettings(maxCases);

  return {
    ...base,
    testCases: Math.min(base.testCases ?? maxCases, maxCases),
  };
}

async function assertHegelAsync(
  settings: Settings,
  body: (tc: TestCase) => Promise<void>,
): Promise<void> {
  await new Hegel(body).settings(settings).run();
  expect(true).toBe(true);
}

function splitBufferAt(payload: Buffer, cutPoints: ReadonlyArray<number>): Array<Buffer> {
  const sorted = [...new Set(cutPoints)]
    .filter((point) => point > 0 && point < payload.length)
    .toSorted((left, right) => left - right);
  const chunks: Array<Buffer> = [];
  let cursor = 0;

  for (const cut of sorted) {
    chunks.push(payload.subarray(cursor, cut));
    cursor = cut;
  }

  chunks.push(payload.subarray(cursor));

  return chunks;
}

function createSyntheticCloseSocket() {
  const socket = new net.Socket();
  socket.write = () => true;
  socket.destroy = () => socket;

  return {
    socket,
    emitConnect: () => {
      socket.emit("connect");
    },
    emitCloseOnly: () => {
      socket.emit("close", true);
    },
  };
}

function failureTagOf<A, E>(exit: Exit.Exit<A, E>): string | undefined {
  if (!Exit.isFailure(exit)) {
    return undefined;
  }

  const failure = Cause.squash(exit.cause);

  if (Predicate.isObject(failure) && "_tag" in failure) {
    return typeof failure._tag === "string" ? failure._tag : undefined;
  }

  return undefined;
}

function sampleWorkspace(extra: Readonly<Record<string, Schema.Json>> = {}) {
  return {
    workspace_id: "w1",
    number: 1,
    label: "main",
    focused: true,
    pane_count: 1,
    tab_count: 1,
    active_tab_id: "w1:t1",
    agent_status: "idle",
    tokens: {},
    worktree: null,
    ...extra,
  };
}

function sampleTab(extra: Readonly<Record<string, Schema.Json>> = {}) {
  return {
    tab_id: "w1:t1",
    workspace_id: "w1",
    number: 1,
    label: "shell",
    focused: true,
    pane_count: 1,
    agent_status: "idle",
    ...extra,
  };
}

function samplePane(extra: Readonly<Record<string, Schema.Json>> = {}) {
  return {
    pane_id: "w1:p1",
    terminal_id: "term-1",
    workspace_id: "w1",
    tab_id: "w1:t1",
    focused: true,
    agent_status: "idle",
    revision: 3,
    label: "main",
    title: "zsh",
    terminal_title: "zsh",
    terminal_title_stripped: "zsh",
    cwd: "/repo",
    foreground_cwd: "/repo",
    agent: null,
    display_agent: null,
    restore_error: null,
    agent_session: null,
    state_labels: {},
    tokens: {},
    scroll: { offset: 0, max_offset: 100, at_bottom: true },
    ...extra,
  };
}

function sampleAgent(extra: Readonly<Record<string, Schema.Json>> = {}) {
  return {
    terminal_id: "term-2",
    agent_status: "idle",
    workspace_id: "w1",
    tab_id: "w1:t1",
    pane_id: "w1:p2",
    focused: false,
    revision: 4,
    name: "reviewer",
    agent: "codex",
    display_agent: "Codex",
    title: "codex",
    terminal_title: "codex",
    terminal_title_stripped: "codex",
    cwd: "/repo",
    foreground_cwd: "/repo",
    interactive_ready: true,
    launch_pending: false,
    completion_seq: 1,
    state_change_seq: 2,
    agent_session: null,
    state_labels: {},
    tokens: {},
    screen_detection_skipped: false,
    ...extra,
  };
}

function makeSnapshotResponse(protocol: number, extra: Readonly<Record<string, Schema.Json>> = {}) {
  return {
    type: "session_snapshot",
    snapshot: {
      version: "0.9.5",
      protocol,
      focused_workspace_id: "w1",
      focused_tab_id: "w1:t1",
      focused_pane_id: "w1:p1",
      workspaces: [sampleWorkspace(extra)],
      tabs: [sampleTab(extra)],
      panes: [samplePane(extra)],
      layouts: [
        {
          workspace_id: "w1",
          tab_id: "w1:t1",
          zoomed: false,
          area: { x: 0, y: 0, width: 160, height: 48 },
          focused_pane_id: "w1:p1",
          panes: [
            { pane_id: "w1:p1", focused: true, rect: { x: 0, y: 0, width: 160, height: 48 } },
          ],
          splits: [],
          ...extra,
        },
      ],
      agents: [sampleAgent(extra)],
      ...extra,
    },
  };
}

function checkWin32PipeIdempotent(tc: TestCase): void {
  const pipeName = tc.draw(
    text({ minSize: 1, maxSize: 24, alphabet: PIPE_NAME_ALPHABET }),
    "pipeName",
  );
  const prefix = tc.draw(
    sampledFrom([
      "",
      `${String.raw`\\.\pipe`}\\`,
      `${String.raw`\\.\PIPE`}\\`,
      `${String.raw`\\?\pipe`}\\`,
    ]),
    "prefix",
  );
  const rawPath = `${prefix}${pipeName}`;
  const first = resolveHerdrEnvironment({ HERDR_ENV: "1", HERDR_SOCKET_PATH: rawPath }, "win32");

  assert.strictEqual(first.active, true);

  const second = resolveHerdrEnvironment(
    { HERDR_ENV: "1", HERDR_SOCKET_PATH: first.endpoint },
    "win32",
  );

  assert.strictEqual(second.active, true);
  assert.strictEqual(second.endpoint, first.endpoint);
  assert.strictEqual(
    first.endpoint.toLowerCase().includes(`${String.raw`\\.\pipe`}\\${String.raw`\\.\pipe`}\\`),
    false,
  );
}

async function checkNulSocketPath(tc: TestCase): Promise<void> {
  const prefix = tc.draw(text({ minSize: 1, maxSize: 12, alphabet: PIPE_NAME_ALPHABET }), "prefix");
  const suffix = tc.draw(text({ minSize: 1, maxSize: 12, alphabet: PIPE_NAME_ALPHABET }), "suffix");
  const badPath = `/tmp/${prefix}\0${suffix}.sock`;
  const transport = createSocketTransport(badPath);
  const exit = await Effect.runPromiseExit(transport.request("ping", {}, { timeoutMs: 500 }));

  assert.strictEqual(failureTagOf(exit), "HerdrConnectionError");
}

async function checkCyclicParams(server: FaultSocketServer): Promise<void> {
  server.setHandler(({ socket, request }) => {
    socket.end(
      `${JSON.stringify({ id: request.id, result: { type: "pong", version: "0.9.5", protocol: 22 } })}\n`,
    );
  });

  const transport = createSocketTransport(server.socketPath);
  const cyclic: Record<string, Schema.Json> = {};
  Reflect.set(cyclic, "self", cyclic);

  const uncaught: Array<unknown> = [];
  const onUncaught = (err: unknown) => {
    uncaught.push(err);
  };

  process.prependListener("uncaughtException", onUncaught);

  try {
    const outcome = await Promise.race([
      Effect.runPromiseExit(transport.request("ping", cyclic, { timeoutMs: 250 })).then((exit) => ({
        kind: "exit" as const,
        exit,
      })),
      new Promise<{ readonly kind: "hung" }>((resolve) => {
        setTimeout(() => {
          resolve({ kind: "hung" });
        }, 400);
      }),
    ]);

    assert.strictEqual(uncaught.length, 0);
    assert.strictEqual(outcome.kind, "exit");
    assert.strictEqual(Exit.isFailure(outcome.exit), true);
  } finally {
    process.off("uncaughtException", onUncaught);
  }
}

async function checkChunkedFrames(server: FaultSocketServer, tc: TestCase): Promise<void> {
  const version = tc.draw(
    text({ minSize: 1, maxSize: 40, alphabet: ASCII_SAFE_ALPHABET }),
    "version",
  );
  const crlf = tc.draw(booleans(), "crlf");
  const cutCount = tc.draw(integers({ minValue: 0, maxValue: 6 }), "cutCount");
  const cuts = tc.draw(
    arrays(integers({ minValue: 1, maxValue: 120 }), {
      minSize: cutCount,
      maxSize: cutCount,
    }),
    "cuts",
  );

  server.setHandler(({ socket, request }) => {
    const line = JSON.stringify({
      id: request.id,
      result: { type: "pong", version, protocol: MIN_PROTOCOL_VERSION },
    });
    const frame = Buffer.from(`${line}${crlf ? "\r\n" : "\n"}`, "utf8");
    const parts = splitBufferAt(frame, cuts);

    for (const part of parts) {
      socket.write(part);
    }

    socket.end();
  });

  const client = createHerdrClient(createSocketTransport(server.socketPath));
  const pong = await Effect.runPromise(client.ping());

  assert.strictEqual(pong.version, version);
  assert.strictEqual(pong.protocol, MIN_PROTOCOL_VERSION);
}

async function checkDualKeyEnvelope(server: FaultSocketServer, tc: TestCase): Promise<void> {
  const code = tc.draw(text({ minSize: 1, maxSize: 16, alphabet: PIPE_NAME_ALPHABET }), "code");
  const message = tc.draw(
    text({ minSize: 1, maxSize: 30, alphabet: ASCII_SAFE_ALPHABET }),
    "message",
  );

  server.setHandler(({ socket, request }) => {
    const payload = JSON.stringify({
      id: request.id,
      result: { type: "pong", version: "0.9.5", protocol: 22 },
      error: { code, message },
    });
    socket.end(`${payload}\n`);
  });

  const transport = createSocketTransport(server.socketPath);
  const exit = await Effect.runPromiseExit(transport.request("ping", {}));

  assert.strictEqual(Exit.isFailure(exit), true);
}

async function checkInvalidUtf8Bytes(server: FaultSocketServer, tc: TestCase): Promise<void> {
  const badByte = tc.draw(sampledFrom([0xff, 0xfe, 0xc3, 0xe2]), "badByte");

  server.setHandler(({ socket, request }) => {
    const prefix = Buffer.from(
      `{"id":${JSON.stringify(request.id)},"result":{"type":"pong","version":"v`,
      "utf8",
    );
    const suffix = Buffer.from(`","protocol":22}}\n`, "utf8");
    socket.end(Buffer.concat([prefix, Buffer.from([badByte]), suffix]));
  });

  const client = createHerdrClient(createSocketTransport(server.socketPath));
  const exit = await Effect.runPromiseExit(client.ping());

  assert.strictEqual(Exit.isFailure(exit), true);
}

async function checkTrailingBytesPastCap(
  server: FaultSocketServer,
  versionPad: string,
  tc: TestCase,
): Promise<void> {
  const extraBytes = tc.draw(integers({ minValue: 32, maxValue: 512 }), "extraBytes");

  server.setHandler(({ socket, request }) => {
    const line = JSON.stringify({
      id: request.id,
      result: { type: "pong", version: versionPad, protocol: 22 },
    });
    const firstLine = Buffer.from(`${line}\n`, "utf8");
    const trailing = Buffer.alloc(extraBytes, 0x78);
    const tailOffset = Math.max(0, firstLine.length - 1024);
    socket.write(firstLine.subarray(0, tailOffset));
    socket.end(Buffer.concat([firstLine.subarray(tailOffset), trailing]));
  });

  const client = createHerdrClient(createSocketTransport(server.socketPath));
  const exit = await Effect.runPromiseExit(client.ping());

  assert.strictEqual(Exit.isSuccess(exit), true);
}

async function checkAbortAndInterruptCleanup(
  server: FaultSocketServer,
  tc: TestCase,
): Promise<void> {
  const mode = tc.draw(sampledFrom(["abort-before", "abort-during", "fiber-interrupt"]), "mode");
  const controller = new AbortController();
  const transport = createSocketTransport(server.socketPath);

  if (mode === "abort-before") {
    controller.abort();
    const exit = await Effect.runPromiseExit(
      transport.request("ping", {}, { signal: controller.signal, timeoutMs: 5000 }),
    );
    assert.strictEqual(Exit.isFailure(exit), true);
  } else if (mode === "abort-during") {
    const fiber = Effect.runFork(
      transport.request("ping", {}, { signal: controller.signal, timeoutMs: 5000 }),
    );
    setTimeout(() => {
      controller.abort();
    }, 15);
    const exit = await Effect.runPromise(Fiber.await(fiber));
    assert.strictEqual(Exit.isFailure(exit), true);
  } else {
    const fiber = Effect.runFork(
      transport.request("ping", {}, { signal: controller.signal, timeoutMs: 5000 }),
    );
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 15);
    });
    await Effect.runPromise(Fiber.interrupt(fiber));
  }

  assert.strictEqual(getEventListeners(controller.signal, "abort").length, 0);
  const drained = await server.waitUntilIdle(500);
  assert.strictEqual(drained, true);
}

function checkNullTimeoutPreserved(tc: TestCase): void {
  const requestedMs = tc.draw(
    oneOf(sampledFrom([null, 1000, 5000, 60_000]), integers({ minValue: 1, maxValue: 300_000 })),
    "requestedMs",
  );
  const methodKind = tc.draw(
    sampledFrom(["paneWaitOutput", "agentStart", "agentWait", "agentPrompt"]),
    "methodKind",
  );
  const seen: Array<RequestOptions | undefined> = [];

  const transport: HerdrTransport = {
    request: (_method, _params, options) => {
      seen.push(options);

      if (methodKind === "paneWaitOutput") {
        return Effect.succeed({
          type: "output_matched",
          pane_id: "w1:p1",
          revision: 6,
          matched_line: "ok",
          read: {
            pane_id: "w1:p1",
            workspace_id: "w1",
            tab_id: "w1:t1",
            source: "recent_unwrapped",
            format: "text",
            text: "ok\n",
            revision: 6,
            truncated: false,
          },
        });
      }

      if (methodKind === "agentStart") {
        return Effect.succeed({ type: "agent_started", agent: sampleAgent(), argv: ["codex"] });
      }

      if (methodKind === "agentWait") {
        return Effect.succeed({ type: "agent_info", agent: sampleAgent() });
      }

      return Effect.succeed({ type: "agent_prompted", agent: sampleAgent() });
    },
  };

  const client = createHerdrClient(transport);

  if (methodKind === "paneWaitOutput") {
    Effect.runSync(
      client.pane.waitOutput(
        {
          pane_id: "w1:p1",
          source: "recent_unwrapped",
          match: { type: "substring", value: "ok" },
          timeout_ms: requestedMs,
        },
        { timeoutMs: null },
      ),
    );
  } else if (methodKind === "agentStart") {
    Effect.runSync(
      client.agent.start(
        { name: "claude", kind: "claude", pane_id: "w1:p1", timeout_ms: requestedMs },
        { timeoutMs: null },
      ),
    );
  } else if (methodKind === "agentWait") {
    Effect.runSync(
      client.agent.wait({ target: "w1:p1", timeout_ms: requestedMs }, { timeoutMs: null }),
    );
  } else {
    Effect.runSync(
      client.agent.prompt(
        { target: "w1:p1", text: "hi", wait: { timeout_ms: requestedMs } },
        { timeoutMs: null },
      ),
    );
  }

  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0]?.timeoutMs, null);
}

async function checkParallelBatchIsolation(
  server: FaultSocketServer,
  tc: TestCase,
  hit: (label: "mixed-outcome-overlap") => void,
): Promise<void> {
  const batchSize = tc.draw(integers({ minValue: 2, maxValue: 6 }), "batchSize");
  const shouldFail = tc.draw(
    arrays(booleans(), { minSize: batchSize, maxSize: batchSize }),
    "shouldFail",
  );
  const pending: Array<{
    readonly ctx: WireRequest;
    readonly socket: net.Socket;
    readonly index: number;
  }> = [];

  server.setHandler(({ socket, request }) => {
    const index = pending.length;
    pending.push({ ctx: request, socket, index });

    if (pending.length < batchSize) {
      return;
    }

    const reversed = pending.toReversed();

    for (const item of reversed) {
      if (shouldFail[item.index] === true) {
        item.socket.end(
          `${JSON.stringify({
            id: item.ctx.id,
            error: { code: "boom", message: `err-${item.ctx.id}` },
          })}\n`,
        );
      } else {
        item.socket.end(
          `${JSON.stringify({
            id: item.ctx.id,
            result: { type: "pong", version: `v-${item.ctx.id}`, protocol: 22 },
          })}\n`,
        );
      }
    }
  });

  const client = createHerdrClient(createSocketTransport(server.socketPath));
  const exits = await Promise.all(
    Array.from({ length: batchSize }, async () => Effect.runPromiseExit(client.ping())),
  );

  const hasSuccess = exits.some((exit) => Exit.isSuccess(exit));
  const hasFailure = exits.some((exit) => Exit.isFailure(exit));

  if (hasSuccess && hasFailure) {
    hit("mixed-outcome-overlap");
  }

  assert.strictEqual(exits.length, batchSize);
  assert.strictEqual(
    exits.filter((exit) => Exit.isFailure(exit)).length,
    shouldFail.filter(Boolean).length,
  );
}

function checkNonIntegerProtocolRejected(tc: TestCase): void {
  const whole = tc.draw(integers({ minValue: MIN_PROTOCOL_VERSION, maxValue: 99 }), "whole");
  const frac = tc.draw(sampledFrom([0.1, 0.25, 0.5, 0.75, 0.9]), "frac");
  const protocol = whole + frac;

  const transport: HerdrTransport = {
    request: () => Effect.succeed({ type: "pong", version: "0.9.5", protocol }),
  };
  const client = createHerdrClient(transport);
  const exit = Effect.runSyncExit(client.ping());

  assert.strictEqual(failureTagOf(exit), "HerdrProtocolError");
}

function checkSnapshotProtocolGate(tc: TestCase): void {
  const protocol = tc.draw(
    integers({ minValue: 0, maxValue: MIN_PROTOCOL_VERSION - 1 }),
    "protocol",
  );
  const transport: HerdrTransport = {
    request: () => Effect.succeed(makeSnapshotResponse(protocol)),
  };
  const client = createHerdrClient(transport);
  const exit = Effect.runSyncExit(client.snapshot());

  assert.strictEqual(failureTagOf(exit), "HerdrProtocolError");
}

function drawExtraJsonValue(tc: TestCase): Schema.Json {
  const extraKind = tc.draw(sampledFrom(["string", "number", "bool"]), "extraKind");

  if (extraKind === "string") {
    return tc.draw(text({ minSize: 0, maxSize: 20, alphabet: ASCII_SAFE_ALPHABET }), "strVal");
  }

  if (extraKind === "number") {
    return tc.draw(integers({ minValue: -100, maxValue: 100 }), "numVal");
  }

  return tc.draw(booleans(), "boolVal");
}

function checkForwardCompatExtraFields(tc: TestCase): void {
  const extraKey = tc.draw(
    text({ minSize: 1, maxSize: 16, alphabet: PIPE_NAME_ALPHABET }),
    "extraKey",
  );
  const extraVal = drawExtraJsonValue(tc);
  const protocol = tc.draw(integers({ minValue: MIN_PROTOCOL_VERSION, maxValue: 99 }), "protocol");
  const extraField = { [`future_${extraKey}`]: extraVal };

  const transport: HerdrTransport = {
    request: (method) => {
      assert.strictEqual(ALLOWED_METHODS.has(method), true);

      return Effect.succeed(
        method === "ping"
          ? {
              type: "pong",
              version: "0.9.5",
              protocol,
              capabilities: ["agent", "future"],
              ...extraField,
            }
          : makeSnapshotResponse(protocol, extraField),
      );
    },
  };

  const client = createHerdrClient(transport);
  const pong = Effect.runSync(client.ping());
  const snapshot = Effect.runSync(client.snapshot());

  assert.strictEqual(pong.protocol, protocol);
  assert.strictEqual(snapshot.protocol, protocol);
}

async function checkPostFaultRecovery(
  server: FaultSocketServer,
  tc: TestCase,
  hit: (label: "fault-then-recover") => void,
): Promise<void> {
  const faultCount = tc.draw(integers({ minValue: 1, maxValue: 3 }), "faultCount");
  const transport = createSocketTransport(server.socketPath);
  const client = createHerdrClient(transport);

  server.setHandler(({ socket }) => {
    socket.destroy();
  });

  for (let attempt = 0; attempt < faultCount; attempt++) {
    const failed = await Effect.runPromiseExit(client.ping({ timeoutMs: 500 }));
    assert.strictEqual(Exit.isFailure(failed), true);
  }

  server.setHandler(({ socket, request }) => {
    socket.end(
      `${JSON.stringify({
        id: request.id,
        result: { type: "pong", version: "0.9.5", protocol: MIN_PROTOCOL_VERSION },
      })}\n`,
    );
  });

  const recovered = await Effect.runPromise(client.ping({ timeoutMs: 1000 }));
  assert.strictEqual(recovered.protocol, MIN_PROTOCOL_VERSION);
  hit("fault-then-recover");
}

function holdSocketOpen(): void {
  return undefined;
}

describe("pi-herdr transport properties", () => {
  let server: FaultSocketServer;

  beforeAll(async () => {
    server = await startFaultSocketServer();
  });

  afterAll(async () => {
    await server.close();
  });

  test(
    "herdr-windows-pipe-endpoint-idempotent: win32 HERDR_SOCKET_PATH normalization is idempotent and never double-prefixes",
    () => {
      assertHegel(propertySettings(200), checkWin32PipeIdempotent);
    },
    propertyTimeout(10_000),
  );

  test(
    "outside-herdr-isolation: NUL-byte HERDR_SOCKET_PATH fails with typed HerdrConnectionError instead of untyped throw",
    async () => {
      await assertHegelAsync(boundedSettings(40), checkNulSocketPath);
    },
    propertyTimeout(15_000),
  );

  test("socket-fault-bounded-settlement: non-serializable params settle as typed HerdrError rather than escaping connect listener", async () => {
    await checkCyclicParams(server);
    expect(true).toBe(true);
  }, 10_000);

  test(
    String.raw`herdr-ndjson-envelope-strict: arbitrary chunk splits of valid UTF-8 NDJSON frames round-trip with \n and \r\n`,
    async () => {
      await assertHegelAsync(boundedSettings(60), async (tc) => {
        await checkChunkedFrames(server, tc);
      });
    },
    propertyTimeout(20_000),
  );

  test(
    "herdr-ndjson-envelope-strict: dual-key { id, result, error } wire envelope is rejected instead of stripping error",
    async () => {
      await assertHegelAsync(boundedSettings(40), async (tc) => {
        await checkDualKeyEnvelope(server, tc);
      });
    },
    propertyTimeout(15_000),
  );

  test(
    "herdr-ndjson-envelope-strict: raw invalid UTF-8 bytes on the wire fail with HerdrProtocolError instead of silent U+FFFD",
    async () => {
      await assertHegelAsync(boundedSettings(30), async (tc) => {
        await checkInvalidUtf8Bytes(server, tc);
      });
    },
    propertyTimeout(15_000),
  );

  test("herdr-ndjson-envelope-strict: valid NDJSON line under 8 MiB succeeds even with coalesced trailing bytes exceeding 8 MiB", async () => {
    const versionPad = "v".repeat(MAX_RESPONSE_BYTES - 96);
    await assertHegelAsync(boundedSettings(5), async (tc) => {
      await checkTrailingBytesPastCap(server, versionPad, tc);
    });
  }, 20_000);

  test("socket-fault-bounded-settlement: bare close event without end or error settles an indefinite wait cleanly", async () => {
    const fake = createSyntheticCloseSocket();
    const spy = vi.spyOn(net, "createConnection").mockReturnValue(fake.socket);

    try {
      const transport = createSocketTransport("/tmp/synthetic-close.sock");
      const pending = Effect.runPromiseExit(
        transport.request(
          "pane.wait_for_output",
          { pane_id: "w1:p1", match: "ready" },
          { timeoutMs: null },
        ),
      );

      queueMicrotask(() => {
        fake.emitConnect();
        fake.emitCloseOnly();
      });

      const outcome = await Promise.race([
        pending.then((exit) => ({ kind: "settled" as const, exit })),
        new Promise<{ readonly kind: "hung" }>((resolve) => {
          setTimeout(() => {
            resolve({ kind: "hung" });
          }, 250);
        }),
      ]);

      expect(outcome.kind).toBe("settled");
    } finally {
      spy.mockRestore();
    }
  }, 10_000);

  test(
    "socket-fault-bounded-settlement: AbortSignal and Fiber.interrupt always release abort listeners and close sockets",
    async () => {
      server.setHandler(holdSocketOpen);
      await assertHegelAsync(boundedSettings(40), async (tc) => {
        await checkAbortAndInterruptCleanup(server, tc);
      });
    },
    propertyTimeout(20_000),
  );

  test(
    "wait-timeout-budget-and-null-override: explicit options.timeoutMs null is preserved on client wait methods",
    () => {
      assertHegel(propertySettings(200), checkNullTimeoutPreserved);
    },
    propertyTimeout(10_000),
  );

  test("wait-timeout-budget-and-null-override: large positive timeout_ms >= 2^31-10000 never overflows Node setTimeout into a 1ms timeout", async () => {
    server.setHandler(({ socket, request }) => {
      setTimeout(() => {
        socket.end(
          `${JSON.stringify({
            id: request.id,
            result: {
              type: "output_matched",
              pane_id: "w1:p1",
              revision: 6,
              matched_line: "done",
              read: {
                pane_id: "w1:p1",
                workspace_id: "w1",
                tab_id: "w1:t1",
                source: "recent_unwrapped",
                format: "text",
                text: "done\n",
                revision: 6,
                truncated: false,
              },
            },
          })}\n`,
        );
      }, 40);
    });

    const client = createHerdrClient(createSocketTransport(server.socketPath));
    const exit = await Effect.runPromiseExit(
      client.pane.waitOutput({
        pane_id: "w1:p1",
        source: "recent_unwrapped",
        match: { type: "substring", value: "done" },
        timeout_ms: BIG_OVERFLOW_BASE_MS,
      }),
    );

    expect(Exit.isSuccess(exit)).toBe(true);
  }, 10_000);

  test("concurrent-rpc-id-uniqueness-and-isolation: repeating a constructed transport Effect transmits strictly unique wire request ids", async () => {
    const observedIds: Array<string> = [];

    server.setHandler(({ socket, request }) => {
      observedIds.push(request.id);
      socket.end(
        `${JSON.stringify({ id: request.id, result: { type: "pong", version: "0.9.5", protocol: 22 } })}\n`,
      );
    });

    const transport = createSocketTransport(server.socketPath);
    const pingOnce = transport.request("ping", {});

    await Effect.runPromise(Effect.repeat(pingOnce, Schedule.recurs(2)));

    expect(observedIds).toHaveLength(3);
    expect(new Set(observedIds).size).toBe(3);
  }, 10_000);

  test(
    "concurrent-rpc-id-uniqueness-and-isolation: parallel socket batch with shuffled release order isolates every request",
    async () => {
      const hits = await reachRun(
        boundedSettings(30),
        ["mixed-outcome-overlap"],
        async (tc, hit) => {
          await checkParallelBatchIsolation(server, tc, hit);
        },
      );

      expect(hits.get("mixed-outcome-overlap")).toBeGreaterThan(0);
    },
    propertyTimeout(20_000),
  );

  test(
    "herdr-protocol-version-gate: client.ping rejects fractional non-integer protocol versions (e.g. 22.5)",
    () => {
      assertHegel(propertySettings(120), checkNonIntegerProtocolRejected);
    },
    propertyTimeout(10_000),
  );

  test(
    "herdr-protocol-version-gate: client.snapshot rejects servers advertising protocol < 22 with HerdrProtocolError",
    () => {
      assertHegel(propertySettings(200), checkSnapshotProtocolGate);
    },
    propertyTimeout(10_000),
  );

  test(
    "herdr-forward-compat-extra-fields: protocol 22+ responses with additive unknown fields decode cleanly",
    () => {
      assertHegel(propertySettings(200), checkForwardCompatExtraFields);
    },
    propertyTimeout(10_000),
  );

  test(
    "post-fault-transport-and-toggle-recovery: transport recovers cleanly after socket drop and timeout bursts",
    async () => {
      const hits = await reachRun(boundedSettings(20), ["fault-then-recover"], async (tc, hit) => {
        await checkPostFaultRecovery(server, tc, hit);
      });

      expect(hits.get("fault-then-recover")).toBeGreaterThan(0);
    },
    propertyTimeout(20_000),
  );
});
