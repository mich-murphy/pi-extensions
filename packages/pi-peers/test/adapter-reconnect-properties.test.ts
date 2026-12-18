import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, Socket } from "node:net";
import { join } from "node:path";
import { setImmediate as socketTurn } from "node:timers/promises";
import type { TestCase } from "@hegeldev/hegel";
import { fromRegex, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.js";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.js";
import { mkdtempSocket } from "../../../test-support/socket-temp-dir.js";
import { GatewayClient } from "../adapter/client.js";
import type { EnsureGateway } from "../adapter/client.js";
import type { Connection, Reply, Request } from "../adapter/transport.js";
import { connectTransport, ConnectionFailureError, freshId } from "../adapter/transport.js";
import { waitFor } from "../adapter/wait.js";
import { activationScreen } from "../onboarding/activation.js";
import { setupPaths } from "../onboarding/backend.js";
import { digest } from "../onboarding/files.js";
import { requestManagedRestart } from "../onboarding/managed.js";
import type { ManagedSetup } from "../onboarding/managed.js";
import type { Outcome } from "../onboarding/menu/progress.js";
import type { GatewayControl } from "../onboarding/route.js";
import type { Frame } from "../protocol/schema.js";
import { decodeFrame, encodeFrame, frameBodyLength } from "../protocol/wire.js";
import { wireDelivery } from "./inbox-session-fixture.js";
import { nativePropertySettings } from "./native-property-settings.js";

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
  const stop = async () => {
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
  };
  const close = async () => {
    await stop();
    await rm(root, { recursive: true, force: true });
  };
  return { root, path, listen, stop, close, frames, admission, application: application.promise };
}

function managedClient(
  socketPath: string,
  ensureGateway: EnsureGateway,
  statusChanged: () => void = () => undefined,
  delay?: ConstructorParameters<typeof GatewayClient>[0]["delay"],
): GatewayClient {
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
    statusChanged,
    delay,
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
    isOpen: () => true,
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

const activationCases = [
  "cancelled",
  "stopped",
  "live",
  "live and refused",
  "changed",
  "unconfirmed",
] as const;
type Activation = (typeof activationCases)[number];

async function savedSetup(
  server: Awaited<ReturnType<typeof loopback>>,
  padding: number,
  hold = true,
) {
  const agentDir = join(server.root, "agent");
  const paths = setupPaths(agentDir);
  const executable = join(server.root, "gateway");
  const calls = join(server.root, "calls");
  const lockScript = [
    "#!/bin/sh",
    `printf '%s\\n' "$1" >> ${JSON.stringify(calls)}`,
    `if [ "$1" != --setup-lock ]; then exit 1; fi`,
    `echo '{"version":1,"state":"locked"}'`,
    hold ? "while IFS= read -r line; do :; done" : "exit 0",
    "",
  ].join("\n");
  const gateway = {
    socketPath: server.path,
    machineId: peer.machineId,
    scopeIds: ["team"],
    policies: [],
  };
  const bytes = `${JSON.stringify(gateway)}${" ".repeat(padding)}`;
  const adapter = JSON.stringify({ ...gateway, label: "Managed" });
  const setup: ManagedSetup = {
    version: 1,
    executable,
    executableSha256: digest(lockScript),
    adapterSha256: digest(adapter),
    gatewaySha256: digest(bytes),
    gatewayPath: paths.gateway,
    socketPath: server.path,
  };
  await mkdir(paths.directory, { mode: 0o700, recursive: true });
  await Promise.all([
    writeFile(paths.gateway, bytes, { mode: 0o600 }),
    writeFile(paths.adapter, adapter, { mode: 0o600 }),
    writeFile(paths.metadata, JSON.stringify(setup), { mode: 0o600 }),
    writeFile(executable, lockScript, { mode: 0o500 }),
    writeFile(calls, "", { mode: 0o600 }),
  ]);
  return { agentDir, setup, calls, bytes };
}

async function reviewActivation(
  { agentDir, setup }: Awaited<ReturnType<typeof savedSetup>>,
  kind: Activation,
  ledger: Array<string>,
  reconnect: (fresh?: boolean) => Promise<void>,
  override?: GatewayControl,
) {
  const work = Promise.withResolvers<Outcome>();
  const screen = activationScreen(
    {
      agentDir,
      setup,
      reconnect,
      control: override ?? {
        running: () => ({
          machineId: peer.machineId,
          gatewaySha256: kind === "unconfirmed" ? undefined : setup.gatewaySha256,
        }),
        restart: async () => {
          ledger.push("control");

          return "uncertain";
        },
      },
    },
    (_title, _planned, run) => {
      void run((step) => {
        ledger.push(step);
      }).then(work.resolve, work.reject);
    },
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

async function checkActivation(tc: TestCase, hit: (label: Activation) => void) {
  const kind = tc.draw(sampledFrom(activationCases));
  const padding = tc.draw(integers({ minValue: 1, maxValue: 10_000 }));
  const server = await loopback();
  const fixture = await savedSetup(server, padding);
  const hash = fixture.setup.gatewaySha256;
  const ledger: Array<string> = [];
  let disconnect: (() => void) | undefined;
  const client = managedClient(
    server.path,
    async () => ({ gatewaySha256: hash }),
    () => {
      if (!client.status().connected) {
        disconnect?.();
      }
    },
  );
  const live = kind === "live" || kind === "live and refused" || kind === "unconfirmed";
  try {
    if (live) {
      await server.listen();
      await recoverWithoutReplay(server, client, 0, hash, false);
      await assertUncertainSend(server, client);
    }
    if (kind === "changed") {
      await writeFile(fixture.setup.gatewayPath, `${fixture.bytes} `);
    }
    const outcome = await reviewActivation(fixture, kind, ledger, async (fresh) => {
      ledger.push(`reconnect:${String(fresh)}`);
      if (kind === "live and refused") {
        throw new Error("Registration did not complete");
      }
      if (!live) {
        await server.listen();
      }
      await recoverWithoutReplay(server, client, Number(live), hash, fresh === true);
    });
    assertActivation(kind, outcome, ledger);
    if (kind === "unconfirmed") {
      const connected = await server.admission(1);
      const dropped = Promise.withResolvers<undefined>();
      disconnect = () => {
        dropped.resolve(undefined);
      };
      connected.socket.destroy();
      await waitFor(dropped.promise, performance.now() + 2000, new AbortController().signal);
      await recoverWithoutReplay(server, client, 2, hash, false);
    }
    await expect(readFile(fixture.calls, "utf8")).resolves.toBe(
      kind === "cancelled" ? "" : "--setup-lock\n",
    );
    expect(server.frames.map((frame) => frame.op)).toStrictEqual(activationFrames(kind));
    hit(kind);
  } finally {
    client.close();
    await server.close();
  }
}

function activationFrames(kind: Activation): Array<string> {
  switch (kind) {
    case "stopped": {
      return ["register"];
    }
    case "live": {
      return ["register", "send", "register"];
    }
    case "unconfirmed": {
      return ["register", "send", "register", "register"];
    }
    case "live and refused": {
      return ["register", "send"];
    }
    case "cancelled":
    case "changed": {
      return [];
    }
  }
  throw new Error("Unknown activation case");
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
  outcome: Outcome | undefined,
  ledger: ReadonlyArray<string>,
) {
  if (kind === "cancelled") {
    expect(outcome).toBeUndefined();
    expect(ledger).toStrictEqual([]);
    return;
  }
  const connected: ReadonlyArray<Activation> = ["stopped", "live", "unconfirmed"];
  expect(outcome?.ok).toBe(connected.includes(kind));
  if (kind === "unconfirmed") {
    expect([outcome?.next, ...(outcome?.technical ?? [])].join(" ")).toContain(
      "Connected to the saved settings; the restart was not confirmed. No second request was sent.",
    );
  }
  expect(ledger).toStrictEqual([
    "Checking whether to restart the gateway",
    ...(kind === "unconfirmed" ? ["control"] : []),
    ...(kind === "changed" ? [] : ["Connecting to the saved configuration", "reconnect:true"]),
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
    "reviewed activation never replays messages or unconfirmed control",
    { timeout: propertyTimeout(60_000) },
    async () => {
      const reached = await reachRun(nativePropertySettings(10), activationCases, checkActivation);
      expect(reached.size).toBe(activationCases.length);
    },
  );
});

const boundaryIds = ["one character", "32 characters"] as const;
type BoundaryId = (typeof boundaryIds)[number];

function differentMachine(tc: TestCase, boundary: BoundaryId): string {
  return boundary === "one character"
    ? tc.draw(fromRegex("[a-z]"))
    : tc.draw(fromRegex("r[a-z0-9-]{31}"));
}

async function refusalAfterRebind(tc: TestCase, hit: (label: BoundaryId) => void) {
  const boundary = tc.draw(sampledFrom(boundaryIds));
  const other = differentMachine(tc, boundary);
  const padding = tc.draw(integers({ minValue: 1, maxValue: 32 }));
  const server = await loopback();
  try {
    await server.listen();
    const fixture = await savedSetup(server, padding);
    let running = peer.machineId;
    const requests: Array<string> = [];
    const outcome = await reviewActivation(
      fixture,
      "unconfirmed",
      [],
      async () => {
        throw new Error("Admitted generation changed");
      },
      {
        running: () => ({ machineId: running, gatewaySha256: undefined }),
        restart: async () => {
          await server.stop();
          await server.listen();
          running = other;
          requests.push(peer.machineId);

          return "uncertain";
        },
      },
    );
    expect(requests).toStrictEqual([peer.machineId]);
    expect(outcome?.next).toContain(
      `Running machine ID: unknown; saved machine ID: ${peer.machineId}`,
    );
    expect(outcome?.next).toContain("Close all Pi sessions using this socket");
    expect(outcome?.next).not.toContain("No restart was sent");
    const client = managedClient(server.path, async () => ({
      gatewaySha256: fixture.setup.gatewaySha256,
    }));
    try {
      await recoverWithoutReplay(server, client, 0, fixture.setup.gatewaySha256, false);
    } finally {
      client.close();
    }
    expect(server.frames.map((frame) => frame.op)).toStrictEqual(["register"]);
    hit(boundary);
  } finally {
    await server.close();
  }
}

const missingWitnesses = ["different", "unknown"] as const;
const witnessCases = missingWitnesses.flatMap((witness) =>
  boundaryIds.map((boundary) => ({ witness, boundary, label: `${witness}/${boundary}` })),
);
const witnessCoverage = witnessCases.map(({ label }) => label);

async function noUnsafeDispatch(tc: TestCase, hit: (label: string) => void) {
  const { boundary, witness, label } = tc.draw(sampledFrom(witnessCases));
  const other = differentMachine(tc, boundary);
  const server = await loopback();
  try {
    await server.listen();
    const fixture = await savedSetup(server, 1);
    const restart = vi.fn<GatewayControl["restart"]>(async () => "acknowledged");
    const reconnect = vi.fn<() => Promise<void>>(async () => {
      const client = managedClient(server.path, async () => ({
        gatewaySha256: fixture.setup.gatewaySha256,
      }));
      const pending = client.reconnect();
      try {
        await server.admission(0);
        await waitFor(pending, performance.now() + 15, new AbortController().signal);
      } finally {
        client.close();
        await pending.catch(() => undefined);
      }
    });
    const running =
      witness === "different" ? { machineId: other, gatewaySha256: undefined } : undefined;
    const outcome = await reviewActivation(fixture, "unconfirmed", [], reconnect, {
      running: () => running,
      restart,
    });
    expect(restart).not.toHaveBeenCalled();
    expect(reconnect).toHaveBeenCalledTimes(Number(witness === "unknown"));
    expect(server.frames.map((frame) => frame.op)).toStrictEqual(
      witness === "unknown" ? ["register"] : [],
    );
    expect(outcome?.next).toContain(
      `Running machine ID: ${running?.machineId ?? "unknown"}; saved machine ID: ${peer.machineId}`,
    );
    hit(label);
  } finally {
    await server.close();
  }
}

describe("reviewed control outcomes", () => {
  test(
    "an uncertain control after a rebind makes no unverified identity claim or replay",
    { timeout: propertyTimeout(30_000, 50) },
    async () => {
      await reachRun(nativePropertySettings(7), boundaryIds, refusalAfterRebind);
    },
  );

  test(
    "a different or unknown witness sends zero restart frames",
    { timeout: propertyTimeout(45_000, 50) },
    async () => {
      await reachRun(nativePropertySettings(10), witnessCoverage, noUnsafeDispatch);
    },
  );

  test("a refused socket probe does not claim the gateway was absent", async () => {
    const server = await loopback();
    try {
      await server.listen();
      const stale = join(server.root, "stale");
      await rename(server.path, stale);
      await server.stop();
      await rename(stale, server.path);
      const fixture = await savedSetup(server, 1);
      const ledger: Array<string> = [];
      const outcome = await reviewActivation(
        fixture,
        "unconfirmed",
        ledger,
        async () => {
          throw new Error("No guarded registration");
        },
        {
          running: () => undefined,
          restart: async () => {
            ledger.push("control");
            return "uncertain";
          },
        },
      );
      expect(ledger).not.toContain("control");
      expect(outcome?.next).toContain(
        `Running machine ID: unknown; saved machine ID: ${peer.machineId}`,
      );
    } finally {
      await server.close();
    }
  });

  test("the real restart helper receives the committed gateway path", async () => {
    const server = await loopback();
    try {
      await server.listen();
      const fixture = await savedSetup(server, 1);
      const script = await readFile(fixture.setup.executable, "utf8");
      const recorded = script.replace(
        'if [ "$1" != --setup-lock ]; then exit 1; fi',
        `if [ "$1" = --request-restart ]; then
  printf '%s\\n' "$2" >> ${JSON.stringify(fixture.calls)}
  echo '{"version":1,"state":"restart-requested"}'
  exit 0
fi`,
      );
      const setup = { ...fixture.setup, executableSha256: digest(recorded) };
      await chmod(setup.executable, 0o700);
      await writeFile(setup.executable, recorded);
      await chmod(setup.executable, 0o500);
      await writeFile(setupPaths(fixture.agentDir).metadata, JSON.stringify(setup));
      await reviewActivation({ ...fixture, setup }, "unconfirmed", [], async () => undefined, {
        running: () => ({ machineId: peer.machineId, gatewaySha256: undefined }),
        restart: requestManagedRestart,
      });
      const calls = await readFile(fixture.calls, "utf8");
      expect(calls.trim().split("\n")).toStrictEqual([
        "--setup-lock",
        "--request-restart",
        setup.gatewayPath,
      ]);
    } finally {
      await server.close();
    }
  });

  test("a refused control cannot name a cached running identity", async () => {
    const server = await loopback();
    try {
      await server.listen();
      const fixture = await savedSetup(server, 1);
      const running = () => ({ machineId: peer.machineId, gatewaySha256: undefined });
      const outcome = await reviewActivation(
        fixture,
        "unconfirmed",
        [],
        async () => {
          throw new Error("replacement did not admit this Pi");
        },
        { running, restart: async () => "uncertain" },
      );
      expect(outcome?.next).toContain(
        `Running machine ID: unknown; saved machine ID: ${peer.machineId}`,
      );
      expect(outcome?.next).toContain("No second request was sent.");
    } finally {
      await server.close();
    }
  });

  test("verified reconnect does not claim why a restart lacked confirmation", async () => {
    const server = await loopback();
    try {
      await server.listen();
      const fixture = await savedSetup(server, 1);
      const outcome = await reviewActivation(fixture, "unconfirmed", [], async () => undefined);
      expect(outcome?.technical).toContain(
        "Connected to the saved settings; the restart was not confirmed. No second request was sent.",
      );
    } finally {
      await server.close();
    }
  });

  test("the restart checks the committed bytes just before sending control", async () => {
    const server = await loopback();
    try {
      await server.listen();
      const fixture = await savedSetup(server, 1);
      const restart = vi.fn<GatewayControl["restart"]>(async () => "acknowledged");
      const reconnect = vi.fn<() => Promise<void>>(async () => undefined);
      const outcome = await reviewActivation(fixture, "unconfirmed", [], reconnect, {
        running: () => {
          writeFileSync(fixture.setup.gatewayPath, `${fixture.bytes} `);

          return { machineId: peer.machineId, gatewaySha256: undefined };
        },
        restart,
      });
      expect(restart).not.toHaveBeenCalled();
      expect(reconnect).not.toHaveBeenCalled();
      expect(outcome?.headline).toContain("the saved settings changed");
    } finally {
      await server.close();
    }
  });

  test("the reviewed restart is refused if the setup lock holder exits after ready", async () => {
    const server = await loopback();
    try {
      await server.listen();
      const fixture = await savedSetup(server, 1, false);
      const ledger: Array<string> = [];
      const outcome = await reviewActivation(fixture, "unconfirmed", ledger, async () => {
        ledger.push("registered");
      });
      expect(ledger).not.toContain("control");
      expect(ledger).not.toContain("registered");
      expect([outcome?.headline, outcome?.next].join(" ")).toContain("setup lock was lost");
    } finally {
      await server.close();
    }
  });
});

const backoffCallers = ["send", "request", "fresh reconnect"] as const;
type BackoffCaller = (typeof backoffCallers)[number];

async function duringBackoff(client: GatewayClient, kind: BackoffCaller, signal: AbortSignal) {
  if (kind === "fresh reconnect") {
    return client.reconnect(signal, true);
  }
  if (kind === "request") {
    return client.request(
      { v: 2, op: "discover", rid: freshId(), scopeIds: ["team"], watch: false },
      signal,
    );
  }
  const { from, message } = wireDelivery(29);
  return client.send(from, "team", message, signal);
}

async function keepsReviewedAdmission(tc: TestCase, hit: (label: BackoffCaller) => void) {
  const kind = tc.draw(sampledFrom(backoffCallers));
  const nonce = tc.draw(integers({ minValue: 1, maxValue: 10_000 }));
  const server = await loopback();
  const sleeping = Promise.withResolvers<undefined>();
  const retry = Promise.withResolvers<undefined>();
  const other = new AbortController();
  let attempts = 0;
  const client = managedClient(
    server.path,
    async () => {
      if (attempts++ === 0) {
        throw new ConnectionFailureError("unavailable", false);
      }
      return { gatewaySha256: key(nonce + 1) };
    },
    undefined,
    async () => {
      sleeping.resolve(undefined);
      await retry.promise;
    },
  );
  try {
    await server.listen();
    const reviewed = client.reconnect(undefined, true, key(nonce)).catch((error: unknown) => error);
    await sleeping.promise;
    const contender = duringBackoff(client, kind, other.signal).catch((error: unknown) => error);
    await socketTurn();
    retry.resolve(undefined);
    const registered = await server.admission(0);
    assertAdmission(registered, key(nonce));
    registered.socket.write(
      encodeFrame(registerReply(registered.request, "team"), "adapter-delivery"),
    );
    await expect(reviewed).resolves.toBeUndefined();
    other.abort();
    await contender;
    expect(server.frames.filter(({ op }) => op === "register")).toStrictEqual([registered.request]);
    hit(kind);
  } finally {
    retry.resolve(undefined);
    other.abort();
    client.close();
    await server.close();
  }
}

async function registerSocket(
  client: GatewayClient,
  server: Awaited<ReturnType<typeof loopback>>,
  disconnected: Parameters<typeof connectTransport>[0]["disconnected"] = () => undefined,
): Promise<Socket> {
  const socket = new Socket({ allowHalfOpen: true });
  const deadline = performance.now() + 2000;
  const transport = await connectTransport(
    {
      socketPath: server.path,
      deadline,
      disconnected,
      incoming: () => {
        throw new Error("Unexpected request");
      },
      event: () => undefined,
      validateReply: () => undefined,
    },
    (path) => socket.connect(path),
  );
  const signal = new AbortController().signal;
  const pending = client[registerClient](transport, {
    expected: undefined,
    deadline,
    signal,
    current: () => !signal.aborted,
  });
  const admission = await server.admission(0);
  admission.socket.write(encodeFrame(registerReply(admission.request, "team"), "adapter-delivery"));
  await pending;
  return socket;
}

function dispatchWitnessAfterEnd(client: GatewayClient, socket: Socket) {
  for (const listener of socket.listeners("end")) {
    socket.off("end", listener);
  }
  let ending = false;
  return () => {
    const stillOpen = client.connectionWitness();
    if (!ending) {
      ending = true;
      socket.push(null);
    }
    return stillOpen === undefined
      ? undefined
      : {
          machineId: peer.machineId,
          gatewaySha256: undefined,
          stillOpen,
        };
  };
}

const changingWitnesses = [
  "closed",
  "different",
  "same-name replacement",
  "socket ended before close",
  "unchanged",
] as const;

async function rechecksWitness(
  tc: TestCase,
  hit: (label: (typeof changingWitnesses)[number]) => void,
) {
  const change = tc.draw(sampledFrom(changingWitnesses));
  const other = tc.draw(fromRegex("r[a-z0-9-]{0,31}"));
  const padding = tc.draw(integers({ minValue: 1, maxValue: 32 }));
  const server = await loopback();
  const client = managedClient(server.path, async () => ({ gatewaySha256: key(1) }));
  let open = true;
  const before = { machineId: peer.machineId, gatewaySha256: undefined, stillOpen: () => open };
  let running: ReturnType<NonNullable<GatewayControl["running"]>> = before;
  try {
    await server.listen();
    const fixture = await savedSetup(server, padding);
    const socket =
      change === "socket ended before close" ? await registerSocket(client, server) : undefined;
    const restart = vi.fn<GatewayControl["restart"]>(async () => "acknowledged");
    const outcome = await reviewActivation(fixture, "unconfirmed", [], async () => undefined, {
      running:
        socket === undefined
          ? () => {
              queueMicrotask(() => {
                if (change === "closed") {
                  running = undefined;
                } else if (change === "different") {
                  running = { ...before, machineId: other };
                } else if (change === "same-name replacement") {
                  open = false;
                  running = { ...before, stillOpen: () => true };
                }
              });
              return running;
            }
          : dispatchWitnessAfterEnd(client, socket),
      restart,
    });
    assert(socket === undefined || (socket.readableEnded && !socket.destroyed));
    expect(restart).toHaveBeenCalledTimes(Number(change === "unchanged"));
    expect(
      outcome?.next?.includes(`Running machine ID: unknown; saved machine ID: ${peer.machineId}`),
    ).toBe(change !== "unchanged");
    hit(change);
  } finally {
    client.close();
    await server.close();
  }
}

describe("final dispatch and guarded backoff", () => {
  test(
    "a contender during guarded backoff cannot register the saved but unreviewed hash",
    async () => {
      await reachRun(propertySettings(18), backoffCallers, keepsReviewedAdmission);
    },
    propertyTimeout(5000),
  );

  test("transport reports EOF before a half-open socket emits close", async () => {
    const server = await loopback();
    const client = managedClient(server.path, async () => ({ gatewaySha256: key(1) }));
    const disconnected = vi.fn<(code: ConnectionFailureError["code"]) => void>();
    try {
      await server.listen();
      const socket = await registerSocket(client, server, disconnected);
      const ended = once(socket, "end");
      const close = vi.fn<() => void>();
      socket.once("close", close);
      const admission = await server.admission(0);
      admission.socket.end();
      await ended;
      expect(close).not.toHaveBeenCalled();
      expect(disconnected.mock.calls).toStrictEqual([["unavailable"]]);
    } finally {
      client.close();
      await server.close();
    }
  });

  test(
    "dispatch requires the live machine witness again after hashing the committed file",
    async () => {
      await reachRun(nativePropertySettings(12), changingWitnesses, rechecksWitness);
    },
    propertyTimeout(20_000, 100),
  );
});
