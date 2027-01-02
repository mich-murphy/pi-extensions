import assert from "node:assert/strict";
import { fstatSync, lstatSync, readdirSync } from "node:fs";
import fs, { mkdir, open, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { basename, dirname, join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { errnoCode } from "../../../shared/errno.ts";
import { reloadManagedLauncher, setupPaths } from "../../onboarding/backend.js";
import { digest } from "../../onboarding/files.js";
import {
  gatewayEnvironment,
  managedLauncher,
  managedSnapshot,
  requestManagedRestart,
  socketAbsent,
  validateExecutable,
} from "../../onboarding/managed.js";
import type { ManagedSetup } from "../../onboarding/managed.js";
import { refusalText } from "../../onboarding/outcome.js";
import { defaultChoices, localPlan } from "../../onboarding/plan.js";
import { gatewayStub, sandbox, seedManaged, wirePeer } from "./support.js";

const startupRefusal = "The gateway start was cancelled or timed out";

const startupLogs = async (directory: string) => {
  const names = await readdir(directory);
  return names.filter((name) => name.startsWith("startup-"));
};

function hasFileStat(
  prototype: object | null,
  handle: FileHandle,
): prototype is Pick<FileHandle, "stat"> {
  return prototype !== null && "stat" in prototype && prototype.stat === handle.stat;
}

async function observeStartupLog(
  directory: string,
  probePath: string,
  stale: string,
  current: string,
) {
  const probe = await open(probePath, "r");
  try {
    const prototype = Reflect.getPrototypeOf(probe);
    assert(hasFileStat(prototype, probe));
    const original = prototype.stat;
    const observations: Array<{ stalePresent: boolean; currentIsDirectory: boolean }> = [];
    const spy = vi.spyOn(prototype, "stat").mockImplementation(async function (
      this: FileHandle,
      options,
    ) {
      const entries = readdirSync(directory, { withFileTypes: true });
      const log = entries.find(({ name }) => /^startup-[0-9a-f]{24}\.log$/u.test(name));
      if (log !== undefined) {
        const pathStat = lstatSync(join(directory, log.name), { bigint: true });
        const handleStat = fstatSync(this.fd, { bigint: true });
        if (pathStat.dev === handleStat.dev && pathStat.ino === handleStat.ino) {
          observations.push({
            stalePresent: entries.some(({ name }) => name === stale),
            currentIsDirectory: entries.some(
              (entry) => entry.name === current && entry.isDirectory(),
            ),
          });
        }
      }
      return original.call(this, options);
    });
    return {
      observations,
      restore: () => {
        spy.mockRestore();
      },
    };
  } finally {
    await probe.close();
  }
}

async function heldReload(setup: ManagedSetup) {
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<ManagedSetup>();
  return {
    ensure: managedLauncher(setup, async () => {
      entered.resolve(undefined);
      return release.promise;
    }),
    ready: entered.promise,
    release: async () => {
      release.resolve(setup);
    },
    calls: [],
  };
}

async function heldVersion(setup: ManagedSetup, stub: Awaited<ReturnType<typeof gatewayStub>>) {
  return {
    ensure: managedLauncher(setup),
    ready: stub.called(0),
    release: stub.releaseVersion,
    calls: [["--version", "--json"]],
  };
}

function cancel(controller: AbortController) {
  controller.abort();
}

function expire() {
  vi.advanceTimersByTime(10);
}

async function changeGateway(path: string) {
  await writeFile(path, `${await readFile(path, "utf8")}\n`);
}

const startupPhases = [
  "configuration read",
  "directory inspection",
  "directory checked",
  "startup logs pruned",
  "installs pruned",
  "startup log opened",
  "startup log validated",
] as const;

type StartupPhase = (typeof startupPhases)[number];

async function lateStartupFixture() {
  const box = await sandbox();
  const stub = await gatewayStub(box);
  const { paths, setup } = await seedManaged(box, stub.executable);
  const staleLog = join(paths.directory, `startup-${"a".repeat(24)}.log`);
  const recentLog = join(paths.directory, `startup-${"b".repeat(24)}.log`);
  const staleInstall = join(paths.directory, `install-${"c".repeat(24)}`);
  await Promise.all([writeFile(staleLog, ""), writeFile(recentLog, ""), mkdir(staleInstall)]);
  await Promise.all([utimes(staleLog, 0, 0), utimes(recentLog, 1, 1), utimes(staleInstall, 0, 0)]);
  return { box, stub, paths, setup, staleLog, recentLog, staleInstall };
}

type StartupFixture = Awaited<ReturnType<typeof lateStartupFixture>>;

function openedLog(handle: FileHandle) {
  const fd = handle.fd;
  const { dev, ino } = fstatSync(fd, { bigint: true });
  return { handle, fd, dev, ino };
}

type OpenedLog = ReturnType<typeof openedLog>;
type LogStat = Awaited<ReturnType<FileHandle["stat"]>>;

function observeLateStartup(
  fixture: StartupFixture,
  atPhase: (phase: StartupPhase) => Promise<void>,
  changeLogStat: (stat: LogStat) => void = () => undefined,
) {
  const { paths, staleLog, recentLog, staleInstall } = fixture;
  const phases: Array<StartupPhase> = [];
  const logs: Array<OpenedLog> = [];
  const restores: Array<() => void> = [];
  const originalOpen = open;
  const originalLstat = fs.lstat;
  const originalRm = rm;
  let directoryChecks = 0;
  const record = async (phase: StartupPhase) => {
    phases.push(phase);
    await atPhase(phase);
  };
  const openSpy = vi.spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
    const handle = await originalOpen(path, flags, mode);
    if (path === paths.gateway) {
      const originalClose = handle.close.bind(handle);
      const closeSpy = vi.spyOn(handle, "close").mockImplementation(async () => {
        await originalClose();
        await record("configuration read");
      });
      restores.push(() => {
        closeSpy.mockRestore();
      });
    }
    if (
      typeof path === "string" &&
      dirname(path) === paths.directory &&
      path !== staleLog &&
      path !== recentLog &&
      /^startup-[0-9a-f]{24}\.log$/u.test(basename(path))
    ) {
      logs.push(openedLog(handle));
      await record("startup log opened");
      const originalStat = handle.stat.bind(handle);
      const statSpy = vi.spyOn(handle, "stat").mockImplementation(async (options) => {
        const result = await originalStat(options);
        await record("startup log validated");
        changeLogStat(result);
        return result;
      });
      restores.push(() => {
        statSpy.mockRestore();
      });
    }
    return handle;
  });
  const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation(async (path, options) => {
    const result = await originalLstat(path, options);
    if (path === paths.directory) {
      directoryChecks++;
      await record(directoryChecks === 1 ? "directory inspection" : "directory checked");
    }
    return result;
  });
  const rmSpy = vi.spyOn(fs, "rm").mockImplementation(async (path, options) => {
    await originalRm(path, options);
    if (path === staleLog) {
      await record("startup logs pruned");
    }
    if (path === staleInstall) {
      await record("installs pruned");
    }
  });
  syncBuiltinESMExports();
  return {
    phases,
    logs,
    restore: async () => {
      for (const restore of restores) {
        restore();
      }
      rmSpy.mockRestore();
      lstatSpy.mockRestore();
      openSpy.mockRestore();
      syncBuiltinESMExports();
      for (const { handle } of logs) {
        if (handle.fd !== -1) {
          await handle.close();
        }
      }
    },
  };
}

function stopAt(
  target: StartupPhase,
  finish: (controller: AbortController) => void,
  controller: AbortController,
) {
  return async (phase: StartupPhase) => {
    if (phase === target) {
      finish(controller);
    }
  };
}

function stillOwnsDescriptor({ fd, dev, ino }: OpenedLog): boolean {
  try {
    const current = fstatSync(fd, { bigint: true });
    return current.dev === dev && current.ino === ino;
  } catch (error) {
    if (errnoCode(error) === "EBADF") {
      return false;
    }
    throw error;
  }
}

async function expectClosedLog(logs: ReadonlyArray<OpenedLog>) {
  expect(logs).toHaveLength(1);
  const [log] = logs;
  assert(log !== undefined);
  expect(stillOwnsDescriptor(log)).toBe(false);
  expect(log.handle.fd).toBe(-1);
  await expect(log.handle.stat()).rejects.toHaveProperty("code", "EBADF");
}

async function keepExecutable(_fixture: StartupFixture) {
  return undefined;
}

function beforeSpawn(fixture: StartupFixture, prepare: (fixture: StartupFixture) => Promise<void>) {
  return async (phase: StartupPhase) => {
    if (phase === "startup log validated") {
      await prepare(fixture);
    }
  };
}

async function unlinkExecutable(fixture: StartupFixture) {
  await rm(fixture.stub.executable);
}

async function expectLaunch(
  work: ReturnType<ReturnType<typeof managedLauncher>>,
  fixture: StartupFixture,
) {
  await expect(work).resolves.toStrictEqual({ gatewaySha256: fixture.setup.gatewaySha256 });
}

async function expectManagedCall(fixture: StartupFixture) {
  await expect(fixture.stub.called(1)).resolves.toStrictEqual([
    "--managed",
    "--config",
    fixture.paths.gateway,
  ]);
}

async function expectSpawnError(
  work: ReturnType<ReturnType<typeof managedLauncher>>,
  fixture: StartupFixture,
) {
  await expect(work).rejects.toMatchObject({
    code: "ENOENT",
    syscall: `spawn ${fixture.stub.executable}`,
  });
}

async function expectNoManagedCall(fixture: StartupFixture) {
  expect(fixture.stub.calls()).toStrictEqual([["--version", "--json"]]);
}

function abortDuringConnect(duringConnect: boolean, controller: AbortController) {
  if (duringConnect) {
    controller.abort();
  }
}

const finishModes = [
  ["cancellation", cancel],
  ["deadline equality", expire],
] as const;
const lateChecks = [
  "configuration read",
  "directory checked",
  "startup logs pruned",
  "installs pruned",
] as const;

describe("managed startup", () => {
  test("a reachable socket returns each demand's single reloaded hash without launch work", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const { paths, setup } = await seedManaged(box, stub.executable);
    const stale = join(paths.directory, `install-${"a".repeat(24)}`);
    await mkdir(stale);
    await utimes(stale, 0, 0);
    await wirePeer(box, setup.socketPath);
    const next = "d".repeat(64);
    const reload = vi
      .fn<() => Promise<ManagedSetup>>()
      .mockResolvedValueOnce(setup)
      .mockResolvedValue({ ...setup, gatewaySha256: next });
    const ensure = managedLauncher(setup, reload);
    await expect(ensure(Infinity, box.signal)).resolves.toStrictEqual({
      gatewaySha256: setup.gatewaySha256,
    });
    expect(reload).toHaveBeenCalledTimes(1);
    await expect(ensure(Infinity, box.signal)).resolves.toStrictEqual({ gatewaySha256: next });
    expect(reload).toHaveBeenCalledTimes(2);
    expect(stub.calls()).toStrictEqual([]);
    await expect(startupLogs(paths.directory)).resolves.toStrictEqual([]);
    const staleStat = await stat(stale);
    expect(staleStat.isDirectory()).toBe(true);
  });

  test.each([
    ["cancellation after reload", heldReload, cancel, 0],
    ["deadline equality after reload", heldReload, expire, 0],
    ["cancellation during version check", heldVersion, cancel, 1],
    ["deadline equality during version check", heldVersion, expire, 1],
  ] as const)(
    "%s refuses startup without changing settings or creating a log",
    async (_name, hold, finishDemand, probes) => {
      const box = await sandbox();
      const stub = await gatewayStub(box, { version: { hold: true } });
      const { paths, setup } = await seedManaged(box, stub.executable);
      const before = await readFile(paths.gateway);
      const controller = new AbortController();
      const subscribe = vi.spyOn(controller.signal, "addEventListener");
      vi.useFakeTimers({ toFake: ["performance"] });
      try {
        const { ensure, ready, release, calls } = await hold(setup, stub);
        await Promise.all([
          expect(ensure(10, controller.signal)).rejects.toThrow(startupRefusal),
          (async () => {
            await ready;
            finishDemand(controller);
            await release();
          })(),
        ]);
        expect(subscribe).toHaveBeenCalledTimes(probes);
        expect(stub.calls()).toStrictEqual(calls);
        await expect(startupLogs(paths.directory)).resolves.toStrictEqual([]);
        await expect(readFile(paths.gateway)).resolves.toStrictEqual(before);
      } finally {
        subscribe.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  test.each([
    ["changed", changeGateway],
    ["missing", rm],
  ] as const)("%s saved gateway bytes during the probe prevent startup", async (_name, change) => {
    const box = await sandbox();
    const stub = await gatewayStub(box, { version: { hold: true } });
    const { paths, setup } = await seedManaged(box, stub.executable);
    await Promise.all([
      expect(managedLauncher(setup)(Infinity, box.signal)).rejects.toThrow(
        "gateway.json changed since setup",
      ),
      (async () => {
        await stub.called(0);
        await change(paths.gateway);
        await stub.releaseVersion();
      })(),
    ]);
    expect(stub.calls()).toStrictEqual([["--version", "--json"]]);
    await expect(startupLogs(paths.directory)).resolves.toStrictEqual([]);
  });

  test.each(finishModes)(
    "%s during version checking refuses before using competing gateway bytes",
    async (_mode, finish) => {
      const box = await sandbox();
      const stub = await gatewayStub(box, { version: { hold: true } });
      const { setup, paths } = await seedManaged(box, stub.executable);
      const controller = new AbortController();
      const rival = "{}\n";
      vi.useFakeTimers({ toFake: ["performance"] });
      try {
        await Promise.all([
          expect(managedLauncher(setup)(10, controller.signal)).rejects.toThrow(startupRefusal),
          (async () => {
            await stub.called(0);
            finish(controller);
            await writeFile(paths.gateway, rival);
            await stub.releaseVersion();
          })(),
        ]);
        expect(stub.calls()).toStrictEqual([["--version", "--json"]]);
        await expect(readFile(paths.gateway, "utf8")).resolves.toBe(rival);
        await expect(startupLogs(paths.directory)).resolves.toStrictEqual([]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test.each(finishModes)(
    "%s at the reachability result refuses even a reachable gateway",
    async (_mode, finish) => {
      const box = await sandbox();
      const stub = await gatewayStub(box);
      const { paths, setup } = await seedManaged(box, stub.executable);
      await wirePeer(box, paths.socket);
      const controller = new AbortController();
      const remove = controller.signal.removeEventListener.bind(controller.signal);
      const observe = vi
        .spyOn(controller.signal, "removeEventListener")
        .mockImplementation((...args) => {
          remove(...args);
          finish(controller);
        });
      vi.useFakeTimers({ toFake: ["performance"] });
      try {
        await expect(managedLauncher(setup)(10, controller.signal)).rejects.toThrow(startupRefusal);
        expect(observe).toHaveBeenCalledExactlyOnceWith("abort", expect.any(Function));
        expect(stub.calls()).toStrictEqual([]);
        await expect(startupLogs(paths.directory)).resolves.toStrictEqual([]);
      } finally {
        observe.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  test.each(
    lateChecks.flatMap((phase) => finishModes.map(([mode, finish]) => ({ phase, mode, finish }))),
  )("$mode after $phase stops before the next startup phase", async ({ phase, finish }) => {
    const fixture = await lateStartupFixture();
    const controller = new AbortController();
    const observed = observeLateStartup(fixture, stopAt(phase, finish, controller));
    vi.useFakeTimers({ now: 2_000_000_000_000, toFake: ["Date", "performance"] });
    try {
      await expect(managedLauncher(fixture.setup)(10, controller.signal)).rejects.toThrow(
        startupRefusal,
      );
      expect(observed.phases).toStrictEqual(
        startupPhases.slice(0, startupPhases.indexOf(phase) + 1),
      );
      expect(observed.logs).toStrictEqual([]);
      expect(fixture.stub.calls()).toStrictEqual([["--version", "--json"]]);
    } finally {
      await observed.restore();
      vi.useRealTimers();
    }
  });

  test.each(finishModes)(
    "%s after the startup log is validated closes it without launching",
    async (_mode, finish) => {
      const fixture = await lateStartupFixture();
      const controller = new AbortController();
      const observed = observeLateStartup(
        fixture,
        stopAt("startup log validated", finish, controller),
      );
      vi.useFakeTimers({ now: 2_000_000_000_000, toFake: ["Date", "performance"] });
      try {
        await expect(managedLauncher(fixture.setup)(10, controller.signal)).rejects.toThrow(
          startupRefusal,
        );
        expect(observed.phases).toStrictEqual(startupPhases);
        await expectClosedLog(observed.logs);
        expect(fixture.stub.calls()).toStrictEqual([["--version", "--json"]]);
      } finally {
        await observed.restore();
        vi.useRealTimers();
      }
    },
  );

  test.each([
    {
      outcome: "a successful launch",
      prepare: keepExecutable,
      check: expectLaunch,
      calls: expectManagedCall,
    },
    {
      outcome: "a spawn error",
      prepare: unlinkExecutable,
      check: expectSpawnError,
      calls: expectNoManagedCall,
    },
  ])("the parent closes the startup log after $outcome", async ({ prepare, check, calls }) => {
    const fixture = await lateStartupFixture();
    const observed = observeLateStartup(fixture, beforeSpawn(fixture, prepare));
    vi.useFakeTimers({ now: 2_000_000_000_000, toFake: ["Date"] });
    try {
      await check(managedLauncher(fixture.setup)(Infinity, fixture.box.signal), fixture);
      expect(observed.phases).toStrictEqual(startupPhases);
      await expectClosedLog(observed.logs);
      await calls(fixture);
    } finally {
      await observed.restore();
      vi.useRealTimers();
    }
  });

  test.each([
    {
      name: "not a regular file",
      change: (log: LogStat) => {
        log.isFile = () => false;
      },
    },
    {
      name: "wrong owner",
      change: (log: LogStat) => {
        log.uid = -1;
      },
    },
    {
      name: "group-readable",
      change: (log: LogStat) => {
        log.mode = Number(log.mode) | 0o040;
      },
    },
  ])("a log that is $name is closed without starting the gateway", async ({ change }) => {
    const fixture = await lateStartupFixture();
    const observed = observeLateStartup(fixture, async () => undefined, change);
    vi.useFakeTimers({ now: 2_000_000_000_000, toFake: ["Date"] });
    try {
      await expect(managedLauncher(fixture.setup)(Infinity, fixture.box.signal)).rejects.toThrow(
        /startup log is not private/u,
      );
      await expectClosedLog(observed.logs);
      expect(fixture.stub.calls()).toStrictEqual([["--version", "--json"]]);
    } finally {
      await observed.restore();
      vi.useRealTimers();
    }
  });

  test.each([false, true])(
    "a blocked socket probe closes before reporting cancellation (during connect: %s)",
    async (duringConnect) => {
      const box = await sandbox();
      const stub = await gatewayStub(box);
      const { setup, paths } = await seedManaged(box, stub.executable);
      const probe = new net.Socket();
      const controller = new AbortController();
      const connect = vi.spyOn(net, "createConnection").mockImplementation(() => {
        abortDuringConnect(duringConnect, controller);
        return probe;
      });
      syncBuiltinESMExports();
      try {
        const starting = managedLauncher(setup)(Infinity, controller.signal);
        void starting.catch(() => undefined);
        controller.abort();
        const closedOnAbort = probe.destroyed;
        probe.emit("error", new Error("test ended the probe"));
        await expect(starting).rejects.toThrow(startupRefusal);
        expect(closedOnAbort).toBe(true);
        expect(connect).toHaveBeenCalledExactlyOnceWith(paths.socket);
        expect(stub.calls()).toStrictEqual([]);
        await expect(startupLogs(paths.directory)).resolves.toStrictEqual([]);
      } finally {
        probe.destroy();
        connect.mockRestore();
        syncBuiltinESMExports();
      }
    },
  );

  test("a blocked socket probe reaches its own deadline, closes, and checks the program before launch", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box, { version: { name: "not-a-gateway" } });
    const { setup, paths } = await seedManaged(box, stub.executable);
    const probe = new net.Socket();
    const timer = vi.spyOn(probe, "setTimeout");
    const connect = vi.spyOn(net, "createConnection").mockReturnValue(probe);
    syncBuiltinESMExports();
    try {
      const starting = managedLauncher(setup)(Infinity, box.signal);
      probe.emit("timeout");
      const closedOnTimeout = probe.destroyed;
      probe.emit("error", new Error("test ended the probe"));
      await expect(starting).rejects.toMatchObject({
        reason: "the gateway program is out of date",
      });
      expect(timer).toHaveBeenCalledExactlyOnceWith(150, expect.any(Function));
      expect(closedOnTimeout).toBe(true);
      expect(stub.calls()).toStrictEqual([["--version", "--json"]]);
      await expect(startupLogs(paths.directory)).resolves.toStrictEqual([]);
    } finally {
      probe.destroy();
      connect.mockRestore();
      syncBuiltinESMExports();
    }
  });

  test("an overdue launch does not probe or start a gateway; ENOTDIR is not an absent socket", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const { setup, paths } = await seedManaged(box, stub.executable);
    await expect(socketAbsent(join(paths.gateway, "socket"))).resolves.toBe(false);
    await expect(managedLauncher(setup)(-1, box.signal)).rejects.toThrow(startupRefusal);
    expect(stub.calls()).toStrictEqual([]);
    await expect(startupLogs(paths.directory)).resolves.toStrictEqual([]);
  });

  test("gateway probe, restart and launch do not inherit unrelated environment, and launch starts at root", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const { setup, paths } = await seedManaged(box, stub.executable);
    const settings = `${stub.executable}.settings`;
    const original = await readFile(settings, "utf8");
    const launchDirectory = join(box.root, "launch-directory");
    await writeFile(
      settings,
      `case "$1" in
  --managed)
    if [ -n "\${PEERS_TEST_PRIVATE-}" ]; then
      printf 'inherited unrelated environment\n' > "${launchDirectory}"
    else
      pwd > "${launchDirectory}"
    fi ;;
  *) test -z "\${PEERS_TEST_PRIVATE-}" || exit 68 ;;
esac
${original}`,
    );
    box.setEnv("PEERS_TEST_PRIVATE", "must stay in parent");
    await expect(managedSnapshot(setup)).resolves.toMatchObject({ state: "disabled" });
    await expect(requestManagedRestart(setup, box.signal)).resolves.toBe("acknowledged");
    await expect(managedLauncher(setup)(Infinity, box.signal)).resolves.toStrictEqual({
      gatewaySha256: setup.gatewaySha256,
    });
    await expect(stub.called(3)).resolves.toStrictEqual(["--managed", "--config", paths.gateway]);
    await expect(readFile(launchDirectory, "utf8")).resolves.toBe("/\n");
  });

  test("startup prunes a stale install before opening the log and keeps the reloaded executable", async () => {
    const box = await sandbox();
    const paths = setupPaths(box.agentDir);
    const original = await gatewayStub(box);
    const { setup } = await seedManaged(box, original.executable);
    const staleName = `repair-install-${"a".repeat(24)}`;
    const currentName = `install-${"b".repeat(24)}`;
    const stale = join(paths.directory, staleName);
    const current = join(paths.directory, currentName);
    const stub = await gatewayStub(box, { version: { hold: true } }, join(current, "gateway"));
    await mkdir(stale);
    await Promise.all([utimes(stale, 0, 0), utimes(current, 0, 0)]);
    const ensure = managedLauncher(setup, async () => ({ ...setup, executable: stub.executable }));
    const observer = await observeStartupLog(
      paths.directory,
      paths.gateway,
      staleName,
      currentName,
    );
    try {
      const starting = ensure(Infinity, box.signal);
      await stub.called(0);
      await stub.releaseVersion();
      await expect(starting).resolves.toStrictEqual({ gatewaySha256: setup.gatewaySha256 });
      expect(observer.observations).toStrictEqual([
        { stalePresent: false, currentIsDirectory: true },
      ]);
    } finally {
      observer.restore();
    }
    await expect(stub.called(1)).resolves.toStrictEqual(["--managed", "--config", paths.gateway]);
    const currentStat = await stat(stub.executable);
    expect(currentStat.isFile()).toBe(true);
    const logs = await startupLogs(paths.directory);
    expect(logs).toHaveLength(1);
    const [log] = logs;
    assert(log !== undefined);
    const logStat = await stat(join(paths.directory, log));
    expect(logStat.mode & 0o777).toBe(0o600);
    expect(original.calls()).toStrictEqual([]);
  });

  const required = [
    "managed-on-demand-v1",
    "setup-lock-v1",
    "config-generation-v1",
    "gateway-control-v1",
  ];

  test.each([
    { name: "wrong name", version: { name: "gateway" } },
    { name: "wrong wire", version: { wireVersions: [1] } },
    ...required.map((capability) => ({
      name: `missing ${capability}`,
      version: { capabilities: required.filter((value) => value !== capability) },
    })),
  ])("$name refuses a cold launch with upgrade advice", async ({ version }) => {
    const box = await sandbox();
    const stub = await gatewayStub(box, { version });
    const { paths, setup } = await seedManaged(box, stub.executable);
    const failure = await managedLauncher(setup)(Infinity, box.signal).catch(
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      fix: "Update pi-extensions, then choose Setup in /peers",
    });
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain("out of date");
    expect(stub.calls()).toStrictEqual([["--version", "--json"]]);
    await expect(startupLogs(paths.directory)).resolves.toStrictEqual([]);
  });

  test("the gateway version probe bounds its output at exactly 16384 bytes", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const base = {
      name: "pi-gateway",
      version: "0.1.0",
      wireVersions: [2],
      capabilities: [...required, ""],
    };
    const overhead = Buffer.byteLength(`${JSON.stringify(base)}\n`);
    await stub.configure({
      version: { capabilities: [...required, "x".repeat(16_384 - overhead)] },
    });
    await expect(validateExecutable(stub.executable)).resolves.toBeUndefined();
    await stub.configure({
      version: { capabilities: [...required, "x".repeat(16_385 - overhead)] },
    });
    await expect(validateExecutable(stub.executable)).rejects.toHaveProperty(
      "code",
      "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    );
    expect(stub.calls()).toStrictEqual([
      ["--version", "--json"],
      ["--version", "--json"],
    ]);
  });

  test("gateway commands only inherit HOME and use a fixed PATH and locale", async () => {
    const box = await sandbox();
    box.setEnv("PEERS_TEST_PRIVATE", "not inherited");
    box.setEnv("PATH", box.root);
    box.setEnv("LANG", "different");
    expect(gatewayEnvironment()).toStrictEqual({
      PATH: "/usr/bin:/bin",
      LANG: "C",
      HOME: box.home,
    });
    box.setEnv("HOME", undefined);
    expect(gatewayEnvironment()).toStrictEqual({ PATH: "/usr/bin:/bin", LANG: "C" });
  });

  test("the remote version probe requires the Tailscale identity capability and an absolute program", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box, { version: { capabilities: required } });
    const remote = [...required, "tailscale-identity-v1"];
    await expect(validateExecutable("gateway", remote)).rejects.toThrow("not absolute");
    await expect(validateExecutable(stub.executable, remote)).rejects.toThrow("out of date");
    await stub.configure({ version: { capabilities: remote } });
    await expect(validateExecutable(stub.executable, remote)).resolves.toBeUndefined();
    expect(stub.calls()).toStrictEqual([
      ["--version", "--json"],
      ["--version", "--json"],
    ]);
  });

  test.each([
    ["machine different-host", { machineId: "different-host" }, "", [], false],
    ["scope different", { scopeId: "different" }, "", [], false],
    ["socket moved", {}, "different.sock", [], false],
    ["record has old socket", {}, "different.sock", [], false],
    ["record has wrong gateway path", {}, "different.sock", [], false],
    ["push removed", { permissions: ["discover"] }, "", [], false],
    ["same settings", {}, "", [], true],
    ["label only", { label: "New label" }, "", [], true],
    ["push added", { permissions: ["discover", "push"] }, "", ["discover"], true],
  ] as const)(
    "a surviving launcher checks compatibility when %s is saved",
    async (name, change, moved, narrowed, compatible) => {
      const box = await sandbox();
      const old = await gatewayStub(box);
      const next = await gatewayStub(box);
      const paths = setupPaths(box.agentDir);
      const choices = { ...defaultChoices("desk"), ...initialPermissions(narrowed) };
      const { config, setup } = await seedManaged(box, old.executable, {
        plan: localPlan(choices, paths.socket),
      });
      const ensure = reloadManagedLauncher(box.agentDir, config, setup);
      const socket = launcherSocket(box.root, moved, paths.socket);
      const plan = localPlan({ ...choices, ...change }, socket);
      const adapter = JSON.stringify(plan.adapter);
      const gateway = JSON.stringify(plan.gateway);
      await Promise.all([
        writeFile(paths.adapter, adapter),
        writeFile(paths.gateway, gateway),
        writeFile(
          paths.metadata,
          JSON.stringify({
            ...setup,
            executable: next.executable,
            ...launcherRecordPaths(name, paths, socket),
            adapterSha256: digest(adapter),
            gatewaySha256: digest(gateway),
          }),
        ),
        rm(old.executable),
      ]);
      const outcome = await checkCompatibility(compatible, ensure(Infinity, box.signal), next);
      expect(outcome).toStrictEqual(
        compatibilityExpected(
          compatible,
          digest(gateway),
          paths.gateway,
          name.startsWith("record"),
        ),
      );
    },
  );
});

function launcherRecordPaths(name: string, paths: ReturnType<typeof setupPaths>, socket: string) {
  return {
    socketPath: name === "record has old socket" ? paths.socket : socket,
    gatewayPath:
      name === "record has wrong gateway path" ? `${paths.gateway}.wrong` : paths.gateway,
  };
}

function launcherSocket(root: string, moved: string, original: string) {
  return moved === "" ? original : join(root, moved);
}

function initialPermissions(permissions: ReadonlyArray<"discover">) {
  return permissions.length === 0 ? {} : { permissions };
}

async function checkCompatibility(
  compatible: boolean,
  starting: ReturnType<ReturnType<typeof managedLauncher>>,
  next: Awaited<ReturnType<typeof gatewayStub>>,
) {
  const result = await starting.then(
    (value) => value,
    (error: unknown) => refusalText(error instanceof Error ? error : undefined, String(error)),
  );
  if (compatible && typeof result !== "string") {
    await next.called(1);
  }
  return { result, calls: next.calls() };
}

function compatibilityExpected(compatible: boolean, hash: string, path: string, invalid: boolean) {
  return compatible
    ? {
        result: { gatewaySha256: hash },
        calls: [
          ["--version", "--json"],
          ["--managed", "--config", path],
        ],
      }
    : {
        result: invalid
          ? "Error: The saved setup record is invalid"
          : "Peers settings changed after this Pi connected. Start a new Pi session to use the saved settings.",
        calls: [],
      };
}
