import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  lstat,
  copyFile,
  chmod,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdtempSocket } from "../../../test-support/socket-temp-dir.js";
import { GatewayClient } from "../adapter/client.js";
import { loadConfiguration } from "../adapter/config.js";
import type { Delay } from "../adapter/send.js";
import { AdapterSession } from "../adapter/session.js";
import { registerTools } from "../adapter/tools.js";
import { ConnectionFailureError, freshId } from "../adapter/transport.js";
import type { SetupBackend } from "../onboarding/backend.js";
import {
  applyLocal,
  inspectSetup,
  readManaged,
  reloadManagedLauncher,
  resetLocal,
  setupPaths,
} from "../onboarding/backend.js";
import type { DialogContext } from "../onboarding/dialog.js";
import { managedLauncher } from "../onboarding/managed.js";
import type { LocalPlan } from "../onboarding/plan.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import { parseJson } from "../onboarding/schema.js";
import { saveOwnedPlan } from "../onboarding/update.js";
import type { ActivatePlan } from "../onboarding/upgrade.js";
import { toolRecorder } from "./adapter-tool-fixture.js";
import {
  builtGateway,
  nativeIncarnation,
  nativeParticipants,
  setupCommand,
} from "./onboarding-fixtures.js";

let executable: string;
let root: string;
let agent: string;
let participants: ReturnType<typeof nativeParticipants>;
let cleanupFailure: { cause: unknown } | undefined;

function backend() {
  return { acquire: vi.fn<SetupBackend["acquire"]>(async () => executable) };
}

function plan() {
  return localPlan(defaultChoices("Native Host"), setupPaths(agent).socket);
}

function ui(
  answers: Array<string | undefined>,
  mode: DialogContext["mode"] = "rpc",
): DialogContext {
  const select = vi.fn<DialogContext["ui"]["select"]>(
    async (_title: string, options: Array<string>) => {
      const answer = answers.shift();

      return answer === "APPLY" ? options.find((item) => item.startsWith("Apply —")) : answer;
    },
  );

  return {
    mode,
    signal: undefined,
    hasUI: mode === "rpc" || mode === "tui",
    ui: {
      select,
      input: vi.fn<DialogContext["ui"]["input"]>(),
      notify: vi.fn<DialogContext["ui"]["notify"]>(),
    },
  };
}

async function until(
  check: () => Promise<boolean>,
  milliseconds = 5000,
  diagnostic: () => Promise<string> = async () => "",
) {
  const deadline = performance.now() + milliseconds;

  while (!(await check())) {
    if (performance.now() >= deadline) {
      throw new Error(`Native condition deadline exceeded: ${await diagnostic()}`);
    }

    await delay(25);
  }
}

function client(
  config: NonNullable<Awaited<ReturnType<typeof loadConfiguration>>>,
  ensureGateway: ReturnType<typeof managedLauncher>,
) {
  return participants.own(
    new GatewayClient({
      config,
      peer: {
        machineId: config.machineId,
        sessionId: freshId(),
        runtimeNonce: freshId(),
      },
      incoming: () => {
        throw new Error("No unsolicited request expected");
      },
      statusChanged: () => undefined,
      ensureGateway,
    }),
  );
}

describe("actual setup plan/apply lifecycle", () => {
  beforeEach(async () => {
    if (cleanupFailure !== undefined) {
      throw new Error("Prior native cleanup failed; refusing a new fixture", cleanupFailure);
    }

    participants = nativeParticipants();
    root = await mkdtempSocket("pc-");
    agent = join(root, "agent");
    executable = join(root, "pi-gateway");
    await copyFile(builtGateway, executable);
    await chmod(executable, 0o500);
    vi.stubEnv("HOME", root);
  });
  afterEach(async () => {
    if (cleanupFailure !== undefined) {
      return;
    }

    try {
      await participants.close();
      await until(async () => !existsSync(setupPaths(agent).socket), 12_000);
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    } catch (error) {
      cleanupFailure = { cause: error };
      throw error;
    }
  }, 80_000);
  test("cancel and forged attended RPC selection leave no directories, acquisition or runtime", async () => {
    for (const answer of [undefined, "forged-option"]) {
      const injected = backend();
      const activate = vi.fn<ActivatePlan>();
      await setupCommand(agent, ui([answer]), activate, {
        backend: injected,
        description: "Test backend: validated native binary",
      });
      expect(injected.acquire).not.toHaveBeenCalled();
      expect(activate).not.toHaveBeenCalled();
      expect(existsSync(agent)).toBe(false);
    }
  });
  test("final review cancellation and print/JSON refuse effects", async () => {
    const injected = backend();
    await setupCommand(
      agent,
      ui(["Local only — no remote connections (recommended)", "Cancel — no changes"]),
      vi.fn<ActivatePlan>(),
      { backend: injected, description: "Test backend" },
    );
    expect(existsSync(agent)).toBe(false);

    for (const mode of ["print", "json"] as const) {
      await expect(setupCommand(agent, ui([], mode), vi.fn())).rejects.toThrow("attended RPC");
    }

    expect(injected.acquire).not.toHaveBeenCalled();
  });
  test("custom and dangling symlink configurations are preserved", async () => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(agent);
    const path = setupPaths(agent).adapter;
    await symlink(join(root, "missing"), path);
    const injected = backend();
    await setupCommand(agent, ui([]), vi.fn<ActivatePlan>(), {
      backend: injected,
      description: "Test",
    });
    await expect(isLink(path)).resolves.toBe(true);
    expect(injected.acquire).not.toHaveBeenCalled();
  });
  test("apply validates real native version, private projections and metadata; reset archives without credential deletion; reinstall reuses verified executable", async () => {
    expect(existsSync(executable), "Build the real native gateway before onboarding tests").toBe(
      true,
    );
    const injected = backend();
    const selected = plan();
    const setup = await applyLocal(agent, selected, injected, () => undefined);
    await expect(readManaged(agent, selected.adapter)).resolves.toStrictEqual(setup);
    await expect(fileMode(setupPaths(agent).adapter)).resolves.toBe(0o600);
    await expect(fileMode(join(setup.socketPath, ".."))).resolves.toBe(0o700);
    const sentinel = join(setupPaths(agent).directory, "revocation-floor.json");
    await writeFile(sentinel, "never delete");
    await resetLocal(agent);
    await expect(loadConfiguration(agent)).resolves.toBeUndefined();
    await expect(readFile(sentinel, "utf8")).resolves.toBe("never delete");
    await expect(hasBackup(agent)).resolves.toBe(true);
    await applyLocal(agent, selected, injected, () => undefined);
    expect(injected.acquire).toHaveBeenCalledTimes(1);
  });
  test("concurrent custom config wins create-only CAS, and externally changed setup is not reset", async () => {
    const selected = plan();
    const injected = backend();
    injected.acquire.mockImplementation(async () => {
      await writeFile(setupPaths(agent).adapter, "external");

      return executable;
    });
    await expect(applyLocal(agent, selected, injected, () => undefined)).rejects.toThrow(
      "already set up",
    );
    await expect(readFile(setupPaths(agent).adapter, "utf8")).resolves.toBe("external");
    await expect(resetLocal(agent)).rejects.toThrow("setup never finished");
    await expect(pendingSetup(agent)).resolves.toBe(false);
  });
  test("interrupted acquisition is explicitly recoverable and does not enable participation", async () => {
    await expect(
      applyLocal(
        agent,
        plan(),
        {
          acquire: async () => {
            throw new Error("offline");
          },
        },
        () => undefined,
      ),
    ).rejects.toThrow("offline");
    await expect(loadConfiguration(agent)).resolves.toBeUndefined();
    await expect(pendingSetup(agent)).resolves.toBe(false);
    await expect(resetLocal(agent)).rejects.toThrow("setup never finished");
    await expect(pendingSetup(agent)).resolves.toBe(false);
    await applyLocal(agent, plan(), backend(), () => undefined);
  });
  test("two native participants share detached singleton; first close retains gateway, last close exits", async () => {
    const selected = plan();
    const setup = await applyLocal(agent, selected, backend(), () => undefined);
    const ensure = managedLauncher(setup);
    const first = client(selected.adapter, ensure);
    const second = client(selected.adapter, ensure);

    try {
      await Promise.all([first.reconnect(), second.reconnect()]);
      const roster = await first.discover(selected.adapter.scopeIds, false);
      expect(roster.outcome.tag).toBe("ok");
      first.close();
      await delay(900);
      expect(second.status().connected).toBe(true);
      second.close();
      await until(async () => !existsSync(setup.socketPath));
    } finally {
      first.close();
      second.close();
      await until(async () => !existsSync(setup.socketPath), 12_000);
    }
  });
  test(
    "native gateway crash recovers with surviving clients and unchanged peer identities",
    async ({ annotate }) =>
      participants.run(async () => {
        const started = performance.now();
        const selected = plan();
        const setup = await applyLocal(agent, selected, backend(), () => undefined);
        const ensure = managedLauncher(setup);
        const first = client(selected.adapter, ensure);
        const second = client(selected.adapter, ensure);

        const child = spawn(executable, ["--managed", "--config", setup.gatewayPath], {
          stdio: ["ignore", "pipe", "pipe"],
        });

        let ready = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          ready += chunk;
        });

        try {
          await until(
            async () => ready.includes("\n"),
            5000,
            async () => `ready JSON; exit=${child.exitCode}/${child.signalCode}; output=${ready}`,
          );
          const announcement = readyAnnouncement(ready);
          expect(announcement).toMatchObject({
            event: "ready",
            socketPath: setup.socketPath,
            machineId: selected.adapter.machineId,
          });
          await annotate(
            `ready JSON at ${Math.round(performance.now() - started)}ms`,
            "native-phase",
          );
          await Promise.all([first.reconnect(), second.reconnect()]);
          await annotate(
            `two registrations at ${Math.round(performance.now() - started)}ms`,
            "native-phase",
          );
          const oldSocket = await nativeIncarnation(setup.socketPath);
          expect(oldSocket).toBeDefined();
          const exited = once(child, "exit", { signal: AbortSignal.timeout(5000) });
          child.kill("SIGKILL");
          await exited;
          await until(
            async () => replacementConnected(setup.socketPath, oldSocket, first, second),
            10_000,
            async () =>
              JSON.stringify({
                phase: "replacement registration",
                oldSocket,
                currentSocket: await nativeIncarnation(setup.socketPath),
                first: first.status(),
                second: second.status(),
              }),
          );
          await annotate(
            `replacement registered at ${Math.round(performance.now() - started)}ms`,
            "native-phase",
          );
          const roster = await first.discover(selected.adapter.scopeIds, false);
          expect(roster.outcome.tag).toBe("ok");
        } finally {
          child.kill("SIGTERM");
          first.close();
          second.close();
          await until(async () => childExited(child));
          await until(async () => !existsSync(setup.socketPath), 12_000);
        }
      }),
    40_000,
  );
  test("gateway drift preflight refuses reset before disabling adapter", async () => {
    await applyLocal(agent, plan(), backend(), () => undefined);
    const paths = setupPaths(agent);
    const before = await readFile(paths.adapter);
    await writeFile(paths.gateway, "external gateway bytes");
    await expect(resetLocal(agent)).rejects.toThrow("gateway.json was edited by hand");
    await expect(readFile(paths.adapter)).resolves.toStrictEqual(before);
    expect(existsSync(join(paths.directory, "reset.json"))).toBe(false);
  });
  test("a completed write is reported as committed if the lock holder exits before return", async () => {
    const { withSetupLock } = await import("../onboarding/files.js");
    await applyLocal(agent, plan(), backend(), () => undefined);
    const helper = join(root, "late-lock");
    const pidFile = join(root, "holder-pid");
    const destination = join(root, "committed");
    await writeFile(
      helper,
      [
        "#!/bin/sh",
        `echo $$ > '${pidFile}'`,
        `echo '{"version":1,"state":"locked"}'`,
        "IFS= read -r line",
        "",
      ].join("\n"),
      { mode: 0o500 },
    );
    const save = withSetupLock(setupPaths(agent).lock, helper, async (signal) => {
      const exited = Promise.withResolvers<undefined>();
      signal.addEventListener(
        "abort",
        () => {
          exited.resolve(undefined);
        },
        { once: true },
      );
      const pid = Number(await readFile(pidFile, "utf8"));
      await writeFile(destination, "new settings");
      process.kill(pid, "SIGKILL");
      await exited.promise;

      return "saved";
    });
    await expect(save).resolves.toBe("saved");
    await expect(readFile(destination, "utf8")).resolves.toBe("new settings");
  });
  test("SIGKILL releases retained native lock and two recovery contenders serialize without replacing its inode", async () => {
    const { withSetupLock } = await import("../onboarding/files.js");
    await applyLocal(agent, plan(), backend(), () => undefined);
    const path = setupPaths(agent).lock;
    const holder = spawn(executable, ["--setup-lock", path], { stdio: ["pipe", "pipe", "pipe"] });
    await once(holder.stdout, "data");
    const lockInode = await inode(path);
    holder.kill("SIGKILL");
    await once(holder, "exit");

    const results = await Promise.allSettled([
      withSetupLock(path, executable, async () => {
        await delay(150);

        return true;
      }),
      withSetupLock(path, executable, async () => {
        await delay(150);

        return true;
      }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    await expect(inode(path)).resolves.toBe(lockInode);
  });
  test.each(["machineId", "scopeIds", "socketPath", "policies"] as const)(
    "surviving launcher refuses incompatible parsed %s without starting a gateway",
    async (field) => {
      const selected = plan();
      const setup = await applyLocal(agent, selected, backend(), () => undefined);
      const ensure = reloadManagedLauncher(agent, selected.adapter, setup);
      await saveOwnedPlan(agent, setup, incompatiblePlan(selected, field), true);
      await expect(ensure(Date.now() + 2000, new AbortController().signal)).rejects.toThrow(
        "Start a new Pi session to use the saved settings.",
      );
      expect(existsSync(setup.socketPath)).toBe(false);
    },
  );
  test("an exhausted managed episode stops; next production tool reconnects before effective-scope guards", async () => {
    const selected = plan();
    const setup = await applyLocal(agent, selected, backend(), () => undefined);
    const launcher = managedLauncher(setup);
    const gate = recoveryGate(async (deadline, signal) => {
      const snapshot = await launcher(deadline, signal);
      await until(async () => existsSync(setup.socketPath));

      return snapshot;
    });
    const backoff = vi.fn<Delay>().mockResolvedValue(undefined);

    const session = new AdapterSession(
      selected.adapter,
      { machineId: selected.adapter.machineId, sessionId: freshId(), runtimeNonce: freshId() },
      { sendMessage: () => undefined, getActiveTools: () => ["peers_take"] },
      () => undefined,
      () => undefined,
      gate.ensure,
      backoff,
    );

    const tools = toolRecorder();
    registerTools(tools, () => session);

    try {
      await expect(session.reconnect()).rejects.toThrow("unavailable");
      expect(gate.attempts()).toBe(6);
      expect(backoff.mock.calls.map(([ms]) => ms)).toStrictEqual([100, 200, 400, 800, 1600]);
      expect([...session.client.effectiveScopes()]).toStrictEqual([]);
      await delay(150);
      expect(gate.attempts()).toBe(6);
      gate.allow();
      await expect(tools.run("peers_list", {})).resolves.toMatchObject({
        details: { value: { peers: [{ label: "native-host", peer: session.peer, self: true }] } },
        structuredContent: { ok: true, peers: [{ label: "native-host", self: true }] },
      });
      expect([...session.client.effectiveScopes()]).toStrictEqual(["local"]);
    } finally {
      session.close();
      await until(async () => !existsSync(setup.socketPath), 12_000);
    }
  });
});

async function isLink(path: string) {
  const stat = await lstat(path);

  return stat.isSymbolicLink();
}

async function fileMode(path: string) {
  const stat = await lstat(path);

  return stat.mode & 0o777;
}

async function inode(path: string) {
  const stat = await lstat(path);

  return stat.ino;
}

async function pendingSetup(path: string) {
  const state = await inspectSetup(path);

  return state.pending;
}

async function hasBackup(path: string) {
  const files = await readdir(path);

  return files.some((name) => name.startsWith("pi-peers.json.disabled-"));
}

async function replacementConnected(
  path: string,
  old: string | undefined,
  first: GatewayClient,
  second: GatewayClient,
) {
  const current = await nativeIncarnation(path);

  return (
    current !== undefined &&
    current !== old &&
    first.status().connected &&
    second.status().connected
  );
}

function recoveryGate(launcher: ReturnType<typeof managedLauncher>) {
  let available = false;
  let count = 0;

  return {
    allow: () => {
      available = true;
    },
    attempts: () => count,
    ensure: async (deadline: number, signal: AbortSignal) => {
      count += 1;

      if (!available) {
        throw new ConnectionFailureError("unavailable", false);
      }

      return launcher(deadline, signal);
    },
  };
}

function incompatiblePlan(
  selected: LocalPlan,
  field: "machineId" | "scopeIds" | "socketPath" | "policies",
): LocalPlan {
  const changes = {
    machineId: "different-host",
    scopeIds: ["different"],
    socketPath: join(root, "different.sock"),
    policies: selected.adapter.policies.map((grant) => ({
      ...grant,
      permissions: grant.permissions.filter((permission) => permission !== "push"),
    })),
  };

  return { ...selected, adapter: { ...selected.adapter, [field]: changes[field] } };
}

function readyAnnouncement(output: string) {
  return parseJson(output.split("\n")[0] ?? "");
}

function childExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}
