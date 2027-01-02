import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import type { EnsureGateway } from "../../adapter/client.js";
import type { AdapterSession } from "../../adapter/session.js";
import { activationScreen, restartAndConnect } from "../../onboarding/activation.js";
import { setupPaths } from "../../onboarding/backend.js";
import type { ManagedSetup } from "../../onboarding/managed.js";
import { defaultChoices, localPlan } from "../../onboarding/plan.js";
import { SETTINGS_CHANGED } from "../../onboarding/refusal.js";
import type { Restart } from "../../onboarding/route.js";
import { saveOwnedPlan } from "../../onboarding/update.js";
import { wireDelivery } from "../support/frames.js";
import {
  offline,
  runtimeRecorder,
  hostFor,
  accept,
  attach,
  status,
  inOrder,
  edit,
  answer,
  waitFailure,
  required,
  action,
  settingsBytes,
  activate,
  expectAdmission,
} from "./live-support.js";
import type { Host, Socket, Registration, Seed } from "./live-support.js";
import { approve, rows } from "./records-support.js";
import { gatewayStub, sandbox, seedManaged, wirePeer } from "./support.js";
import type { Sandbox } from "./support.js";

async function unread(
  socket: Socket,
  registration: Registration,
  machineId: string,
  serial: number,
) {
  const delivery = wireDelivery(serial);
  const index = socket.frames.length;
  registration.connection.send({
    ...delivery,
    scopeId: "local",
    from: { ...delivery.from, machineId },
    to: {
      machineId,
      sessionId: registration.frame.sessionId,
      runtimeNonce: registration.frame.runtimeNonce,
    },
  });
  const received = await socket.frame(index);
  expect(received.frame).toMatchObject({
    op: "result",
    forOp: "deliver",
    outcome: { tag: "admitted", messageId: delivery.message.id },
  });
}

function deferredStep() {
  let step: (() => Promise<void>) | undefined;
  return {
    set: (next: () => Promise<void>) => {
      step = next;
    },
    run: async () => {
      const next = step;
      step = undefined;
      await next?.();
    },
  };
}

function listenAfterLaunch(
  box: Sandbox,
  stub: Awaited<ReturnType<typeof gatewayStub>>,
  seed: Seed,
  started: (socket: Socket) => void,
) {
  let socket: Socket | undefined;
  return (ensure: EnsureGateway | undefined): EnsureGateway =>
    async (deadline, signal) => {
      const before = stub.calls().length;
      const snapshot = await ensure?.(deadline, signal);
      if (socket === undefined) {
        assert.deepEqual(await stub.called(before + 1), [
          "--managed",
          "--config",
          seed.paths.gateway,
        ]);
        socket = await wirePeer(box, seed.paths.socket);
        started(socket);
      }
      return snapshot;
    };
}

function holdFirstEnsure(
  entered: (value: undefined) => void,
  stale: Promise<{ gatewaySha256: string }>,
) {
  let ensures = 0;
  return {
    count: () => ensures,
    wrap:
      (ensure: EnsureGateway | undefined): EnsureGateway =>
      async (deadline, signal) => {
        ensures++;
        if (ensures === 1) {
          entered(undefined);
          return stale;
        }
        return ensure?.(deadline, signal);
      },
  };
}

async function closeAdmission(reg: Registration) {
  await reg.connection.close();
}

async function overloadAdmission(reg: Registration) {
  reg.reply({ tag: "error", code: "overloaded", resource: "registrations" });
}

describe("live gateway workflows", () => {
  test("Activation review explains the guarded restart and what happens to the inbox", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const { setup, paths } = await seedManaged(box, stub.executable);
    const before = await settingsBytes(paths);
    const restart = vi.fn<Restart>();
    const options = {
      agentDir: box.agentDir,
      setup,
      reconnect: undefined,
      control: { running: undefined, restart },
    };
    const screen = activationScreen(options, vi.fn());
    assert(screen.kind === "list");
    expect(screen.note).toMatch(/same machine name.*restart once/u);
    const [review, apply] = rows(screen);
    assert(review?.activation.kind === "open");
    expect(review.description).toMatch(/changes and keeps/u);
    const details = review.activation.screen();
    assert(details.kind === "report");
    expect(details.lines().join("\n")).toMatch(
      /keeps its current inbox until the new connection succeeds/u,
    );
    expect(details.lines().join("\n")).toMatch(
      /no request if the running machine name is different or unknown/u,
    );
    expect(apply?.description).toMatch(/same machine name and the saved generation is not live/u);
    expect(restart).not.toHaveBeenCalled();
    await expect(settingsBytes(paths)).resolves.toStrictEqual(before);
  });

  test("Activate without a reconnect facility keeps settings and tells the user to reopen Pi", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const { setup, paths } = await seedManaged(box, stub.executable);
    const before = await settingsBytes(paths);
    const restart = vi.fn<Restart>();
    const result = await approve(
      (progress) =>
        activationScreen(
          {
            agentDir: box.agentDir,
            setup,
            reconnect: undefined,
            control: { running: undefined, restart },
          },
          progress,
        ),
      "Connect and activate",
    );
    expect(result.headline).toContain("Settings saved but not active yet");
    expect(result.next).toMatch(/open a new Pi session to use the saved settings/iu);
    expect(restart).not.toHaveBeenCalled();
    await expect(settingsBytes(paths)).resolves.toStrictEqual(before);
  });

  test("An uncertain restart cannot hide a refusal to use changes made since review", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const { setup, paths } = await seedManaged(box, stub.executable);
    await wirePeer(box, paths.socket);
    const before = await settingsBytes(paths);
    const restart = vi.fn<Restart>(async () => "uncertain");
    const reason = SETTINGS_CHANGED();
    await expect(
      restartAndConnect(
        {
          agentDir: box.agentDir,
          setup,
          control: { running: () => ({ machineId: "desk", gatewaySha256: undefined }), restart },
        },
        async () => {
          throw reason;
        },
      ),
    ).rejects.toBe(reason);
    expect(restart).toHaveBeenCalledTimes(1);
    await expect(settingsBytes(paths)).resolves.toStrictEqual(before);
  });

  type ReplacementContext = {
    candidate: Registration;
    work: Awaited<ReturnType<typeof action>>;
    runtimes: ReturnType<typeof runtimeRecorder>;
    before: AdapterSession;
    next: AdapterSession;
    old: Awaited<ReturnType<typeof attach>>;
    host: Host;
    socket: Socket;
    reviewed: ManagedSetup;
    originalStatus: string;
    statusIndex: number;
  };

  async function connectedReplacement({
    candidate,
    work,
    runtimes,
    before,
    old,
    host,
  }: ReplacementContext) {
    accept(candidate, old.peer.machineId);
    await expect(work.outcome()).resolves.toMatchObject({
      ok: true,
      headline: "✓ Saved configuration activated",
    });
    expect(runtimes.disposed).toStrictEqual([before]);
    await old.connection.closed;
    await expect(status(host)).resolves.toContain(`nonce=${candidate.frame.runtimeNonce}`);
    const count = host.statuses.items.length;
    before.publishStatus();
    expect(host.statuses.items).toHaveLength(count);
  }

  async function rejectedReplacement(
    {
      socket,
      work,
      reviewed,
      next,
      runtimes,
      host,
      originalStatus,
      statusIndex,
      before,
      old,
    }: ReplacementContext,
    refuse: (reg: Registration) => Promise<void>,
  ) {
    const refusals = Array.from({ length: 6 }, (_, index) => index + 1);
    await inOrder(refusals, async (index) => {
      const pending = await expectAdmission(socket, index, work.done, {
        hash: reviewed.gatewaySha256,
        nonce: next.peer.runtimeNonce,
      });
      await refuse(pending);
    });
    await expect(work.outcome()).resolves.toMatchObject({
      ok: false,
      headline: expect.not.stringContaining("Saved configuration activated") as unknown,
    });
    expect(runtimes.disposed).toStrictEqual([next]);
    await expect(status(host)).resolves.toBe(originalStatus);
    expect(host.statuses.items.slice(statusIndex).map(({ text }) => text)).toStrictEqual([
      host.statuses.items.at(-1)?.text,
    ]);
    expect(before.status()).toMatchObject({
      peer: old.peer,
      inboxMessages: 1,
      scopes: ["local"],
    });
    expect(runtimes.waits).toStrictEqual([100, 200, 400, 800, 1600]);
  }

  test.each([
    ["close", rejectedReplacement, closeAdmission, "a", 1],
    ["overloaded", rejectedReplacement, overloadAdmission, `m${"9".repeat(31)}`, 10_000],
    ["success", connectedReplacement, closeAdmission, "dev-02", 726],
  ] as const)(
    "a replacement with %s admission changes ownership only after registration succeeds",
    async (_result, verify, refuse, machine, serial) => {
      const box = await sandbox();
      const stub = await gatewayStub(box);
      const paths = setupPaths(box.agentDir);
      const seed = await seedManaged(box, stub.executable, {
        plan: localPlan(defaultChoices(machine), paths.socket),
      });
      const socket = await wirePeer(box, paths.socket);
      const runtimes = runtimeRecorder();
      const restart = vi.fn<Restart>();
      const host = hostFor(box, {
        setup: {
          backend: { acquire: offline },
          description: "Sandbox",
          restart,
          runtime: runtimes.runtime,
        },
      });
      const old = await attach(host, socket, 0, seed);
      await unread(socket, old, machine, serial);
      const before = required(runtimes.sessions[0]);
      const reviewed = await saveOwnedPlan(
        box.agentDir,
        seed.setup,
        { ...seed.plan, adapter: { ...seed.plan.adapter, label: `New ${serial}` } },
        true,
      );
      const work = await action(host, activate);
      const candidate = await expectAdmission(socket, 1, work.done, {
        hash: reviewed.gatewaySha256,
        label: `New ${serial}`,
      });
      const next = required(runtimes.sessions[1]);
      expect(candidate.frame.runtimeNonce).not.toBe(old.peer.runtimeNonce);
      expect(candidate.frame.sessionId).toBe(old.peer.sessionId);
      const originalStatus = await status(host);
      expect(originalStatus).toContain(`nonce=${old.peer.runtimeNonce}`);
      expect(originalStatus).toContain("Inbox: 1 messages");
      expect(runtimes.disposed).toStrictEqual([]);
      const statusIndex = host.statuses.items.length;
      await verify(
        {
          candidate,
          work,
          runtimes,
          before,
          old,
          host,
          socket,
          reviewed,
          next,
          originalStatus,
          statusIndex,
        },
        refuse,
      );
      expect(restart).not.toHaveBeenCalled();
      await host.shutdown("reload");
      expect(host.statuses.items.at(-1)).toStrictEqual({ key: "peers", text: undefined });
    },
  );

  test.each([
    { label: "Reviewed a", suffix: "a", replaces: true, scopes: ["local"] },
    { label: "desk", suffix: "z9x8w7v6", replaces: false, scopes: [] },
  ])(
    "Activate with adapter label $label sends the reviewed hash once when a rival saves before admission",
    async ({ label, suffix, replaces, scopes }) => {
      const box = await sandbox();
      const stub = await gatewayStub(box);
      const seed = await seedManaged(box, stub.executable);
      const { paths } = seed;
      const socket = await wirePeer(box, paths.socket);
      const reviewedPlan = { ...seed.plan, adapter: { ...seed.plan.adapter, label } };
      const rival = {
        ...reviewedPlan,
        gateway: { ...reviewedPlan.gateway, scopeIds: ["local", `new-${suffix}`] },
      };
      let reviewed = seed.setup;
      const newer = Promise.withResolvers<ManagedSetup>();
      let rivalBytes: Awaited<ReturnType<typeof settingsBytes>> | undefined;
      const onEnsure = deferredStep();
      const runtimes = runtimeRecorder((ensure) => async (deadline, signal) => {
        await onEnsure.run();
        return ensure?.(deadline, signal);
      });
      const restart = vi.fn<Restart>();
      const host = hostFor(box, {
        setup: {
          backend: { acquire: offline },
          description: "Sandbox",
          restart,
          runtime: runtimes.runtime,
          observe: {
            consented: () => {
              onEnsure.set(async () => {
                newer.resolve(await saveOwnedPlan(box.agentDir, reviewed, rival, true));
                rivalBytes = await settingsBytes(paths);
              });
            },
          },
        },
      });
      const old = await attach(host, socket, 0, seed);
      await unread(socket, old, "desk", 1);
      const session = required(runtimes.sessions[0]);
      const state = session.state;
      reviewed = await saveOwnedPlan(box.agentDir, seed.setup, reviewedPlan, true);
      const work = await action(host, activate);
      const pending = await expectAdmission(socket, 1, work.done, { hash: reviewed.gatewaySha256 });
      const newRecord = await newer.promise;
      expect(newRecord.gatewaySha256).not.toBe(reviewed.gatewaySha256);
      expect(pending.frame.runtimeNonce === old.peer.runtimeNonce).toBe(!replaces);
      pending.reply({ tag: "error", code: "config_mismatch" });
      const result = await work.outcome();
      expect(result.ok).toBe(false);
      expect(result.headline).toMatch(/the saved settings changed/iu);
      expect(socket.frames.map(({ frame }) => frame.op)).toStrictEqual([
        "register",
        "result",
        "register",
      ]);
      expect(restart).not.toHaveBeenCalled();
      expect(runtimes.waits).toStrictEqual([]);
      await expect(settingsBytes(paths)).resolves.toStrictEqual(rivalBytes);
      expect(session.state).toBe(state);
      expect(session.status()).toMatchObject({
        peer: old.peer,
        inboxMessages: 1,
        receipts: 1,
        connected: replaces,
        scopes,
      });
      await expect(status(host)).resolves.toContain(`nonce=${old.peer.runtimeNonce}`);
      await expect(status(host)).resolves.toContain("Inbox: 1 messages");
    },
  );

  test("a held Activate review does not authorize a rival label save even at the same gateway hash", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const seed = await seedManaged(box, stub.executable);
    const socket = await wirePeer(box, seed.paths.socket);
    const restart = vi.fn<Restart>();
    const host = hostFor(box, {
      setup: { backend: { acquire: offline }, description: "Sandbox", restart },
    });
    const old = await attach(host, socket, 0, seed);
    const work = edit(host, ["Activate saved configuration", "Review details"]);
    await work.choose;
    const review = await work.next();
    expect(review.title).toContain(seed.setup.gatewaySha256);
    const rival = await saveOwnedPlan(
      box.agentDir,
      seed.setup,
      { ...seed.plan, adapter: { ...seed.plan.adapter, label: "Concurrent edit" } },
      true,
    );
    expect(rival.gatewaySha256).toBe(seed.setup.gatewaySha256);
    const bytes = await settingsBytes(seed.paths);
    review.answer("Back");
    await answer(work.menu.dialog(3), "Connect and activate: Ready");
    await work.done;
    expect(host.notifications.items.at(-1)?.message).toMatch(/the saved settings changed/iu);
    await expect(settingsBytes(seed.paths)).resolves.toStrictEqual(bytes);
    expect(restart).not.toHaveBeenCalled();
    expect(socket.frames).toHaveLength(1);
    await expect(status(host)).resolves.toContain(`nonce=${old.peer.runtimeNonce}`);
  });

  test("Back from Activate review changes nothing and exact activation preserves the session and inbox", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const seed = await seedManaged(box, stub.executable);
    const socket = await wirePeer(box, seed.paths.socket);
    const runtimes = runtimeRecorder();
    const restart = vi.fn<Restart>();
    const host = hostFor(box, {
      setup: {
        backend: { acquire: offline },
        description: "Sandbox",
        restart,
        runtime: runtimes.runtime,
      },
    });
    const old = await attach(host, socket, 0, seed);
    await unread(socket, old, "desk", 17);
    const before = await settingsBytes(seed.paths);
    const contents = await readdir(seed.paths.directory);
    const names = contents.toSorted();
    const cancel = edit(host, [
      "Activate saved configuration",
      "Review details",
      "Back",
      "Back",
      "Back",
    ]);
    await cancel.choose;
    await answer(cancel.next(), undefined);
    await cancel.done;
    expect(host.consents.items).toStrictEqual([]);
    await expect(settingsBytes(seed.paths)).resolves.toStrictEqual(before);
    const contentsAfter = await readdir(seed.paths.directory);
    expect(contentsAfter.toSorted()).toStrictEqual(names);
    const session = required(runtimes.sessions[0]);
    const state = session.state;
    const existing = session.status();
    const work = await action(host, activate);
    const fresh = await expectAdmission(socket, 1, work.done, {
      hash: seed.setup.gatewaySha256,
      nonce: old.peer.runtimeNonce,
    });
    expect(fresh.connection).not.toBe(old.connection);
    accept(fresh, "desk");
    await expect(work.outcome()).resolves.toMatchObject({
      ok: true,
      headline: "✓ Saved configuration activated",
      next: expect.stringContaining(
        "The running gateway version could not be verified.",
      ) as unknown,
    });
    expect(restart).not.toHaveBeenCalled();
    expect(runtimes.sessions).toStrictEqual([session]);
    expect(runtimes.disposed).toStrictEqual([]);
    expect(session.state).toBe(state);
    expect(session.status()).toMatchObject({
      peer: old.peer,
      inboxMessages: 1,
      receipts: 1,
      relations: existing.relations,
      scopes: ["local"],
    });
    await expect(settingsBytes(seed.paths)).resolves.toStrictEqual(before);
    expect(socket.frames.map(({ frame }) => frame.op)).toStrictEqual([
      "register",
      "result",
      "register",
    ]);
  });

  test.each([
    {
      accepted: true,
      respond: (registration: Registration) => {
        accept(registration, "desk");
      },
      headline: /Saved configuration activated/u,
      next: /This Pi is connected/u,
    },
    {
      accepted: false,
      respond: (registration: Registration) => {
        registration.reply({ tag: "error", code: "config_mismatch" });
      },
      headline: /Settings saved but not active yet/u,
      next: /Running machine ID: unknown; saved machine ID: desk. No restart was sent/u,
    },
  ])(
    "Activate without a local witness tries only the reviewed hash (accepted: $accepted)",
    async ({ accepted, respond, headline, next }) => {
      const box = await sandbox();
      const stub = await gatewayStub(box);
      const seed = await seedManaged(box, stub.executable);
      const socket = await wirePeer(box, seed.paths.socket);
      const survivor = await attach(hostFor(box, { sessionId: "another-pi" }), socket, 0, seed);
      const closed = vi.fn<() => void>();
      void survivor.connection.closed.then(closed);
      const restart = vi.fn<Restart>();
      const host = hostFor(box, {
        setup: { backend: { acquire: offline }, description: "Sandbox", restart },
      });
      const before = await settingsBytes(seed.paths);
      const work = await action(host, activate);
      const joining = await expectAdmission(socket, 1, work.done, {
        hash: seed.setup.gatewaySha256,
        scopes: ["local"],
      });
      expect(joining.frame.runtimeNonce).not.toBe(survivor.peer.runtimeNonce);
      respond(joining);
      const result = await work.outcome();
      expect(result.ok).toBe(accepted);
      expect(result.headline).toMatch(headline);
      expect(result.next).toMatch(next);
      await expect(settingsBytes(seed.paths)).resolves.toStrictEqual(before);
      expect(closed).not.toHaveBeenCalled();
      expect(restart).not.toHaveBeenCalled();
      expect(socket.frames.map(({ frame }) => frame.op)).toStrictEqual(["register", "register"]);
    },
  );

  test("Activate with an absent socket starts on demand and waits for exact guarded registration", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const seed = await seedManaged(box, stub.executable);
    const started = Promise.withResolvers<Socket>();
    const runtimes = runtimeRecorder(listenAfterLaunch(box, stub, seed, started.resolve));
    const restart = vi.fn<Restart>();
    const host = hostFor(box, {
      setup: {
        backend: { acquire: offline },
        description: "Sandbox",
        restart,
        runtime: runtimes.runtime,
      },
    });
    const work = await action(host, activate);
    const wire = await Promise.race([
      started.promise,
      work.done.then(() => {
        throw new Error("Activation completed without starting the gateway");
      }),
    ]);
    const joining = await expectAdmission(wire, 0, work.done, { hash: seed.setup.gatewaySha256 });
    expect(host.reports.items).toStrictEqual([]);
    accept(joining, "desk");
    await expect(work.outcome()).resolves.toMatchObject({
      ok: true,
      headline: "✓ Saved configuration activated",
    });
    expect(restart).not.toHaveBeenCalled();
    expect(wire.frames.map(({ frame }) => frame.op)).toStrictEqual(["register"]);
  });

  test("a held automatic initializer cannot satisfy or bypass a newer reviewed registration", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const seed = await seedManaged(box, stub.executable);
    const socket = await wirePeer(box, seed.paths.socket);
    const waiting = Promise.withResolvers<undefined>();
    const stale = Promise.withResolvers<{ gatewaySha256: string }>();
    const first = holdFirstEnsure(waiting.resolve, stale.promise);
    const runtimes = runtimeRecorder(first.wrap);
    const restart = vi.fn<Restart>();
    const host = hostFor(box, {
      setup: {
        backend: { acquire: offline },
        description: "Sandbox",
        restart,
        runtime: runtimes.runtime,
      },
    });
    await host.start();
    await waiting.promise;
    const session = required(runtimes.sessions[0]);
    const automatic = waitFailure(session.reconnect());
    const work = await action(host, activate);
    const fresh = await expectAdmission(socket, 0, work.done, {
      hash: seed.setup.gatewaySha256,
      nonce: session.peer.runtimeNonce,
    });
    await expect(automatic).resolves.toContain("cancelled");
    stale.resolve({ gatewaySha256: "d".repeat(64) });
    expect(socket.frames).toHaveLength(1);
    expect(host.reports.items).toStrictEqual([]);
    accept(fresh, "desk");
    await expect(work.outcome()).resolves.toMatchObject({
      ok: true,
      headline: "✓ Saved configuration activated",
    });
    expect(runtimes.sessions).toStrictEqual([session]);
    expect(socket.frames.map(({ frame }) => frame.op)).toStrictEqual(["register"]);
    expect(first.count()).toBe(2);
    expect(restart).not.toHaveBeenCalled();
  });
});
