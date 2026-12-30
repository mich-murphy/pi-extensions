import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { lstat, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import type { EnsureGateway } from "../adapter/client.js";
import { activationScreen } from "../onboarding/activation.js";
import { MenuModel } from "../onboarding/menu/model.js";
import type { Outcome } from "../onboarding/menu/progress.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import type { LiveGateway, Restart, RunningGateway } from "../onboarding/route.js";
import { gatewayStub, sandbox, seedManaged } from "./onboarding/support.js";
import { adapterSession } from "./support/adapter-session.js";
import { testClock } from "./support/clock.js";
import { message, peer, remotePeer } from "./support/frames.js";
import { journal } from "./support/journal.js";
import { memoryTransport } from "./support/memory-transport.js";
import { wirePeer } from "./support/unix-gateway.js";

const check = "Checking whether to restart the gateway";
const connect = "Connecting to the saved configuration";
const waitAdvice =
  "Close all Pi sessions using this socket, including this one, then reopen Pi, or choose Activate saved configuration once the new gateway is running. If you started the gateway by hand, stop it in its terminal first.";
const notSent = "No restart was sent.";
const uncertain = "The running gateway did not confirm the request. No second request was sent.";
const verifiedAfterUncertain =
  "Connected to the saved settings; the restart was not confirmed. No second request was sent.";
const versionUnknown = "The running gateway version could not be verified.";
const oldHash = "d".repeat(64);
const id = "00000000000000000000000000000001";
const nonce = "a".repeat(32);
const longName = `r${"9".repeat(31)}`;

function observe<T extends Promise<unknown>>(work: T) {
  void work.catch(() => undefined);
  return { done: work };
}

function pendingReport(running: string, restart = notSent): Outcome {
  return {
    ok: false,
    headline: "! Settings saved but not active yet",
    facts: [],
    next: `Running machine ID: ${running}; saved machine ID: local. ${restart} ${waitAdvice}`,
    technical: [],
  };
}

function successReport(detail = notSent, next = "This Pi is connected."): Outcome {
  return {
    ok: true,
    headline: "✓ Saved configuration activated",
    facts: [],
    next: `${next} ${versionUnknown}`,
    technical: [
      detail,
      "Guarded local registration succeeded; no application requests were replayed.",
    ],
  };
}

const changedReport: Outcome = {
  ok: false,
  headline: "✗ Activation failed: the saved settings changed",
  facts: [],
  next: "Open /peers again to review them.",
  technical: [],
};

async function fixture(padding: number) {
  const box = await sandbox();
  const stub = await gatewayStub(box);
  const socketPath = join(box.root, "s");
  const seed = await seedManaged(box, stub.executable, {
    plan: localPlan(defaultChoices("local"), socketPath),
  });
  const bytes = (await readFile(seed.paths.gateway, "utf8")) + " ".repeat(padding);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const setup = { ...seed.setup, gatewaySha256: hash };
  await Promise.all([
    writeFile(seed.paths.gateway, bytes),
    writeFile(seed.paths.metadata, JSON.stringify(setup)),
  ]);
  const clock = testClock();
  const trace = journal<string>();
  const delays = journal<number>();
  const ensure = vi.fn<EnsureGateway>().mockResolvedValue({ gatewaySha256: hash });
  const host = adapterSession({
    config: seed.config,
    peer: peer({ machineId: "local" }),
    ensureGateway: ensure,
    delay: async (ms, signal) => {
      delays.record(ms);
      return clock.delay(ms, signal);
    },
  });
  const listen = async (path = socketPath) =>
    wirePeer(box, path, ({ frame }) => {
      trace.record(frame.op);
    });
  const controls = vi.fn<Restart>().mockResolvedValue("acknowledged");
  const observations = vi.fn<RunningGateway>();
  const finished = Promise.withResolvers<Outcome>();
  const lockLaunch = [["--setup-lock", seed.paths.lock]];
  let locked = false;
  const recordLock = () => {
    expect(stub.calls()).toStrictEqual(lockLaunch);
    if (!locked) {
      locked = true;
      trace.record("lock");
    }
  };
  const expectNoLock = () => {
    expect(stub.calls()).toStrictEqual([]);
  };
  const atStep = new Map<string, () => void>([
    [check, expectNoLock],
    [connect, recordLock],
  ]);
  const target = vi
    .fn<() => Promise<void>>()
    .mockImplementation(async () => host.session.reconnect(true, hash));
  const screen = activationScreen(
    {
      agentDir: box.agentDir,
      setup,
      control: {
        running: (path) => {
          recordLock();
          trace.record("observe");
          expect(path).toBe(socketPath);
          return observations(path);
        },
        restart: async (reviewed, signal) => {
          expect(stub.calls()).toStrictEqual(lockLaunch);
          expect(reviewed).toStrictEqual(setup);
          expect(signal.aborted).toBe(false);
          trace.record("control");
          return controls(reviewed, signal);
        },
      },
      reconnect: async (fresh, reviewed) => {
        expect(fresh).toBe(true);
        expect(reviewed).toStrictEqual({ config: seed.config, setup });
        const previousControl = controls.mock.calls.at(-1);
        expect(previousControl?.[1].aborted ?? true).toBe(true);
        trace.record("reconnect:true");
        await target();
        return undefined;
      },
    },
    (title, steps, run) => {
      expect(title).toBe("Activating");
      expect(steps).toStrictEqual([check, connect]);
      void run((step) => {
        atStep.get(step)?.();
        trace.record(step);
      }).then(finished.resolve, finished.reject);
    },
  );
  const model = new MenuModel(screen, {
    consented: (action) => {
      trace.record(action);
    },
  });
  const openReview = () => {
    assert(screen.kind === "list");
    expect(screen.rows().find(({ id: rowId }) => rowId === "apply")?.activation.kind).toBe(
      "consent",
    );
    model.activate("review");
    expect(model.title()).toBe("Activate › Details");
    model.back();
    expect(stub.calls()).toStrictEqual([]);
    expect(controls).not.toHaveBeenCalled();
    expect(observations).not.toHaveBeenCalled();
    expect(target).not.toHaveBeenCalled();
  };
  const apply = () => {
    openReview();
    model.activate("apply");
    return { done: finished.promise };
  };
  return {
    ...host,
    apply,
    bytes,
    clock,
    controls,
    delays,
    ensure,
    hash,
    listen,
    lockLaunch,
    model,
    observations,
    openReview,
    setup,
    socketPath,
    stub,
    target,
    trace,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Gateway = Awaited<ReturnType<Fixture["listen"]>>;
type Registration = Awaited<ReturnType<Gateway["registration"]>>;

function expectRegister(reg: Registration, digest: string | undefined) {
  expect(reg.frame.rid).toMatch(/^[0-9a-f]{32}$/u);
  expect(reg.frame).toStrictEqual({
    v: 2,
    op: "register",
    rid: reg.frame.rid,
    sessionId: "me",
    runtimeNonce: nonce,
    scopeIds: ["local"],
    label: "local",
    ...(digest === undefined ? null : { expectedConfigSha256: digest }),
  });
}

function accept(reg: Registration, machineId = "local") {
  reg.reply({
    tag: "ok",
    value: { peer: { machineId, sessionId: "me", runtimeNonce: nonce }, scopeIds: ["local"] },
  });
}

async function holdLiveSend(f: Fixture, gateway: Gateway, digest: string) {
  f.ensure.mockResolvedValueOnce({ gatewaySha256: digest });
  const opening = observe(f.session.reconnect()).done;
  const initial = await gateway.registration(0);
  expectRegister(initial, digest);
  accept(initial);
  await opening;
  f.observations.mockImplementation(() => {
    const stillOpen = f.session.client.connectionWitness();
    assert(stillOpen);
    return {
      machineId: "local",
      gatewaySha256: f.session.client.registeredConfigSha256(),
      stillOpen,
    };
  });
  const sending = observe(f.session.send(remotePeer(), "local", message())).done;
  const written = await gateway.frame(1);
  expect(written.frame).toStrictEqual({
    v: 2,
    op: "send",
    rid: written.frame.rid,
    to: { machineId: "beta", sessionId: "them", runtimeNonce: "b".repeat(32) },
    scopeId: "local",
    budgetMs: 15_000,
    message: { id, kind: "update", format: "text", content: "work" },
  });
  expect(written.connection).toBe(initial.connection);
  return { sending };
}

async function expectStoppedSend(sending: ReturnType<Fixture["session"]["send"]>) {
  await expect(sending).resolves.toStrictEqual({
    tag: "unknown",
    messageId: id,
    code: "cancelled",
  });
}

function expectLockedOnce(f: Fixture, controlCount: number) {
  expect(f.stub.calls()).toStrictEqual(f.lockLaunch);
  expect(f.controls).toHaveBeenCalledTimes(controlCount);
}

describe("reviewed activation wire trace", () => {
  test("backing out of Activate starts no progress, lock, control or wire work", async () => {
    const f = await fixture(1);
    const gateway = await f.listen();
    f.openReview();
    f.model.back();
    expect(f.model.closed).toBe(true);
    expect(f.trace.items).toStrictEqual([]);
    expect(f.stub.calls()).toStrictEqual([]);
    expect(f.ensure).not.toHaveBeenCalled();
    expect(gateway.connections).toStrictEqual([]);
    expect(gateway.frames).toStrictEqual([]);
  });

  test("Activate starts a stopped gateway on demand and sends only the reviewed registration", async () => {
    const f = await fixture(10_000);
    const listening = Promise.withResolvers<Gateway>();
    f.ensure.mockImplementationOnce(async () => {
      const gateway = await f.listen();
      listening.resolve(gateway);
      return { gatewaySha256: f.hash };
    });
    const { done } = f.apply();
    const gateway = await listening.promise;
    const registered = await gateway.registration(0);
    expectRegister(registered, f.hash);
    expect(f.session.status().connected).toBe(false);
    accept(registered);
    await expect(done).resolves.toStrictEqual(successReport());
    expect(f.trace.items).toStrictEqual([
      "Activate",
      check,
      "lock",
      connect,
      "reconnect:true",
      "register",
    ]);
    expectLockedOnce(f, 0);
    expect(f.observations).not.toHaveBeenCalled();
    expect(f.session.client.registeredConfigSha256()).toBe(f.hash);
  });

  test.each([
    {
      result: "admits the reviewed configuration",
      padding: 3,
      prepare: (_f: Fixture) => undefined,
      finish: async (f: Fixture, gateway: Gateway) => {
        const joining = await gateway.registration(1);
        expectRegister(joining, f.hash);
        accept(joining);
      },
      tail: ["register"],
      report: successReport(),
      connected: true,
    },
    {
      result: "refuses the reviewed reconnect before a registration can be sent",
      padding: 11,
      prepare: (f: Fixture) => {
        f.ensure.mockRejectedValueOnce(new Error("Reviewed registration refused"));
      },
      finish: async (_f: Fixture, _gateway: Gateway) => undefined,
      tail: [],
      report: {
        ok: false,
        headline: "✗ Activation failed: unexpected error",
        facts: [],
        next: "Your settings are saved.",
        technical: ["Reviewed registration refused"],
      },
      connected: false,
    },
  ])(
    "Activate on the live digest fences an in-flight send and $result",
    async ({ padding, prepare, finish, tail, report, connected }) => {
      const f = await fixture(padding);
      const gateway = await f.listen();
      const { sending } = await holdLiveSend(f, gateway, f.hash);
      prepare(f);
      const { done } = f.apply();
      await finish(f, gateway);
      await expect(done).resolves.toStrictEqual(report);
      await expectStoppedSend(sending);
      await f.clock.advance(15_000);
      expect(f.trace.items).toStrictEqual([
        "register",
        "send",
        "Activate",
        check,
        "lock",
        "observe",
        connect,
        "reconnect:true",
        ...tail,
      ]);
      expect(f.session.status().connected).toBe(connected);
      expectLockedOnce(f, 0);
    },
  );

  test("Activate refuses bytes changed by one space during the first witness observation", async () => {
    const f = await fixture(32);
    const gateway = await f.listen();
    f.target.mockRejectedValueOnce(new Error("Unexpected reconnect"));
    f.observations.mockImplementationOnce(() => {
      appendFileSync(f.setup.gatewayPath, " ");
      return { machineId: "local", gatewaySha256: oldHash, stillOpen: () => true };
    });
    const { done } = f.apply();
    await expect(done).resolves.toStrictEqual(changedReport);
    await expect(readFile(f.setup.gatewayPath, "utf8")).resolves.toBe(`${f.bytes} `);
    expect(f.trace.items).toStrictEqual(["Activate", check, "lock", "observe"]);
    expectLockedOnce(f, 0);
    expect(f.target).not.toHaveBeenCalled();
    expect(gateway.frames).toStrictEqual([]);
  });

  test("an uncertain restart can activate and later recover without repeating control or the written send", async () => {
    const f = await fixture(17);
    const gateway = await f.listen();
    const { sending } = await holdLiveSend(f, gateway, oldHash);
    f.controls.mockResolvedValueOnce("uncertain");
    const { done } = f.apply();
    const reviewed = await gateway.registration(1);
    expectRegister(reviewed, f.hash);
    accept(reviewed);
    await expect(done).resolves.toStrictEqual(
      successReport(verifiedAfterUncertain, verifiedAfterUncertain),
    );
    await expectStoppedSend(sending);
    const activationTrace = [
      "register",
      "send",
      "Activate",
      check,
      "lock",
      "observe",
      "observe",
      "control",
      connect,
      "reconnect:true",
      "register",
    ];
    expect(f.trace.items).toStrictEqual(activationTrace);
    await reviewed.connection.close();
    const passive = await gateway.registration(2);
    expectRegister(passive, f.hash);
    const joined = observe(f.session.reconnect()).done;
    accept(passive);
    await expect(joined).resolves.toBeUndefined();
    await f.clock.advance(15_000);
    expect(f.trace.items).toStrictEqual([...activationTrace, "register"]);
    expectLockedOnce(f, 1);
    expect(f.session.client.registeredConfigSha256()).toBe(f.hash);
  });
});

async function noAnswer(f: Fixture, gateway: Gateway) {
  const settled = vi.fn<() => void>();
  f.ensure.mockImplementationOnce(async () => {
    f.clock.jumpMonotonic(4985);
    return { gatewaySha256: f.hash };
  });
  const { done } = f.apply();
  void done.then(settled, settled);
  const registered = await gateway.registration(0);
  expectRegister(registered, f.hash);
  await f.clock.advance(14);
  expect(settled).not.toHaveBeenCalled();
  expect(f.session.client.registeredConfigSha256()).toBeUndefined();
  f.clock.jumpMonotonic(60_000);
  await f.clock.advance(1);
  await expect(done).resolves.toStrictEqual(pendingReport("unknown"));
}

async function refuseUnknown(f: Fixture, gateway: Gateway, machine: string) {
  const { done } = f.apply();
  const registered = await gateway.registration(0);
  expectRegister(registered, f.hash);
  accept(registered, machine);
  await expect(done).resolves.toStrictEqual(pendingReport("unknown"));
}

async function refuseDifferent(f: Fixture, gateway: Gateway, machine: string) {
  f.observations.mockReturnValue({ machineId: machine, gatewaySha256: f.hash });
  f.target.mockRejectedValueOnce(new Error("Unexpected reconnect"));
  const { done } = f.apply();
  await expect(done).resolves.toStrictEqual(pendingReport(machine));
  expect(f.target).not.toHaveBeenCalled();
  expect(gateway.connections).toStrictEqual([]);
}

const unknownTrace = ["Activate", check, "lock", "observe", connect, "reconnect:true", "register"];
const differentTrace = ["Activate", check, "lock", "observe"];

describe("activation without a same-machine witness", () => {
  test.each([
    {
      witness: "a different-machine",
      machine: "r",
      padding: 1,
      run: refuseDifferent,
      trace: differentTrace,
      tries: 0,
    },
    {
      witness: "a different-machine",
      machine: longName,
      padding: 32,
      run: refuseDifferent,
      trace: differentTrace,
      tries: 0,
    },
    {
      witness: "no",
      machine: "a",
      padding: 2,
      run: refuseUnknown,
      trace: unknownTrace,
      tries: 1,
    },
    {
      witness: "no",
      machine: `r${"a".repeat(31)}`,
      padding: 31,
      run: refuseUnknown,
      trace: unknownTrace,
      tries: 1,
    },
  ])(
    "Activate does not restart listener $machine with $witness witness",
    async ({ machine, padding, run, trace, tries }) => {
      const f = await fixture(padding);
      const gateway = await f.listen();
      await run(f, gateway, machine);
      expect(f.trace.items).toStrictEqual(trace);
      expect(f.session.status()).toMatchObject({ connected: false, scopes: [] });
      expect(f.ensure).toHaveBeenCalledTimes(tries);
      expect(f.observations).toHaveBeenCalledExactlyOnceWith(f.socketPath);
      expectLockedOnce(f, 0);
    },
  );

  test("an unwitnessed listener that withholds its registration reply has not activated at fifteen milliseconds", async () => {
    const f = await fixture(9);
    const gateway = await f.listen();
    await noAnswer(f, gateway);
    expect(f.trace.items).toStrictEqual(unknownTrace);
    expect(f.ensure).toHaveBeenCalledTimes(1);
    expect(f.session.status()).toMatchObject({ connected: false, scopes: [] });
    expectLockedOnce(f, 0);
  });

  test("a leftover socket that refuses connections is unknown, not stopped or restartable", async () => {
    const f = await fixture(5);
    const oldPath = join(f.socketPath, "..", "old");
    const old = await f.listen(oldPath);
    await rename(oldPath, f.socketPath);
    await old.close();
    const leftover = await lstat(f.socketPath);
    expect(leftover.isSocket()).toBe(true);
    const { done } = f.apply();
    for (const [i, ms] of [100, 200, 400, 800, 1600].entries()) {
      await expect(f.delays.at(i)).resolves.toBe(ms);
      await f.clock.advance(ms);
    }
    await expect(done).resolves.toStrictEqual(pendingReport("unknown"));
    expect(f.trace.items).toStrictEqual([
      "Activate",
      check,
      "lock",
      "observe",
      connect,
      "reconnect:true",
    ]);
    expect(f.ensure).toHaveBeenCalledTimes(6);
    expect(f.session.status()).toMatchObject({ connected: false, scopes: [] });
    expect(old.frames).toStrictEqual([]);
    expectLockedOnce(f, 0);
  });
});

describe("activation after an unconfirmed control request", () => {
  test.each([
    { machine: "r", padding: 1 },
    { machine: longName, padding: 32 },
  ])(
    "Activate reports unknown when $machine takes over the socket after uncertain control",
    async ({ machine, padding }) => {
      const f = await fixture(padding);
      const oldGateway = await f.listen();
      const manual = adapterSession({
        config: f.session.config,
        peer: peer({ machineId: "local" }),
      });
      const opening = observe(manual.session.reconnect()).done;
      const first = await oldGateway.registration(0);
      expectRegister(first, undefined);
      accept(first);
      await opening;
      const stillOpen = manual.session.client.connectionWitness();
      assert(stillOpen);
      expect(stillOpen()).toBe(true);
      expect(manual.session.client.registeredConfigSha256()).toBeUndefined();
      f.observations.mockReturnValue({ machineId: "local", gatewaySha256: undefined, stillOpen });
      const rebound = Promise.withResolvers<Gateway>();
      f.controls.mockImplementationOnce(async () => {
        await oldGateway.close();
        const replacement = await f.listen();
        f.trace.record("rebound");
        rebound.resolve(replacement);
        return "uncertain";
      });
      const { done } = f.apply();
      const replacement = await rebound.promise;
      const guarded = await replacement.registration(0);
      expectRegister(guarded, f.hash);
      accept(guarded, machine);
      await expect(done).resolves.toStrictEqual(pendingReport("unknown", uncertain));
      expect(stillOpen()).toBe(false);
      expect(f.session.status()).toMatchObject({ connected: false, scopes: [] });
      const passive = observe(f.session.reconnect()).done;
      const retry = await replacement.registration(1);
      expectRegister(retry, f.hash);
      accept(retry, machine);
      await expect(passive).rejects.toMatchObject({ code: "protocol_error" });
      expect(f.trace.items).toStrictEqual([
        "register",
        "Activate",
        check,
        "lock",
        "observe",
        "observe",
        "control",
        "rebound",
        connect,
        "reconnect:true",
        "register",
        "register",
      ]);
      expect(f.session.client.registeredConfigSha256()).toBeUndefined();
      expect(f.observations).toHaveBeenCalledTimes(2);
      expectLockedOnce(f, 1);
    },
  );
});

async function openWitness(f: Fixture) {
  const io = memoryTransport();
  const opening = io.open(f.clock.now() + 1000);
  const socket = await io.sockets.at(0);
  socket.accept();
  const connection = await opening;
  return { socket, connection };
}

type Witness = Awaited<ReturnType<typeof openWitness>>;
type Boundary = (
  f: Fixture,
  original: Witness,
) => Promise<{
  change: () => void;
  running: RunningGateway;
}>;

function expectHalfOpen(original: Witness) {
  expect(original.socket.readableEnded).toBe(true);
  expect(original.socket.destroyed).toBe(false);
  expect(original.connection.isOpen()).toBe(false);
}

const originalWitness = (original: Witness): LiveGateway => ({
  machineId: "local",
  gatewaySha256: oldHash,
  stillOpen: () => original.connection.isOpen(),
});

async function expectInvalidated(f: Fixture, _gateway: Gateway, done: Promise<Outcome>) {
  f.target.mockRejectedValueOnce(new Error("Unexpected reconnect"));
  await expect(done).resolves.toStrictEqual(pendingReport("unknown"));
  expect(f.target).not.toHaveBeenCalled();
}

async function expectDispatched(f: Fixture, gateway: Gateway, done: Promise<Outcome>) {
  const registered = await gateway.registration(0);
  expectRegister(registered, f.hash);
  accept(registered);
  await expect(done).resolves.toStrictEqual(
    successReport("One machine-bound restart was acknowledged."),
  );
}

describe("activation rechecks its original witness before dispatch", () => {
  test.each([
    {
      state: "closes",
      padding: 1,
      boundary: (async (_f, original) => ({
        change: () => {
          original.connection.close();
        },
        running: () => undefined,
      })) satisfies Boundary,
      finish: expectInvalidated,
      tail: [],
      controls: 0,
    },
    {
      state: "changes to a different machine",
      padding: 7,
      boundary: (async () => ({
        change: () => undefined,
        running: () => ({ machineId: longName, gatewaySha256: undefined, stillOpen: () => true }),
      })) satisfies Boundary,
      finish: expectInvalidated,
      tail: ["observe"],
      controls: 0,
    },
    {
      state: "is replaced by a gateway with the same name",
      padding: 14,
      boundary: (async (f, original) => {
        const next = await openWitness(f);
        return {
          change: () => {
            original.connection.close();
          },
          running: () => originalWitness(next),
        };
      }) satisfies Boundary,
      finish: expectInvalidated,
      tail: [],
      controls: 0,
    },
    {
      state: "ends its readable side before close",
      padding: 21,
      boundary: (async (_f, original) => ({
        change: () => {
          original.socket.removeAllListeners("end");
          original.socket.endReadable();
          expectHalfOpen(original);
        },
        running: () => originalWitness(original),
      })) satisfies Boundary,
      finish: expectInvalidated,
      tail: [],
      controls: 0,
    },
    {
      state: "stays unchanged",
      padding: 32,
      boundary: (async (_f, original) => ({
        change: () => undefined,
        running: () => originalWitness(original),
      })) satisfies Boundary,
      finish: expectDispatched,
      tail: ["observe", "control", connect, "reconnect:true", "register"],
      controls: 1,
    },
  ])(
    "Activate rechecks the original witness when it $state",
    async ({ boundary, controls, finish, padding, tail }) => {
      const f = await fixture(padding);
      const gateway = await f.listen();
      const original = await openWitness(f);
      const { change, running } = await boundary(f, original);
      f.observations
        .mockImplementationOnce(() => {
          expect(original.connection.isOpen()).toBe(true);
          queueMicrotask(change);
          return originalWitness(original);
        })
        .mockImplementation(running);
      const { done } = f.apply();
      await finish(f, gateway, done);
      expect(f.trace.items).toStrictEqual(["Activate", check, "lock", "observe", ...tail]);
      expectLockedOnce(f, controls);
    },
  );
});
