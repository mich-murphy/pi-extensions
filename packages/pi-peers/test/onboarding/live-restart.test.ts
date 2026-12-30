import assert from "node:assert/strict";
import { constants, readFileSync, writeFileSync } from "node:fs";
import fs, { open, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { activationScreen, restartAndConnect } from "../../onboarding/activation.js";
import { digest } from "../../onboarding/files.js";
import { managedLauncher, requestManagedRestart } from "../../onboarding/managed.js";
import { MenuModel } from "../../onboarding/menu/model.js";
import type { Outcome } from "../../onboarding/menu/progress.js";
import { defaultChoices, localPlan } from "../../onboarding/plan.js";
import { RefusalError } from "../../onboarding/refusal.js";
import type { GatewayControl, Reconnect, Restart } from "../../onboarding/route.js";
import { decodeManaged, parseJson } from "../../onboarding/schema.js";
import { saveOwnedPlan } from "../../onboarding/update.js";
import { manageRoute } from "../../onboarding/upgrade.js";
import { gatewayStub, sandbox, seedManaged, wirePeer } from "./support.js";

const skipped = "No restart was sent.";
const acknowledged = "One machine-bound restart was acknowledged.";
const unconfirmed =
  "Connected to the saved settings; the restart was not confirmed. No second request was sent.";
const different =
  /Running machine ID: dev-02; saved machine ID: desk.*No restart was sent.*Close all Pi sessions using this socket.*reopen Pi/u;
const unknown = /Running machine ID: unknown; saved machine ID: desk.*No restart was sent/u;
const uncertain = /did not confirm the request. No second request was sent/u;

const decisions = [
  ["Activate", "absent", "older", "open", "acknowledged", true, 0, skipped],
  ["Apply label", "absent", "older", "open", "acknowledged", true, 0, skipped],
  ["Apply settings", "absent", "older", "open", "acknowledged", true, 0, skipped],
  ["Update", "absent", "older", "open", "acknowledged", true, 0, skipped],
  ["Link", "absent", "older", "open", "acknowledged", true, 0, skipped],
  ["Remove", "absent", "older", "open", "acknowledged", true, 0, skipped],
  ["Activate", "unknown", "exact", "open", "acknowledged", true, 0, skipped],
  ["Activate", "unknown", "older", "open", "acknowledged", false, 0, unknown],
  ["Apply label", "unknown", "exact", "open", "acknowledged", true, 0, unknown],
  ["Apply settings", "unknown", "older", "open", "acknowledged", true, 0, unknown],
  ["Update", "unknown", "older", "open", "acknowledged", true, 0, unknown],
  ["Link", "unknown", "older", "open", "acknowledged", true, 0, unknown],
  ["Remove", "unknown", "older", "open", "acknowledged", true, 0, unknown],
  ["Apply settings", "different", "older", "open", "acknowledged", true, 0, different],
  ["Activate", "different", "older", "open", "acknowledged", true, 0, different],
  ["Activate", "different", "exact", "open", "acknowledged", true, 0, different],
  ["Activate", "same", "exact", "open", "acknowledged", true, 0, skipped],
  ["Apply label", "same", "exact", "open", "acknowledged", true, 0, skipped],
  ["Apply label", "same", "older", "open", "acknowledged", true, 1, acknowledged],
  ["Apply settings", "same", "older", "open", "acknowledged", true, 1, acknowledged],
  ["Update", "same", "exact", "open", "acknowledged", true, 1, acknowledged],
  ["Link", "same", "exact", "open", "acknowledged", true, 1, acknowledged],
  ["Remove", "same", "exact", "open", "acknowledged", true, 1, acknowledged],
  ["Activate", "same", "older", "open", "acknowledged", true, 1, acknowledged],
  ["Activate", "same", "older", "closed", "acknowledged", true, 0, unknown],
  ["Apply settings", "same", "older", "superseded", "acknowledged", true, 0, unknown],
  ["Update", "same", "older", "open", "uncertain", true, 1, unconfirmed],
  ["Update", "same", "older", "open", "uncertain", false, 1, uncertain],
] as const;

async function observedSocket(
  name: string,
  box: Awaited<ReturnType<typeof sandbox>>,
  path: string,
) {
  return name === "absent" ? undefined : wirePeer(box, path);
}

function witnessFor(
  name: string,
  hash: string,
  witness: string,
  setup: Awaited<ReturnType<typeof seedManaged>>["setup"],
): GatewayControl["running"] {
  let reads = 0;
  return (socket) => {
    expect(socket).toBe(setup.socketPath);
    reads++;
    if (name === "unknown") {
      return undefined;
    }
    return {
      machineId:
        name === "different" || (witness === "superseded" && reads > 1) ? "dev-02" : "desk",
      gatewaySha256: hash === "exact" ? setup.gatewaySha256 : "d".repeat(64),
      stillOpen: () => witness !== "closed",
    };
  };
}

async function admitted(accepts: boolean) {
  return accepts ? Promise.resolve() : Promise.reject(new Error("Admission refused"));
}

function wanted(expected: string | RegExp, accepts: boolean) {
  return typeof expected === "string"
    ? { detail: expected, calls: 1 }
    : { detail: expected, calls: Number(!accepts) };
}

function frameCount(frames: ReadonlyArray<unknown> | undefined) {
  return frames?.length ?? 0;
}
const capturedOutcome = async (work: ReturnType<typeof restartAndConnect>) =>
  work.then(({ detail }) => detail, String);

function checkDetail(expected: string | RegExp, detail: string) {
  return typeof expected === "string" ? detail === expected : expected.test(detail);
}

async function reviewedAfterChange(
  folder: Awaited<ReturnType<typeof seedManaged>>,
  change: string,
) {
  const { plan, paths, setup } = folder;
  const machine = JSON.stringify({ ...plan.gateway, machineId: "other" });
  const socket = JSON.stringify({ ...plan.gateway, socketPath: `${paths.socket}x` });
  const changes = {
    executable: [setup.executable, `${await readFile(setup.executable, "utf8")}\n`],
    adapter: [paths.adapter, JSON.stringify({ ...plan.adapter, label: "Concurrent edit" })],
    gateway: [paths.gateway, JSON.stringify({ ...plan.gateway, policies: [] })],
    record: [paths.metadata, JSON.stringify({ ...setup, gatewaySha256: "d".repeat(64) })],
    machine: [paths.gateway, machine],
    socket: [paths.gateway, socket],
  } as const;
  const selected = Object.entries(changes).find(([name]) => name === change);
  if (selected === undefined) {
    throw new Error(`Invalid test change: ${change}`);
  }
  const [, [path, bytes]] = selected;
  await writeFile(path, bytes);
  const reviewed =
    change === "machine" || change === "socket"
      ? { ...setup, gatewaySha256: digest(bytes) }
      : setup;
  if (reviewed !== setup) {
    await writeFile(paths.metadata, JSON.stringify(reviewed));
  }
  return { reviewed, path, bytes };
}

function saveRivalAfterCommit(paths: Awaited<ReturnType<typeof seedManaged>>["paths"]) {
  const adapter = readFileSync(paths.adapter, "utf8");
  const gateway = readFileSync(paths.gateway, "utf8");
  const reviewed = decodeManaged(parseJson(readFileSync(paths.metadata, "utf8")));
  assert.equal(reviewed.adapterSha256, digest(adapter));
  assert.equal(reviewed.gatewaySha256, digest(gateway));
  assert.match(adapter, /"label": "Relabelled"/u);
  const rival = gateway.replace(/"policies": \[.*?\n {2}\]/su, '"policies": []');
  assert.notEqual(rival, gateway);
  const metadata = JSON.stringify({ ...reviewed, gatewaySha256: digest(rival) });
  writeFileSync(paths.gateway, rival);
  writeFileSync(paths.metadata, metadata);
  return [adapter, rival, metadata];
}

function rivalOnConnect(step: string, paths: Awaited<ReturnType<typeof seedManaged>>["paths"]) {
  return step === "Connecting this Pi" ? saveRivalAfterCommit(paths) : undefined;
}

async function heldSetupLock(box: Awaited<ReturnType<typeof sandbox>>) {
  const executable = join(box.root, "lock");
  const stub = await gatewayStub(box, {}, `${executable}-gateway`);
  await writeFile(
    executable,
    `#!/bin/sh
set -eu
umask 077
if [ "$1" = --setup-lock ]; then
  mkfifo "$0-release"
  printf '%s\\n' '{"version":1,"state":"locked"}'
  IFS= read -r release < "$0-release"
  exit 0
fi
exec "$0-gateway" "$@"
`,
    { mode: 0o700, flag: "wx" },
  );
  return { executable, stub, fifo: `${executable}-release` };
}

function observeSetupLockLoss() {
  const lost = Promise.withResolvers<AbortSignal>();
  const original: unknown = Object.getOwnPropertyDescriptor(
    AbortController.prototype,
    "abort",
  )?.value;
  assert(typeof original === "function");
  const spy = vi.spyOn(AbortController.prototype, "abort").mockImplementation(function (
    this: AbortController,
    reason: unknown,
  ) {
    original.call(this, reason);
    if (reason instanceof RefusalError && reason.reason === "the setup lock was lost") {
      lost.resolve(this.signal);
    }
  });
  return { lost: lost.promise, spy };
}

type ReviewedIO = "open" | "close" | "readFile" | "lstat";

function loseLockAt(
  target: { readonly path: string; readonly io: ReviewedIO; readonly visit: number },
  fifo: string,
  aborted: Promise<AbortSignal>,
) {
  const visits: Array<ReviewedIO> = [];
  const lost: Array<AbortSignal> = [];
  const handleRestores: Array<() => void> = [];
  const originalOpen = open;
  const originalReadFile = readFile;
  const originalLstat = fs.lstat;
  const selected = (phase: ReviewedIO, path: unknown) =>
    phase === target.io && path === target.path;
  const afterIO = async (phase: ReviewedIO) => {
    visits.push(phase);
    if (visits.length === target.visit) {
      const pipe = await originalOpen(fifo, constants.O_RDWR | constants.O_NONBLOCK);
      try {
        await pipe.writeFile("release\n");
        lost.push(await aborted);
      } finally {
        await pipe.close();
      }
    }
  };
  const openSpy = vi.spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
    const handle = await originalOpen(path, flags, mode);
    if (selected("open", path)) {
      await afterIO("open");
    }
    if (selected("close", path)) {
      const close = handle.close.bind(handle);
      const closeSpy = vi.spyOn(handle, "close").mockImplementation(async () => {
        await close();
        await afterIO("close");
      });
      handleRestores.push(() => {
        closeSpy.mockRestore();
      });
    }
    return handle;
  });
  const readFileSpy = vi.spyOn(fs, "readFile").mockImplementation(async (path, options) => {
    const bytes = await originalReadFile(path, options);
    if (selected("readFile", path)) {
      await afterIO("readFile");
    }
    return bytes;
  });
  const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation(async (path, options) => {
    try {
      return await originalLstat(path, options);
    } finally {
      if (selected("lstat", path)) {
        await afterIO("lstat");
      }
    }
  });
  syncBuiltinESMExports();
  return {
    visits,
    lost,
    restore: () => {
      for (const restore of handleRestores) {
        restore();
      }
      lstatSpy.mockRestore();
      readFileSpy.mockRestore();
      openSpy.mockRestore();
      syncBuiltinESMExports();
    },
  };
}

const lockLossPoints = (
  [
    { boundary: "loading the saved adapter", file: "adapter", io: "readFile", visit: 1, total: 1 },
    { boundary: "reading the reviewed record", file: "metadata", io: "close", visit: 1, total: 1 },
    {
      boundary: "reading the reviewed adapter digest",
      file: "adapter",
      io: "close",
      visit: 1,
      total: 1,
    },
    {
      boundary: "verifying the reviewed program digest",
      file: "executable",
      io: "open",
      visit: 2,
      total: 2,
    },
    {
      boundary: "reading the reviewed gateway config",
      file: "gateway",
      io: "close",
      visit: 1,
      total: 1,
    },
    ...(
      [
        ["older", "older"],
        ["absent", "older"],
        ["unknown", "older"],
        ["already-live", "exact"],
      ] as const
    ).map(
      ([socketState, hash]) =>
        ({
          boundary: `checking the ${socketState} socket`,
          file: "socket",
          io: "lstat",
          visit: 1,
          total: 1,
          socketState,
          hash,
        }) as const,
    ),
    {
      boundary: "rereading the gateway config before dispatch",
      file: "gateway",
      io: "close",
      visit: 2,
      total: 2,
    },
  ] as const
).map((point) => ({ socketState: "older", hash: "older", ...point }));

describe("reviewed gateway control", () => {
  test.each(decisions)(
    "%s with %s machine, %s hash, %s witness, %s control and admission %s sends %i restart requests",
    async (operation, name, hash, witness, ack, accepts, count, expected) => {
      const box = await sandbox();
      const stub = await gatewayStub(box);
      const { setup, config, paths } = await seedManaged(box, stub.executable);
      const socket = await observedSocket(name, box, setup.socketPath);
      const running = witnessFor(name, hash, witness, setup);
      const restart = vi.fn<Restart>(async (reviewed, lock) => {
        expect(lock.aborted).toBe(false);
        expect(reviewed).toStrictEqual(JSON.parse(await readFile(paths.metadata, "utf8")));
        expect(reviewed.gatewayPath).toBe(paths.gateway);
        expect(digest(await readFile(paths.gateway))).toBe(reviewed.gatewaySha256);
        return ack;
      });
      const connect = vi.fn<(saved: typeof config) => Promise<void>>(async () => admitted(accepts));
      const work = restartAndConnect(
        {
          agentDir: box.agentDir,
          setup,
          activation: operation === "Activate",
          labelOnly: operation === "Apply label",
          control: { running, restart },
        },
        connect,
      );
      const detail = await capturedOutcome(work);
      expect(checkDetail(expected, detail)).toBe(true);
      expect(connect).toHaveBeenCalledTimes(wanted(expected, accepts).calls);
      expect(connect.mock.calls.flat()).toStrictEqual(
        Array.from({ length: wanted(expected, accepts).calls }, () => config),
      );
      expect(restart).toHaveBeenCalledTimes(count);
      expect(stub.calls()).toStrictEqual([["--setup-lock", paths.lock]]);
      expect(frameCount(socket?.frames)).toBe(0);
      const names = await readdir(paths.directory);
      expect(names.filter((file) => file.includes(".restart-"))).toStrictEqual([]);
    },
  );

  test.each([
    [
      "version-one acknowledgment",
      { stdout: '{"version":1,"state":"restart-requested"}\n' },
      "acknowledged",
    ],
    [
      "wrong acknowledgment version",
      { stdout: '{"version":2,"state":"restart-requested"}\n' },
      "uncertain",
    ],
    ["wrong acknowledgment state", { stdout: '{"version":1,"state":"pending"}\n' }, "uncertain"],
    ["additional line", { stdout: '{"version":1,"state":"restart-requested"}\n{}\n' }, "uncertain"],
    ["helper failure", { exitCode: 1 }, "uncertain"],
  ] as const)("the restart helper handles %s without replay", async (_name, reply, expected) => {
    const box = await sandbox();
    const stub = await gatewayStub(box, { restart: reply });
    const { setup, paths } = await seedManaged(box, stub.executable);
    await expect(requestManagedRestart(setup, box.signal)).resolves.toBe(expected);
    const lost = new Error("Lock lost");
    await expect(requestManagedRestart(setup, AbortSignal.abort(lost))).rejects.toBe(lost);
    expect(stub.calls()).toStrictEqual([["--request-restart", paths.gateway]]);
  });

  test.each(lockLossPoints)(
    "Activate reports lock loss during $boundary without dispatching or connecting",
    async ({ file, io, visit, total, socketState, hash }) => {
      const box = await sandbox();
      const { executable, stub, fifo } = await heldSetupLock(box);
      const { setup, paths } = await seedManaged(box, executable);
      const socket = await observedSocket(socketState, box, paths.socket);
      const restart = vi.fn<Restart>().mockResolvedValue("acknowledged");
      const reconnect = vi.fn<Reconnect>().mockResolvedValue(undefined);
      const complete = Promise.withResolvers<Outcome>();
      const screen = activationScreen(
        {
          agentDir: box.agentDir,
          setup,
          reconnect,
          control: {
            restart,
            running: witnessFor(socketState, hash, "open", setup),
          },
        },
        (_title, _steps, run) => {
          void run(() => undefined).then(complete.resolve, complete.reject);
        },
      );
      const watcher = observeSetupLockLoss();
      const files = { ...paths, executable };
      const gate = loseLockAt({ path: files[file], io, visit }, fifo, watcher.lost);
      try {
        new MenuModel(screen).activate("apply");
        const outcome = await complete.promise;
        expect(gate.visits).toStrictEqual(Array.from({ length: total }, () => io));
        expect(gate.lost).toHaveLength(1);
        expect(restart).not.toHaveBeenCalled();
        expect(reconnect).not.toHaveBeenCalled();
        expect(outcome.ok).toBe(false);
        expect(outcome.headline).toContain("the setup lock was lost");
        expect(outcome.next).toContain("Open /peers again to review the saved settings");
        expect(stub.calls()).toStrictEqual([]);
        expect(frameCount(socket?.frames)).toBe(0);
      } finally {
        gate.restore();
        watcher.spy.mockRestore();
      }
    },
  );

  test("unwitnessed Activate forwards the exact reviewed adapter and record with fresh admission", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const { setup, config, paths } = await seedManaged(box, stub.executable);
    const socket = await wirePeer(box, paths.socket);
    const reconnect = vi.fn<Reconnect>(async () => {
      throw new Error("Gateway refused the reviewed generation");
    });
    const restart = vi.fn<Restart>();
    const complete = Promise.withResolvers<Outcome>();
    const screen = activationScreen(
      { agentDir: box.agentDir, setup, reconnect, control: { restart, running: () => undefined } },
      (_title, _steps, run) => {
        void run(() => undefined).then(complete.resolve, complete.reject);
      },
    );
    new MenuModel(screen).activate("apply");
    const result = await complete.promise;
    expect(result.ok).toBe(false);
    expect(result.next).toContain("Running machine ID: unknown; saved machine ID: desk");
    expect(reconnect).toHaveBeenCalledExactlyOnceWith(true, { config, setup });
    expect(restart).not.toHaveBeenCalled();
    expect(socket.frames).toStrictEqual([]);
  });

  test("Activate takes the guarded connect path when a leftover socket refuses connections", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const { setup, config, paths } = await seedManaged(box, stub.executable);
    const oldSocket = join(box.root, "old");
    const listener = await wirePeer(box, oldSocket);
    await rename(oldSocket, paths.socket);
    await listener.close();
    const leftover = await stat(paths.socket);
    expect(leftover.isSocket()).toBe(true);
    const restart = vi.fn<Restart>();
    const connect = vi.fn<(expected: typeof config) => Promise<void>>(async () => {
      await expect(managedLauncher(setup)(Infinity, box.signal)).resolves.toStrictEqual({
        gatewaySha256: setup.gatewaySha256,
      });
      await expect(stub.called(2)).resolves.toStrictEqual(["--managed", "--config", paths.gateway]);
    });
    await expect(
      restartAndConnect(
        {
          agentDir: box.agentDir,
          setup,
          activation: true,
          control: { restart, running: () => undefined },
        },
        connect,
      ),
    ).resolves.toStrictEqual({ detail: skipped });
    expect(connect).toHaveBeenCalledExactlyOnceWith(config);
    expect(restart).not.toHaveBeenCalled();
  });

  test("a rival denied the setup lock can save once the reviewed dispatch has finished", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const { setup, paths } = await seedManaged(box, stub.executable);
    const socket = await wirePeer(box, setup.socketPath);
    const rival = localPlan(
      { ...defaultChoices("desk"), scopeId: "rival", label: "Concurrent" },
      paths.socket,
    );
    const files = [paths.adapter, paths.gateway, paths.metadata];
    const bytes = async () => Promise.all(files.map(async (path) => readFile(path)));
    const before = await bytes();
    let reviewingLock: AbortSignal | undefined;
    const restart = vi.fn<Restart>(async (record, lock) => {
      reviewingLock = lock;
      expect(lock.aborted).toBe(false);
      expect(record).toStrictEqual(setup);
      await stub.configure({ lock: { exitCode: 1 } });
      await expect(saveOwnedPlan(box.agentDir, setup, rival, true)).rejects.toThrow(
        "another Pi is changing the setup",
      );
      await expect(bytes()).resolves.toStrictEqual(before);
      expect(lock.aborted).toBe(false);
      await stub.configure({});
      return "acknowledged";
    });
    await expect(
      restartAndConnect(
        {
          agentDir: box.agentDir,
          setup,
          control: {
            restart,
            running: () => ({ machineId: "desk", gatewaySha256: "d".repeat(64) }),
          },
        },
        async () => {
          expect(reviewingLock?.aborted).toBe(true);
          const saved = await saveOwnedPlan(box.agentDir, setup, rival, true);
          await expect(readFile(paths.metadata, "utf8")).resolves.toBe(
            `${JSON.stringify(saved, null, 2)}\n`,
          );
        },
      ),
    ).resolves.toStrictEqual({ detail: acknowledged });
    expect(restart).toHaveBeenCalledTimes(1);
    await expect(readFile(paths.adapter, "utf8")).resolves.toBe(
      `${JSON.stringify(rival.adapter, null, 2)}\n`,
    );
    await expect(readFile(paths.gateway, "utf8")).resolves.toBe(
      `${JSON.stringify(rival.gateway, null, 2)}\n`,
    );
    expect(socket.frames).toStrictEqual([]);
  });

  test.each(["executable", "adapter", "gateway", "record", "machine", "socket"] as const)(
    "a changed reviewed %s prevents dispatch and connection",
    async (change) => {
      const box = await sandbox();
      const stub = await gatewayStub(box);
      const seed = await seedManaged(box, stub.executable);
      const socket = await wirePeer(box, seed.paths.socket);
      const restart = vi.fn<Restart>();
      const connect = vi.fn<() => Promise<void>>();
      const { reviewed, path, bytes } = await reviewedAfterChange(seed, change);
      await expect(
        restartAndConnect(
          {
            agentDir: box.agentDir,
            setup: reviewed,
            control: {
              restart,
              running: () => ({ machineId: "desk", gatewaySha256: "d".repeat(64) }),
            },
          },
          connect,
        ),
      ).rejects.toThrow(/saved settings changed|no longer matches/u);
      expect(restart).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
      await expect(readFile(path, "utf8")).resolves.toBe(bytes);
      expect(socket.frames).toStrictEqual([]);
    },
  );
  test("a newer gateway saved after Apply commits survives and prevents dispatch", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const { setup, paths } = await seedManaged(box, stub.executable);
    const socket = await wirePeer(box, paths.socket);
    const restart = vi.fn<Restart>();
    const activate = vi.fn<() => Promise<void>>();
    const manage = await manageRoute(box.agentDir, activate, undefined, {
      restart,
      running: () => ({ machineId: "desk", gatewaySha256: setup.gatewaySha256 }),
    });
    assert(manage !== undefined);
    const complete = Promise.withResolvers<Outcome>();
    let newer: ReadonlyArray<string> | undefined;
    const screen = manage((_title, _steps, work) => {
      void work((step) => {
        newer = rivalOnConnect(step, paths);
      }).then(complete.resolve, complete.reject);
    });
    const model = new MenuModel(screen);
    model.activate("label");
    await model.submit("Relabelled");
    model.activate("apply");
    const result = await complete.promise;
    expect(result.ok).toBe(false);
    expect(result.next).toMatch(/the saved settings changed/iu);
    expect(newer).toHaveLength(3);
    await expect(
      Promise.all(
        [paths.adapter, paths.gateway, paths.metadata].map(async (file) => readFile(file, "utf8")),
      ),
    ).resolves.toStrictEqual(newer);
    expect(restart).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    expect(socket.frames).toStrictEqual([]);
  });
});
