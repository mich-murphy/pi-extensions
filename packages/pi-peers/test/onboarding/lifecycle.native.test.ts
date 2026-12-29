import assert from "node:assert/strict";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { loadConfiguration } from "../../adapter/config.js";
import { createAdapterRuntime } from "../../adapter/runtime.js";
import type { AdapterSession } from "../../adapter/session.js";
import {
  executableDigest,
  readInstalled,
  readManaged,
  setupPaths,
} from "../../onboarding/backend.js";
import {
  GATEWAY_MANAGED_CAPABILITY,
  GATEWAY_REMOTE_SETUP_CAPABILITIES,
} from "../../onboarding/catalog.js";
import { digest } from "../../onboarding/files.js";
import { requestManagedRestart } from "../../onboarding/managed.js";
import { defaultChoices, localPlan } from "../../onboarding/plan.js";
import { decodeGateway, parseJson } from "../../onboarding/schema.js";
import { saveOwnedPlan } from "../../onboarding/update.js";
import { extensionHost, rpcMenu, sandbox, seedManaged } from "./support.js";
import { bounded, gatewayBinary, trackChildren } from "./support.native.js";

const execGateway = `exec '${gatewayBinary.replaceAll("'", `'"'"'`)}' "$@"`;

async function roster(session: AdapterSession) {
  const reply = await session.client.discover(["local"]);
  assert(reply.forOp === "discover" && reply.outcome.tag === "ok", JSON.stringify(reply));
  return reply.outcome.value.peers.map(({ peer }) => peer);
}

async function ownerOf(children: ReturnType<typeof trackChildren>, directory: string) {
  const files = await readdir(directory);
  const logs = files.filter((name) => name.startsWith("startup-"));
  const candidates = await Promise.all(
    logs.map(async (name) => {
      const path = join(directory, name);
      const log = await readFile(path, "utf8");
      if (!log.includes('"event":"ready"')) {
        return undefined;
      }
      const { ino } = await lstat(path);
      return children.starts.find(
        ({ logInode, child }) =>
          logInode === ino && child.exitCode === null && child.signalCode === null,
      );
    }),
  );
  const owners = candidates.filter((owner) => owner !== undefined);
  expect(owners).toHaveLength(1);
  const owner = owners[0];
  assert(owner);
  expect(owner.options?.detached).toBe(true);
  return owner;
}

async function identity(path: string) {
  const { dev, ino, ctimeMs } = await lstat(path);
  return { dev, ino, ctimeMs };
}

async function reset(host: ReturnType<typeof extensionHost>) {
  const menu = rpcMenu();
  const cursor = host.notifications.items.length;
  const command = host.command("reset", menu);
  const dialog = await bounded(menu.dialog(0), "Reset form");
  dialog.answer("Turn off peers");
  await bounded(command, "Reset completion");
  const result = await host.notifications.at(cursor);
  return result.message;
}

function choice(dialog: Awaited<ReturnType<ReturnType<typeof rpcMenu>["dialog"]>>, prefix: string) {
  assert(dialog.kind === "select");
  const found = dialog.choices.find((label) => label.startsWith(prefix));
  assert(found !== undefined);
  return found;
}

async function apply(host: ReturnType<typeof extensionHost>) {
  const menu = rpcMenu();
  const cursor = host.notifications.items.length;
  const command = host.command("setup", menu);
  const dialog = await bounded(menu.dialog(0), "Fresh Setup form");
  dialog.answer("Apply: Ready");
  await bounded(command, "Fresh Apply completion");
  const result = await host.notifications.at(cursor);
  expect(result.message).toContain("Peers set up — connected as");
}

async function expectPrivate(paths: ReadonlyArray<string>, mode: number) {
  const entries = await Promise.all(paths.map(async (path) => lstat(path)));
  expect(entries.map((entry) => entry.mode & 0o777)).toStrictEqual(paths.map(() => mode));
}

describe("Native managed gateway lifecycle", () => {
  test(
    "Fresh Apply installs and connects, then reuses the verified gateway after Reset",
    { timeout: 60_000 },
    async () => {
      const box = await sandbox();
      const children = trackChildren(box);
      const paths = setupPaths(box.agentDir);
      let acquisitions = 0;
      const sessions: Array<AdapterSession> = [];
      const host = extensionHost(box, {
        setup: {
          description: "Use the native gateway under test",
          backend: {
            acquire: async () => {
              acquisitions += 1;
              return gatewayBinary;
            },
          },
          runtime: async (...args) => {
            const runtime = await createAdapterRuntime(...args);
            sessions.push(runtime.session);
            return runtime;
          },
        },
      });
      await host.start();
      await expect(lstat(box.agentDir)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(lstat(paths.socket)).rejects.toMatchObject({ code: "ENOENT" });
      await apply(host);
      expect(acquisitions).toBe(1);

      const [first] = sessions;
      assert(first);
      const config = await loadConfiguration(box.agentDir);
      assert(config);
      const [adapter, gateway, metadata, installed, executableSha256] = await Promise.all([
        readFile(paths.adapter),
        readFile(paths.gateway),
        readFile(paths.metadata),
        readFile(paths.installed),
        executableDigest(gatewayBinary),
      ]);
      const record = await readManaged(box.agentDir, config);
      expect(record).toStrictEqual({
        version: 1,
        executable: gatewayBinary,
        executableSha256,
        adapterSha256: digest(adapter),
        gatewaySha256: digest(gateway),
        gatewayPath: paths.gateway,
        socketPath: paths.socket,
      });
      await expect(readInstalled(box.agentDir)).resolves.toStrictEqual({
        executable: gatewayBinary,
        sha256: executableSha256,
      });
      expect(decodeGateway(parseJson(gateway))).toStrictEqual({
        machineId: config.machineId,
        socketPath: paths.socket,
        scopeIds: config.scopeIds,
        policies: config.policies,
      });
      await expectPrivate(
        [paths.adapter, paths.gateway, paths.metadata, paths.installed, paths.lock],
        0o600,
      );
      await expectPrivate([box.agentDir, paths.directory, dirname(paths.socket)], 0o700);
      const unfinished = [
        paths.journal,
        paths.prepared,
        join(paths.directory, "reset.json"),
        join(paths.directory, "repair.json"),
      ];
      await Promise.all(
        unfinished.map(async (path) =>
          expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" }),
        ),
      );
      const lock = children.starts.find(({ args }) => args[0] === "--setup-lock");
      assert(lock);
      expect(lock.file).toBe(gatewayBinary);
      expect(lock.args).toStrictEqual(["--setup-lock", paths.lock]);
      await expect(bounded(lock.exited, "Apply lock exit")).resolves.toStrictEqual({
        code: 0,
        signal: null,
      });
      expect(first.client.registeredConfigSha256()).toBe(digest(gateway));
      await expect(roster(first)).resolves.toStrictEqual([first.peer]);
      const daemon = await ownerOf(children, paths.directory);
      expect(daemon.file).toBe(gatewayBinary);
      expect(daemon.args).toStrictEqual(["--managed", "--config", paths.gateway]);

      const key = join(paths.directory, "unrelated-key.pem");
      await writeFile(key, "retained key material", { mode: 0o600 });
      await expect(reset(host)).resolves.toContain("Peers turned off");
      expect(first.client.status().connected).toBe(false);
      const names = await readdir(box.agentDir);
      const archived = names.find((name) =>
        name.startsWith(`${basename(paths.adapter)}.disabled-`),
      );
      assert(archived !== undefined);
      const suffix = archived.slice(basename(paths.adapter).length);
      await Promise.all(
        [
          [paths.adapter, adapter],
          [paths.gateway, gateway],
          [paths.metadata, metadata],
        ].map(async ([path, bytes]) => {
          assert(typeof path === "string");
          await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
          await expect(readFile(path + suffix)).resolves.toStrictEqual(bytes);
        }),
      );
      await expect(readFile(paths.installed)).resolves.toStrictEqual(installed);
      await expect(readFile(key, "utf8")).resolves.toBe("retained key material");
      await expect(bounded(daemon.exited, "first gateway demand exit")).resolves.toStrictEqual({
        code: 0,
        signal: null,
      });
      await expect(lstat(paths.socket)).rejects.toMatchObject({ code: "ENOENT" });

      await apply(host);
      expect(acquisitions).toBe(1);
      expect(sessions).toHaveLength(2);
      const second = sessions[1];
      assert(second);
      expect(second.client.registeredConfigSha256()).toBe(digest(gateway));
      await expect(roster(second)).resolves.toStrictEqual([second.peer]);
      const reused = await ownerOf(children, paths.directory);
      expect(reused.file).toBe(gatewayBinary);
      await host.shutdown();
      await expect(bounded(reused.exited, "second gateway demand exit")).resolves.toStrictEqual({
        code: 0,
        signal: null,
      });
      await expect(lstat(paths.socket)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  test(
    "Cold participants share one daemon, recover their identities after a crash, and drain the socket",
    { timeout: 60_000 },
    async () => {
      const box = await sandbox();
      const children = trackChildren(box);
      const previous = join(box.root, "previous-gateway");
      await writeFile(previous, `#!/bin/sh\n${execGateway}\n`, { mode: 0o700 });
      const { config, paths } = await seedManaged(box, previous, { pairing: "keys to retain\n" });
      const oldInstall = join(paths.directory, `install-${"a".repeat(24)}`);
      const youngInstall = join(paths.directory, `repair-install-${"b".repeat(24)}`);
      await Promise.all([mkdir(oldInstall), mkdir(youngInstall)]);
      await utimes(oldInstall, 1, 1);
      const makeHost = (sessionId: string) => {
        const sessions: Array<AdapterSession> = [];
        const host = extensionHost(box, {
          sessionId,
          setup: {
            description: "offline replacement",
            backend: { acquire: async () => gatewayBinary },
            restart: async () => {
              throw new Error("Repair must not restart the gateway");
            },
            runtime: async (...args) => {
              const runtime = await createAdapterRuntime(...args);
              sessions.push(runtime.session);
              return runtime;
            },
          },
        });
        const connected = async (from = 0) => {
          await bounded(
            host.statuses.matching(({ text }) => text?.includes("✓") === true, from),
            `${sessionId} registration`,
          );
          const session = sessions[0];
          assert(session);
          return session;
        };
        return { host, sessions, connected };
      };
      const left = makeHost("left");
      const right = makeHost("right");
      await expect(lstat(config.socketPath)).rejects.toMatchObject({ code: "ENOENT" });
      await Promise.all([left.host.start(), right.host.start()]);
      const [a, b] = await Promise.all([left.connected(), right.connected()]);
      await expect(roster(a)).resolves.toContainEqual(b.peer);
      await expect(roster(b)).resolves.toContainEqual(a.peer);
      await expect(lstat(oldInstall)).rejects.toMatchObject({ code: "ENOENT" });
      const young = await lstat(youngInstall);
      expect(young.isDirectory()).toBe(true);
      const initial = await ownerOf(children, paths.directory);
      const originalA = { ...a.peer };
      const originalB = { ...b.peer };
      const firstSocket = await identity(config.socketPath);
      const cursors = [left.host.statuses.items.length, right.host.statuses.items.length] as const;
      expect(initial.child.kill("SIGKILL")).toBe(true);
      await expect(bounded(initial.exited, "crashed gateway exit")).resolves.toStrictEqual({
        code: null,
        signal: "SIGKILL",
      });
      await Promise.all([left.connected(cursors[0]), right.connected(cursors[1])]);
      await expect(roster(a)).resolves.toContainEqual(originalB);
      await expect(roster(b)).resolves.toContainEqual(originalA);
      const replacement = await ownerOf(children, paths.directory);
      expect(replacement.child.pid).not.toBe(initial.child.pid);
      const newSocket = await identity(config.socketPath);
      expect(newSocket).not.toStrictEqual(firstSocket);

      const files = [paths.adapter, paths.gateway, join(paths.directory, "pairing.json")];
      const bytes = await Promise.all(files.map(async (path) => readFile(path)));
      const { peer, state } = a;
      const live = a.client.connectionWitness();
      assert(live);
      const beforeRepair = a.status();
      await unlink(previous);
      const repairing = left.host.command("setup");
      const repair = await bounded(left.host.menu.dialog(0), "Repair form");
      repair.answer("Repair installation: Ready");
      const repaired = await bounded(
        left.host.notifications.matching(({ message }) =>
          message.includes("Installation repaired"),
        ),
        "repair result",
      );
      expect(repaired.message).toContain("settings and this session were kept");
      await bounded(repairing, "Repair command completion");
      expect(left.sessions).toStrictEqual([a]);
      expect(a.peer).toBe(peer);
      expect(a.state).toBe(state);
      expect(live()).toBe(true);
      expect(a.status()).toStrictEqual(beforeRepair);
      await expect(roster(b)).resolves.toContainEqual(peer);
      await expect(identity(config.socketPath)).resolves.toStrictEqual(newSocket);
      await expect(Promise.all(files.map(async (path) => readFile(path)))).resolves.toStrictEqual(
        bytes,
      );
      const repairedSetup = await readManaged(box.agentDir, config);
      assert(repairedSetup);
      expect(repairedSetup.executable).toBe(gatewayBinary);

      const ledger = join(paths.directory, "reset.json");
      const damaged = async (text: string) => {
        await writeFile(ledger, text, { mode: 0o600 });
        const refusal = await reset(left.host);
        expect(refusal).toContain("the record of an earlier reset is damaged");
        expect(refusal).toContain("Nothing was turned off");
        expect(refusal).not.toContain("/Users/secret-owner/private");
        await expect(roster(b)).resolves.toContainEqual(a.peer);
        await expect(Promise.all(files.map(async (path) => readFile(path)))).resolves.toStrictEqual(
          bytes,
        );
      };
      await damaged('{"path": /Users/secret-owner/private}');
      await damaged("[]");
      await unlink(ledger);
      const adapterBytes = bytes[0];
      assert(adapterBytes);
      await writeFile(paths.adapter, Buffer.concat([adapterBytes, Buffer.from("\n")]));
      const edited = await reset(left.host);
      expect(edited).toContain("pi-peers.json was edited by hand");
      expect(edited).toContain("Undo the edit");
      await expect(roster(b)).resolves.toContainEqual(a.peer);
      await writeFile(paths.adapter, adapterBytes);

      const savedMachine = "d".repeat(32);
      const choices = defaultChoices("d");
      expect(localPlan(choices, config.socketPath).adapter.machineId).toBe("d");
      expect(() =>
        localPlan({ ...choices, machineId: `${savedMachine}d` }, config.socketPath),
      ).toThrow(/machineId/u);
      await saveOwnedPlan(
        box.agentDir,
        repairedSetup,
        localPlan(defaultChoices(savedMachine), config.socketPath),
        true,
      );
      const key = join(paths.directory, "key.pem");
      await writeFile(key, "separate key bytes", { mode: 0o600 });
      const savedAdapter = await readFile(paths.adapter);
      const savedGateway = await readFile(paths.gateway);
      const archivedAdapter = `${paths.adapter}.disabled-fixture`;
      const archivedGateway = `${paths.gateway}.disabled-fixture`;
      await rename(paths.adapter, archivedAdapter);
      await writeFile(
        ledger,
        JSON.stringify([
          { path: paths.adapter, backup: archivedAdapter, sha256: digest(savedAdapter) },
          { path: paths.gateway, backup: archivedGateway, sha256: "0".repeat(64) },
        ]),
        { mode: 0o600 },
      );
      const interrupted = await reset(left.host);
      expect(interrupted).toContain("peers is off, but cleanup did not finish");
      expect(interrupted).toContain("Choose Reset again to finish.");
      expect(a.client.status().connected).toBe(false);
      await expect(lstat(paths.adapter)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(lstat(archivedGateway)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(paths.gateway)).resolves.toStrictEqual(savedGateway);
      await expect(readFile(archivedAdapter)).resolves.toStrictEqual(savedAdapter);
      await rename(archivedAdapter, paths.adapter);
      await unlink(ledger);
      await expect(roster(b)).resolves.toContainEqual(b.peer);
      expect(replacement.child.exitCode).toBeNull();
      await right.host.shutdown();
      await expect(bounded(replacement.exited, "demand exit")).resolves.toStrictEqual({
        code: 0,
        signal: null,
      });
      await expect(lstat(config.socketPath)).rejects.toMatchObject({ code: "ENOENT" });

      const reopened = makeHost("reopened");
      await reopened.host.start();
      const current = await reopened.connected();
      expect(current.peer.machineId).toBe(savedMachine);
      await expect(roster(current)).resolves.toStrictEqual([current.peer]);
      const renamed = await ownerOf(children, paths.directory);
      await expect(reset(reopened.host)).resolves.toContain("Peers turned off");
      await reopened.host.command("status");
      expect(reopened.host.notifications.items.at(-1)?.message).toContain("participation disabled");
      await expect(lstat(paths.adapter)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(lstat(paths.gateway)).rejects.toMatchObject({ code: "ENOENT" });
      const names = await readdir(paths.directory);
      const archived = names.find((name) => name.startsWith("pairing.json.disabled-"));
      assert(archived !== undefined);
      await expect(readFile(join(paths.directory, archived))).resolves.toStrictEqual(bytes[2]);
      await expect(readFile(key, "utf8")).resolves.toBe("separate key bytes");
      const installed = await lstat(paths.installed);
      expect(installed.isFile()).toBe(true);
      await expect(bounded(renamed.exited, "reset demand exit")).resolves.toStrictEqual({
        code: 0,
        signal: null,
      });
      await expect(lstat(config.socketPath)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  test(
    "Reviewed updates use the new helper to restart only the selected machine",
    { timeout: 60_000 },
    async () => {
      const box = await sandbox();
      const children = trackChildren(box);
      const oldVersion = JSON.stringify({
        name: "pi-gateway",
        version: "0.0.1",
        wireVersions: [2],
        capabilities: [GATEWAY_MANAGED_CAPABILITY, ...GATEWAY_REMOTE_SETUP_CAPABILITIES],
      });
      const prepare = async (machine: "desk" | "laptop") => {
        const agentDir = join(box.root, machine.slice(0, 1));
        const old = join(box.root, machine);
        await writeFile(
          old,
          `#!/bin/sh\nif [ "$1" = --version ]; then printf '%s\\n' '${oldVersion}'; exit 0; fi\n${execGateway}\n`,
          { mode: 0o700 },
        );
        const plan = localPlan(defaultChoices(machine), join(agentDir, "s"));
        const { paths, config } = await seedManaged(box, old, {
          agentDir,
          plan,
          pairing: "owned pairing\n",
        });
        const opened: Array<AdapterSession> = [];
        const effects: Array<string> = [];
        const host = extensionHost(box, {
          sessionId: machine,
          setup: {
            description: "offline update",
            backend: {
              acquire: async () => {
                effects.push("acquire");
                await unlink(old);
                return gatewayBinary;
              },
            },
            restart: async (setup, signal) => {
              effects.push("restart");
              expect(setup).toMatchObject({
                executable: gatewayBinary,
                socketPath: config.socketPath,
                gatewayPath: paths.gateway,
              });
              await expect(readManaged(agentDir, config)).resolves.toStrictEqual(setup);
              await expect(readInstalled(agentDir)).resolves.toMatchObject({
                executable: gatewayBinary,
              });
              await expect(lstat(old)).rejects.toMatchObject({ code: "ENOENT" });
              return requestManagedRestart(setup, signal);
            },
            runtime: async (...args) => {
              const runtime = await createAdapterRuntime(...args);
              opened.push(runtime.session);
              return runtime;
            },
          },
        });
        const files = [paths.adapter, paths.gateway, join(paths.directory, "pairing.json")];
        const bytes = await Promise.all(files.map(async (path) => readFile(path)));
        box.setEnv("PI_CODING_AGENT_DIR", agentDir);
        await host.start();
        await bounded(
          host.statuses.matching(({ text }) => text?.includes("✓") === true),
          `${machine} registration`,
        );
        const session = opened[0];
        assert(session);
        await expect(roster(session)).resolves.toStrictEqual([session.peer]);
        return { machine, agentDir, paths, config, host, opened, effects, bytes, files, session };
      };
      const desk = await prepare("desk");
      const laptop = await prepare("laptop");
      const update = async (chosen: typeof desk, other: typeof laptop) => {
        const before = await identity(chosen.config.socketPath);
        const untouched = await identity(other.config.socketPath);
        const daemon = await ownerOf(children, chosen.paths.directory);
        const peer = { ...chosen.session.peer };
        box.setEnv("PI_CODING_AGENT_DIR", chosen.agentDir);
        const command = chosen.host.command("setup");
        const manage = await bounded(chosen.host.menu.dialog(0), `${chosen.machine} Manage dialog`);
        manage.answer(choice(manage, "Update gateway"));
        const reviewed = await bounded(chosen.host.menu.dialog(1), "Update review");
        reviewed.answer("Update gateway: Ready");
        const result = await bounded(chosen.host.notifications.at(0), "Update result");
        expect(result.message).toMatch(/✓ Gateway .* installed/u);
        const report = await chosen.host.reports.at(0);
        expect(report.data).toHaveProperty(
          "technical.0",
          "One machine-bound restart was acknowledged.",
        );
        await bounded(command, "Update command completion");
        await expect(
          bounded(daemon.exited, "previous daemon exit after restart"),
        ).resolves.toStrictEqual({ code: 0, signal: null });
        expect(chosen.effects).toStrictEqual(["acquire", "restart"]);
        expect(chosen.opened).toStrictEqual([chosen.session]);
        await expect(identity(chosen.config.socketPath)).resolves.not.toStrictEqual(before);
        await expect(roster(chosen.session)).resolves.toStrictEqual([peer]);
        await expect(
          Promise.all(chosen.files.map(async (path) => readFile(path))),
        ).resolves.toStrictEqual(chosen.bytes);
        await expect(identity(other.config.socketPath)).resolves.toStrictEqual(untouched);
        await expect(roster(other.session)).resolves.toStrictEqual([other.session.peer]);
      };
      await update(desk, laptop);
      expect(laptop.effects).toStrictEqual([]);
      await update(laptop, desk);
      const daemons = await Promise.all([
        ownerOf(children, desk.paths.directory),
        ownerOf(children, laptop.paths.directory),
      ]);
      await Promise.all([desk.host.shutdown(), laptop.host.shutdown()]);
      await Promise.all(
        daemons.map(async (daemon) => {
          await expect(bounded(daemon.exited, "updated daemon demand exit")).resolves.toStrictEqual(
            {
              code: 0,
              signal: null,
            },
          );
        }),
      );
    },
  );
});
