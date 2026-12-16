import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { join } from "node:path";
import { setImmediate as socketTurn } from "node:timers/promises";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.js";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.js";
import { mkdtempSocket } from "../../../test-support/socket-temp-dir.js";
import { GatewayClient } from "../adapter/client.js";
import type { EnsureGateway } from "../adapter/client.js";
import type { Connection, Reply, Request } from "../adapter/transport.js";
import { waitFor } from "../adapter/wait.js";
import { activationScreen } from "../onboarding/activation.js";
import type { ManagedSetup } from "../onboarding/managed.js";
import type { Outcome } from "../onboarding/menu/progress.js";
import type { Frame } from "../protocol/schema.js";
import { decodeFrame, encodeFrame, frameBodyLength } from "../protocol/wire.js";
import { wireDelivery } from "./inbox-session-fixture.js";

const peer = wireDelivery(0).to;

function registerReply(frame: Extract<Frame, { op: "register" }>, scope: string): Reply {
  return {
    v: 2,
    op: "result",
    rid: frame.rid,
    forOp: "register",
    outcome: { tag: "ok", value: { peer, scopeIds: [scope] } },
  };
}

function collect(socket: Socket, receive: (frame: Frame) => void) {
  let read = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    read = Buffer.concat([read, chunk]);
    while (read.length >= 4) {
      const length = frameBodyLength(read.subarray(0, 4)) + 4;
      if (read.length < length) {
        break;
      }
      receive(decodeFrame(read.subarray(0, length), "local-client"));
      read = read.subarray(length);
    }
  });
}

type Admission = { request: Extract<Frame, { op: "register" }>; socket: Socket };

async function loopback() {
  const root = await mkdtempSocket("pa-", { suffixBytes: "s".length });
  const path = join(root, "s");
  const sockets = new Set<Socket>();
  const frames: Array<Frame> = [];
  const admissions: Array<Admission> = [];
  const application = Promise.withResolvers<Frame>();
  const updates = new Map<number, PromiseWithResolvers<Admission>>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
    });
    collect(socket, (request) => {
      frames.push(request);
      if (request.op === "send") {
        application.resolve(request);
      }
      if (request.op === "register") {
        const item = { request, socket };
        updates.get(admissions.length)?.resolve(item);
        admissions.push(item);
      }
    });
  });
  const listen = async () =>
    new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
  const admission = async (index: number) => {
    const ready = admissions[index];
    if (ready !== undefined) {
      return ready;
    }
    const waiting = Promise.withResolvers<Admission>();
    updates.set(index, waiting);
    return waitFor(waiting.promise, performance.now() + 2000, new AbortController().signal);
  };
  const close = async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
    await rm(root, { recursive: true, force: true });
  };
  return { root, path, listen, close, frames, admission, application: application.promise };
}

function managedClient(socketPath: string, ensureGateway: EnsureGateway) {
  return new GatewayClient({
    config: {
      socketPath,
      machineId: peer.machineId,
      scopeIds: ["team", "other"],
      label: "Managed",
      policies: [],
    },
    peer,
    ensureGateway,
    incoming: () => {
      throw new Error("Unexpected incoming request");
    },
    statusChanged: () => undefined,
  });
}

function key(n: number) {
  return n.toString(16).padStart(64, "0");
}

function assertAdmission(admission: Admission, hash: string) {
  expect(admission.request).toMatchObject({
    sessionId: peer.sessionId,
    runtimeNonce: peer.runtimeNonce,
    expectedConfigSha256: hash,
  });
}

async function checkFences(tc: TestCase, hit: (label: string) => void) {
  const index = tc.draw(integers({ minValue: 1, maxValue: 10_000 }));
  const order = tc.draw(sampledFrom(["before successor ack", "after successor ack"]));
  const initialScope = tc.draw(sampledFrom(["team", "other"]));
  tc.note(JSON.stringify({ index, order, initialScope }));
  const hashes = [key(index), key(index + 1), key(index + 2)];
  const stale = Promise.withResolvers<{ gatewaySha256: string }>();
  let next = 0;
  const server = await loopback();
  const client = managedClient(server.path, async () => {
    const hash = hashes[next++];
    return next === 2 ? stale.promise : { gatewaySha256: hash };
  });
  try {
    await server.listen();
    const first = client.reconnect().catch((error: unknown) => error);
    const old = await server.admission(0);
    assertAdmission(old, key(index));
    const second = client.reconnect(undefined, true).catch((error: unknown) => error);
    const latest = client.reconnect(undefined, true);
    const current = await server.admission(1);
    assertAdmission(current, key(index + 2));
    await expect(first).resolves.toMatchObject({ code: "cancelled" });
    await expect(second).resolves.toMatchObject({ code: "cancelled" });
    expect(client.status()).toMatchObject({ connected: false, scopes: [] });
    hit("two fences");
    const expire = () => {
      old.socket.destroy();
      stale.resolve({ gatewaySha256: key(index + 1) });
    };
    if (order === "before successor ack") {
      expire();
      await socketTurn();
      assert.equal(client.status().connected, false);
    }
    current.socket.write(
      encodeFrame(registerReply(current.request, initialScope), "adapter-delivery"),
    );
    await latest;
    if (order === "after successor ack") {
      expire();
      await socketTurn();
    }
    expect(client.status()).toMatchObject({ connected: true, scopes: [initialScope] });
    expect(server.frames.map((frame) => frame.op)).toStrictEqual(["register", "register"]);
    expect(next).toBe(3);
    await assertQueuedAckFenced(client, initialScope, key(index));
    hit(order);
  } finally {
    client.close();
    await server.close();
  }
}

const registerClient = "register";

async function assertQueuedAckFenced(client: GatewayClient, scope: string, hash: string) {
  const ack = Promise.withResolvers<Reply>();
  const controller = new AbortController();
  const captured: Array<Request> = [];
  const transport: Connection = {
    request: async (request) => {
      captured.push(request);
      return ack.promise;
    },
    close: () => undefined,
    pendingCount: () => 0,
  };
  const completion = client[registerClient](transport, {
    expected: hash,
    deadline: performance.now() + 5000,
    signal: controller.signal,
    current: () => !controller.signal.aborted,
  });
  const [request] = captured;
  assert.equal(request?.op, "register");
  expect(request.expectedConfigSha256).toBe(hash);
  const oldScope = scope === "team" ? "other" : "team";
  ack.resolve(registerReply(request, oldScope));
  controller.abort();
  await expect(completion).rejects.toMatchObject({ code: "cancelled" });
  expect(client.status()).toMatchObject({ connected: true, scopes: [scope] });
}

const activationCases = ["cancelled", "stopped", "stopped and refused", "unconfirmed"] as const;
type Activation = (typeof activationCases)[number];

function savedSetup(
  server: Awaited<ReturnType<typeof loopback>>,
  hash: string,
  ledger: Array<string>,
): ManagedSetup {
  return {
    version: 1,
    get executable(): string {
      ledger.push("control");
      throw new Error("Synthetic unconfirmed restart");
    },
    adapterSha256: hash,
    executableSha256: hash,
    gatewaySha256: hash,
    gatewayPath: join(server.root, "saved.json"),
    socketPath: server.path,
  };
}

async function reviewActivation(
  setup: ManagedSetup,
  kind: Activation,
  ledger: Array<string>,
  reconnect: (fresh?: boolean) => Promise<void>,
) {
  const work = Promise.withResolvers<Outcome>();
  const screen = activationScreen(
    setup,
    (_title, _planned, run) => {
      void run((step) => {
        ledger.push(step);
      }).then(work.resolve, work.reject);
    },
    reconnect,
  );
  assert.equal(screen.kind, "list");
  const consent = screen.rows().find((row) => row.id === "apply")?.activation;
  assert.equal(consent?.kind, "consent");
  expect(ledger).toStrictEqual([]);
  if (kind === "cancelled") {
    return undefined;
  }
  consent.run();
  return waitFor(work.promise, performance.now() + 3000, new AbortController().signal);
}

async function recoverWithoutReplay(
  server: Awaited<ReturnType<typeof loopback>>,
  client: GatewayClient,
  index: number,
  hash: string,
  fresh: boolean,
) {
  const pending = client.reconnect(undefined, fresh);
  const request = await server.admission(index);
  assertAdmission(request, hash);
  request.socket.write(encodeFrame(registerReply(request.request, "team"), "adapter-delivery"));
  await pending;
}

async function checkActivation(
  tc: TestCase,
  hit: (label: Activation | "unconfirmed then re-registered") => void,
) {
  const kind = tc.draw(sampledFrom(activationCases));
  const hash = key(tc.draw(integers({ minValue: 1, maxValue: 10_000 })));
  const refuse = kind === "stopped and refused" || (kind === "unconfirmed" && tc.draw(booleans()));
  tc.note(JSON.stringify({ kind, hash, refuse }));
  const server = await loopback();
  const ledger: Array<string> = [];
  const client = managedClient(server.path, async () => ({ gatewaySha256: hash }));
  const live = kind === "unconfirmed";
  try {
    if (live) {
      await server.listen();
      await recoverWithoutReplay(server, client, 0, hash, false);
      await assertUncertainSend(server, client);
    }
    const outcome = await reviewActivation(
      savedSetup(server, hash, ledger),
      kind,
      ledger,
      async (fresh) => {
        ledger.push(`reconnect:${String(fresh)}`);
        if (!live) {
          await server.listen();
        }
        if (refuse) {
          throw new Error("Registration did not complete");
        }
        await recoverWithoutReplay(server, client, Number(live), hash, fresh === true);
      },
    );
    assertActivation(kind, refuse, outcome, ledger);
    if (kind !== "cancelled") {
      await recoverAfterActivation(server, client, Number(live) + Number(!refuse), hash, live);
    }
    hit(kind);
    if (live && !refuse) {
      hit("unconfirmed then re-registered");
    }
  } finally {
    client.close();
    await server.close();
  }
}

async function recoverAfterActivation(
  server: Awaited<ReturnType<typeof loopback>>,
  client: GatewayClient,
  registered: number,
  hash: string,
  live: boolean,
) {
  if (registered === 0) {
    await recoverWithoutReplay(server, client, 0, hash, false);
  } else {
    await client.recoverForTool();
  }
  const operations = live
    ? ["register", "send", ...Array.from({ length: registered - 1 }, () => "register")]
    : ["register"];
  expect(server.frames.map((frame) => frame.op)).toStrictEqual(operations);
  expect(client.status()).toMatchObject({ connected: true, scopes: ["team"] });
}

async function assertUncertainSend(
  server: Awaited<ReturnType<typeof loopback>>,
  client: GatewayClient,
) {
  const controller = new AbortController();
  const { from, message } = wireDelivery(73);
  const outcome = client.send(from, "team", message, controller.signal);
  const written = await waitFor(server.application, performance.now() + 2000, controller.signal);
  expect(written).toMatchObject({ op: "send", message });
  controller.abort();
  await expect(outcome).resolves.toMatchObject({
    tag: "unknown",
    messageId: message.id,
    code: "cancelled",
  });
}

function assertActivation(
  kind: Activation,
  refuse: boolean,
  outcome: Outcome | undefined,
  ledger: ReadonlyArray<string>,
) {
  if (kind === "cancelled") {
    expect(outcome).toBeUndefined();
    expect(ledger).toStrictEqual([]);
    return;
  }
  const live = kind === "unconfirmed";
  expect(outcome).toMatchObject({ ok: !live && !refuse });
  expect(ledger).toStrictEqual([
    "Restarting the gateway once",
    ...(live ? ["control"] : []),
    "Reconnecting this Pi",
    "reconnect:true",
  ]);
}

describe("managed adapter recovery", () => {
  test(
    "two fresh fences keep each managed admission bound to its own snapshot",
    { timeout: propertyTimeout(5000) },
    async () => {
      const reached = await reachRun(
        propertySettings(),
        ["two fences", "before successor ack", "after successor ack"],
        checkFences,
      );
      expect(reached.size).toBe(3);
    },
  );
  test(
    "only reviewed activation tries restart once and an unconfirmed control never reports success",
    { timeout: propertyTimeout(5000) },
    async () => {
      const reached = await reachRun(
        propertySettings(),
        [...activationCases, "unconfirmed then re-registered"],
        checkActivation,
      );
      expect(reached.size).toBe(activationCases.length + 1);
    },
  );
});
