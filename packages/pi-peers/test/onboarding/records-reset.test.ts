import assert from "node:assert/strict";
import { chmod, mkdir, readFile, readdir, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { loadConfiguration } from "../../adapter/config.js";
import { applyLocal, executableDigest, resetLocal, setupPaths } from "../../onboarding/backend.js";
import { localPlan } from "../../onboarding/plan.js";
import type { Restart } from "../../onboarding/route.js";
import { prepareSetup, resetOutcome } from "../../onboarding/setup.js";
import {
  versionCall,
  localCaps,
  noPin,
  ignore,
  json,
  sha,
  privateFile,
  unexpected,
  backend,
  contains,
  matches,
  tree,
  modeOf,
  unchanged,
  lockCall,
  cacheOnly,
  setUp,
  projection,
  isDirectorySnapshot,
} from "./records-support.js";
import type { Tree, Paths, Plan, Stub, Box } from "./records-support.js";
import { extensionHost, sandbox, wirePeer } from "./support.js";

async function resetLedger() {
  const fixture = await setUp({ legacyPairing: true });
  const { paths, pairing: oldPairing, reset, setup, floor } = fixture;
  await privateFile(paths.prepared, json(setup));
  await privateFile(paths.journal, json({ ...setup, phase: "reviewed-config-update" }));
  await privateFile(floor, "never delete");
  const entries = await Promise.all(
    [paths.adapter, paths.gateway, paths.metadata, paths.prepared, paths.journal, oldPairing].map(
      async (path) => ({
        path,
        backup: `${path}.disabled-${"b".repeat(24)}`,
        sha256: sha(await readFile(path)),
      }),
    ),
  );
  await privateFile(reset, json(entries));
  return { ...fixture, entries };
}

async function seedSetupPrefix(
  stage: string,
  { old, paths, plan }: { old: Stub; paths: Paths; plan: Plan },
) {
  const oldAdapter = json(plan.adapter);
  const oldGateway = json(plan.gateway);
  const edited = localPlan({ ...plan.choices, scopeId: "edited" }, paths.socket);
  const adapter = json(edited.adapter);
  const gateway = json(edited.gateway);
  const next = { adapterSha256: sha(adapter), gatewaySha256: sha(gateway) };
  const record = {
    version: 1,
    ...next,
    executable: old.executable,
    executableSha256: await executableDigest(old.executable),
    gatewayPath: paths.gateway,
    socketPath: paths.socket,
  };
  const updating = stage.endsWith("replaced");
  const files = new Map<string, string>([
    [
      paths.journal,
      json(
        updating
          ? {
              ...record,
              phase: "reviewed-config-update",
              previousAdapterSha256: sha(oldAdapter),
              previousGatewaySha256: sha(oldGateway),
            }
          : { version: 1, ...next },
      ),
    ],
  ]);
  if (!updating && stage !== "pending only") {
    files.set(paths.prepared, json(next));
  }
  if (updating || ["gateway", "metadata", "adapter"].includes(stage)) {
    files.set(paths.gateway, gateway);
  }
  if (updating || ["metadata", "adapter"].includes(stage)) {
    files.set(
      paths.metadata,
      json(
        updating && stage !== "metadata replaced"
          ? { ...record, adapterSha256: sha(oldAdapter), gatewaySha256: sha(oldGateway) }
          : record,
      ),
    );
  }
  if (updating || stage === "adapter") {
    files.set(paths.adapter, stage === "gateway replaced" ? oldAdapter : adapter);
  }
  await Promise.all([...files].map(async ([path, bytes]) => privateFile(path, bytes)));
  return files;
}

const resetMessage = (hasAdapter: boolean) =>
  hasAdapter
    ? /pi-peers\.json\.disabled-[a-f0-9]{24}$/u
    : /^Peers was already off; leftover setup files were archived\.$/u;

const archiveTarget = (entry: { path: string; backup: string }, index: number, prefix: number) =>
  index < prefix ? entry.backup : entry.path;

async function damageResetLedger(
  {
    paths,
    entries,
    reset,
    floor,
  }: Pick<Awaited<ReturnType<typeof resetLedger>>, "paths" | "entries" | "reset" | "floor">,
  damage: string,
  prefix: number,
) {
  const adapter = entries[0];
  const last = entries.at(-1);
  assert(adapter && last, "missing fixtures");
  if (prefix === 1) {
    await rename(adapter.path, adapter.backup);
  }
  if (damage === "an empty ledger with a live adapter") {
    await privateFile(reset, "[]");
  } else if (damage === "unknown source") {
    await privateFile(
      reset,
      json([
        ...entries,
        {
          path: floor,
          backup: `${floor}.disabled-${"b".repeat(24)}`,
          sha256: sha("never delete"),
        },
      ]),
    );
  } else if (damage === "nonlocal backup") {
    await privateFile(
      reset,
      json([
        ...entries.slice(0, -1),
        { ...last, backup: `${paths.gateway}.disabled-${"a".repeat(24)}` },
      ]),
    );
  } else if (damage === "stale source") {
    await privateFile(last.path, "competing bytes");
  } else if (damage === "both present") {
    await privateFile(last.backup, await readFile(last.path));
  } else if (damage === "neither present") {
    await unlink(last.path);
  } else {
    await privateFile(adapter.backup, "changed backup");
  }
}

function resetRefusal(damage: string, prefix: number) {
  if (
    ["an empty ledger with a live adapter", "unknown source", "nonlocal backup"].includes(damage)
  ) {
    return { reason: "the record of an earlier reset is damaged", next: "aside, then try again" };
  }
  return prefix === 0
    ? { reason: "files changed during reset", next: "Nothing was turned off. Try again." }
    : { reason: "peers is off, but cleanup did not finish", next: "Choose Reset again to finish." };
}

async function seedStatePath(box: Box, paths: Paths, state: string) {
  if (state !== "empty") {
    await mkdir(box.agentDir, { mode: 0o700 });
    await privateFile(paths.directory, "not a folder");
  }
}

function withoutResetLedger(value: Tree): Tree {
  if (!isDirectorySnapshot(value)) {
    return value;
  }
  return {
    ...value,
    entries: value.entries
      .filter(([name]) => name !== "reset.json")
      .map(([name, child]) => [name, withoutResetLedger(child)]),
  };
}

const escapeRegex = (value: string) => value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

async function admit(
  wire: Awaited<ReturnType<typeof wirePeer>>,
  config: Plan["adapter"],
  index: number,
) {
  const registration = await wire.registration(index);
  const { frame } = registration;
  registration.reply({
    tag: "ok",
    value: {
      peer: {
        machineId: config.machineId,
        sessionId: frame.sessionId,
        runtimeNonce: frame.runtimeNonce,
      },
      scopeIds: config.scopeIds,
    },
  });
  return registration;
}

describe("saved Peers setup records", () => {
  test.each(["config-generation-v1", "gateway-control-v1"])(
    "Reset uses the verified old lock helper without %s",
    async (capability) => {
      const { box, old, paths, floor } = await setUp({
        settings: { version: { capabilities: localCaps.filter((cap) => cap !== capability) } },
      });
      await privateFile(floor, "never delete");
      const preserve = await Promise.all(
        [floor, paths.installed, old.executable].map(async (file) => tree(file)),
      );
      const projections = [paths.adapter, paths.gateway, paths.metadata];
      const bytes = await Promise.all(projections.map(async (path) => readFile(path)));
      const adapterBackup = await resetLocal(box.agentDir);
      const suffix = adapterBackup.slice(paths.adapter.length);
      expect(suffix).toMatch(/^\.disabled-[a-f0-9]{24}$/u);
      await expect(Promise.all(projections.map(async (file) => tree(file)))).resolves.toStrictEqual(
        [undefined, undefined, undefined],
      );
      await expect(
        Promise.all(projections.map(async (path) => readFile(path + suffix))),
      ).resolves.toStrictEqual(bytes);
      await expect(
        Promise.all([floor, paths.installed, old.executable].map(async (file) => tree(file))),
      ).resolves.toStrictEqual(preserve);
      expect(old.calls()).toStrictEqual([versionCall, lockCall(paths)]);
    },
  );

  test("Reset refuses an old helper without the setup lock capability", async () => {
    const { box, old, reset } = await setUp({
      settings: { version: { capabilities: ["managed-on-demand-v1"] } },
    });
    const dispose = vi.fn<() => Promise<void>>(async () => undefined);
    await unchanged(box.agentDir, async () => {
      const result = await resetOutcome(box.agentDir, dispose);
      expect(result).toMatchObject({
        ok: false,
        headline: "✗ Reset failed: the gateway program is out of date",
        next: contains("Choose Setup to repair it"),
      });
    });
    await expect(tree(reset)).resolves.toBeUndefined();
    expect(dispose).not.toHaveBeenCalled();
    expect(old.calls()).toStrictEqual([versionCall]);
  });

  test.each([
    "pending only",
    "prepared",
    "gateway",
    "metadata",
    "adapter",
    "gateway replaced",
    "adapter replaced",
    "metadata replaced",
  ])("reports interrupted setup at %s and Reset archives its owned files", async (stage) => {
    const { box, old, paths, plan } = await cacheOnly();
    const files = await seedSetupPrefix(stage, { old, paths, plan });
    const denied = backend();
    await unchanged(box.agentDir, async () => {
      const route = await prepareSetup(box.agentDir, unexpected, {
        backend: denied,
        description: "offline",
      });
      expect(route.value).toBe("Interrupted");
      expect(route.cancelled()).toMatchObject({
        message:
          "A previous setup or reset did not finish. Choose Reset in /peers, then Setup again.",
        level: "warning",
      });
      await expect(applyLocal(box.agentDir, plan, denied, ignore)).rejects.toThrow(
        "a setup did not finish",
      );
    });
    const result = await resetLocal(box.agentDir);
    expect(result).toMatch(resetMessage(files.has(paths.adapter)));
    await Promise.all(
      [...files].map(async ([path, bytes]) => {
        await expect(tree(path)).resolves.toBeUndefined();
        const names = await readdir(dirname(path));
        const backups = names.filter((name) =>
          join(dirname(path), name).startsWith(`${path}.disabled-`),
        );
        expect(backups).toHaveLength(1);
        const backup = backups[0];
        assert(backup !== undefined);
        const archive = join(dirname(path), backup);
        await expect(readFile(archive, "utf8")).resolves.toBe(bytes);
        await expect(modeOf(archive)).resolves.toBe(0o600);
      }),
    );
    expect(denied.acquire).not.toHaveBeenCalled();
    expect(old.calls()).toStrictEqual([versionCall, lockCall(paths)]);
  });

  test.each(["adapter", "gateway", "pairing"] as const)(
    "Reset checks the owned %s before archiving anything",
    async (name) => {
      const fixture = await setUp({ legacyPairing: true });
      const file = projection(fixture.paths, name);
      const dispose = vi.fn<() => Promise<void>>(async () => undefined);
      await privateFile(file, `external ${name} bytes`);
      await unchanged(fixture.box.agentDir, async () => {
        const result = await resetOutcome(fixture.box.agentDir, dispose);
        expect(result).toMatchObject({
          ok: false,
          headline: `✗ Reset failed: ${file.split("/").at(-1)} was edited by hand`,
          next: contains("Undo the edit"),
        });
      });
      expect(dispose).not.toHaveBeenCalled();
    },
  );

  test.each([0, 1, 3, 6])(
    "reports Interrupted and resumes Reset after %i files have been archived",
    async (prefix) => {
      const { box, old, paths, entries, reset, floor } = await resetLedger();
      await Promise.all(
        entries.slice(0, prefix).map(async (entry) => rename(entry.path, entry.backup)),
      );
      const snapshot = await Promise.all(
        entries.map(async (entry, index) => tree(archiveTarget(entry, index, prefix))),
      );
      const preserved = await Promise.all(
        [paths.installed, floor, old.executable].map(async (file) => tree(file)),
      );
      await unchanged(box.agentDir, async () => {
        const route = await prepareSetup(box.agentDir, unexpected, undefined, undefined, noPin);
        expect(route.value).toBe("Interrupted");
        expect(route.cancelled().message).toContain("Choose Reset in /peers");
      });
      const dispose = vi.fn<() => Promise<void>>(async () => {
        await expect(tree(paths.adapter)).resolves.toBeUndefined();
        await expect(tree(reset)).resolves.toBeUndefined();
      });
      await expect(resetOutcome(box.agentDir, dispose)).resolves.toMatchObject({
        ok: true,
        headline: "✓ Peers turned off",
        facts: [["Saved copy", entries[0]?.backup]],
        next: contains("Other open Pi sessions stay connected until they close"),
        technical: ["The gateway exits after the last session closes. Keys were kept."],
      });
      expect(dispose).toHaveBeenCalledOnce();
      await expect(Promise.all(entries.map(async ({ path }) => tree(path)))).resolves.toStrictEqual(
        entries.map(() => undefined),
      );
      await expect(
        Promise.all(entries.map(async ({ backup }) => tree(backup))),
      ).resolves.toStrictEqual(snapshot);
      await expect(
        Promise.all([paths.installed, floor, old.executable].map(async (file) => tree(file))),
      ).resolves.toStrictEqual(preserved);
      expect(old.calls()).toStrictEqual([versionCall, lockCall(paths)]);
    },
  );

  test.each([
    { case: "an empty ledger with a live adapter", prefix: 0 },
    { case: "unknown source", prefix: 0 },
    { case: "nonlocal backup", prefix: 0 },
    { case: "stale source", prefix: 0 },
    { case: "both present", prefix: 0 },
    { case: "neither present", prefix: 0 },
    { case: "stale backup", prefix: 1 },
    { case: "stale source", prefix: 1 },
  ])(
    "Reset preflights the entire ledger for $case (archived prefix=$prefix)",
    async ({ case: damage, prefix }) => {
      const { box, paths, entries, reset, floor } = await resetLedger();
      await damageResetLedger({ paths, entries, reset, floor }, damage, prefix);
      const dispose = vi.fn<() => Promise<void>>(async () => undefined);
      await unchanged(box.agentDir, async () => {
        const outcome = await resetOutcome(box.agentDir, dispose);
        expect(outcome.ok).toBe(false);
        const message = JSON.stringify(outcome);
        const expected = resetRefusal(damage, prefix);
        expect(message).toContain(expected.reason);
        expect(outcome.next).toContain(expected.next);
      });
      expect(dispose).toHaveBeenCalledTimes(prefix);
    },
  );

  test("Reset refuses a nonempty ledger that omits the live adapter", async () => {
    const { box, paths, entries, reset } = await resetLedger();
    const remaining = entries.filter(({ path }) => path !== paths.adapter);
    await privateFile(reset, json(remaining));
    const dispose = vi.fn<() => Promise<void>>(async () => undefined);

    await unchanged(box.agentDir, async () => {
      await expect(resetOutcome(box.agentDir, dispose)).resolves.toMatchObject({
        ok: false,
        headline: "✗ Reset failed: the record of an earlier reset is damaged",
        next: `Nothing was turned off. Move ${reset} aside, then try again.`,
      });
    });
    expect(dispose).not.toHaveBeenCalled();
  });

  test("Reset finishes cleanup from a ledger without an adapter entry when peers is already off", async () => {
    const { box, paths, entries, reset, floor } = await resetLedger();
    const remaining = entries.filter(({ path }) => path !== paths.adapter);
    await unlink(paths.adapter);
    await privateFile(reset, json(remaining));
    const dispose = vi.fn<() => Promise<void>>(async () => undefined);
    const originals = await Promise.all(remaining.map(async ({ path }) => tree(path)));
    const preserved = await Promise.all([paths.installed, floor].map(async (path) => tree(path)));

    await expect(resetOutcome(box.agentDir, dispose)).resolves.toMatchObject({
      ok: true,
      headline: "✓ Peers turned off",
      facts: [],
      technical: [
        "The gateway exits after the last session closes. Keys were kept.",
        "Peers was already off; leftover setup files were archived.",
      ],
    });
    expect(dispose).toHaveBeenCalledOnce();
    const removed = [paths.adapter, reset, ...remaining.map(({ path }) => path)];
    await expect(Promise.all(removed.map(async (path) => tree(path)))).resolves.toStrictEqual(
      removed.map(() => undefined),
    );
    await expect(
      Promise.all(remaining.map(async ({ backup }) => tree(backup))),
    ).resolves.toStrictEqual(originals);
    await expect(
      Promise.all([paths.installed, floor].map(async (path) => tree(path))),
    ).resolves.toStrictEqual(preserved);
  });

  test.each(["empty", "state path is a file"])(
    "Reset does not request consent when the profile is %s",
    async (state) => {
      const box = await sandbox();
      const paths = setupPaths(box.agentDir);
      await seedStatePath(box, paths, state);
      const denied = backend();
      const host = extensionHost(box, { setup: { backend: denied, description: "offline" } });
      await unchanged(box.agentDir, async () => {
        await host.command("reset");
        expect(host.notifications.items).toStrictEqual([
          { message: "Nothing to reset: peers is not set up.", level: "info" },
        ]);
        expect(host.menu.dialogs).toStrictEqual([]);
      });
      expect(denied.acquire).not.toHaveBeenCalled();
      expect(host.consents.items).toStrictEqual([]);
    },
  );

  test("Reset reports a malformed ledger without leaking parser input or disconnecting this Pi", async () => {
    const { box, old, paths, config, reset } = await setUp();
    const wire = await wirePeer(box, config.socketPath);
    const denied = backend();
    const host = extensionHost(box, { setup: { backend: denied, description: "offline" } });
    await host.start();
    const { frame, reply } = await wire.registration(0);
    reply({
      tag: "ok",
      value: {
        peer: {
          machineId: config.machineId,
          sessionId: frame.sessionId,
          runtimeNonce: frame.runtimeNonce,
        },
        scopeIds: config.scopeIds,
      },
    });
    await host.statuses.matching(({ text }) => text?.includes("✓") === true);
    await privateFile(reset, '{"path": /Users/secret-owner/private}');
    await unchanged(box.agentDir, async () => {
      const command = host.command("reset");
      const confirm = await host.menu.dialog(0);
      confirm.answer("Turn off peers");
      await command;
      const warning = await host.notifications.matching(({ message }) =>
        message.startsWith("Reset failed:"),
      );
      expect(warning.message).toContain(
        `Reset failed: the record of an earlier reset is damaged. Nothing was turned off. Move ${reset} aside`,
      );
      expect(warning.message).not.toMatch(/secret-owner|\{"path"/u);
      const statusIndex = host.notifications.items.length;
      await host.command("status");
      const status = await host.notifications.at(statusIndex);
      expect(status.message).toContain("Connected");
    });
    expect(denied.acquire).not.toHaveBeenCalled();
    expect(old.calls()).toContainEqual(lockCall(paths));
  });

  test.skipIf(process.getuid?.() === 0)(
    "fresh Reset writes a private ordered ledger before an adapter archive that fails",
    async () => {
      const {
        box,
        old,
        paths,
        setup,
        reset,
        pairing: oldPairing,
      } = await setUp({ legacyPairing: true });
      await privateFile(paths.prepared, json(setup));
      await privateFile(paths.journal, json(setup));
      const ordered = [
        paths.adapter,
        paths.gateway,
        paths.metadata,
        paths.prepared,
        paths.journal,
        oldPairing,
      ];
      const entries = await Promise.all(
        ordered.map(async (path) => ({
          path,
          backup: matches(new RegExp(`^${escapeRegex(path)}\\.disabled-[a-f0-9]{24}$`, "u")),
          sha256: sha(await readFile(path)),
        })),
      );
      const dispose = vi.fn<() => Promise<void>>(async () => undefined);
      await chmod(box.agentDir, 0o500);
      try {
        const before = await tree(box.agentDir);
        await expect(resetOutcome(box.agentDir, dispose)).resolves.toMatchObject({
          ok: false,
          headline: "✗ Reset failed: files changed during reset",
          next: "Nothing was turned off. Try again.",
        });
        await expect(modeOf(reset)).resolves.toBe(0o600);
        const savedLedger: unknown = JSON.parse(await readFile(reset, "utf8"));
        expect(savedLedger).toStrictEqual(entries);
        expect(withoutResetLedger(await tree(box.agentDir))).toStrictEqual(before);
        expect(dispose).not.toHaveBeenCalled();
      } finally {
        await chmod(box.agentDir, 0o700);
      }
      await expect(resetOutcome(box.agentDir, dispose)).resolves.toMatchObject({ ok: true });
      expect(dispose).toHaveBeenCalledOnce();
      expect(old.calls()).toStrictEqual([
        versionCall,
        lockCall(paths),
        versionCall,
        lockCall(paths),
      ]);
    },
  );

  test.skipIf(process.getuid?.() === 0)(
    "Reset that fails after archiving the adapter disconnects this Pi and resumes cleanup",
    async () => {
      const { box, paths, entries, reset } = await resetLedger();
      const [adapter, ...remaining] = entries;
      assert(adapter !== undefined);
      const dispose = vi.fn<() => Promise<void>>(async () => undefined);
      await chmod(paths.directory, 0o500);
      try {
        const before = await tree(paths.directory);
        await expect(resetOutcome(box.agentDir, dispose)).resolves.toMatchObject({
          ok: false,
          headline: "✗ Reset failed: peers is off, but cleanup did not finish",
          next: "Choose Reset again to finish.",
        });
        await expect(loadConfiguration(box.agentDir)).resolves.toBeUndefined();
        await expect(readFile(adapter.backup)).resolves.toSatisfy(
          (bytes: Buffer) => sha(bytes) === adapter.sha256,
        );
        await expect(tree(paths.directory)).resolves.toStrictEqual(before);
        expect(dispose).toHaveBeenCalledOnce();
      } finally {
        await chmod(paths.directory, 0o700);
      }
      await expect(resetLocal(box.agentDir)).resolves.toBe(adapter.backup);
      await expect(tree(reset)).resolves.toBeUndefined();
      await expect(
        Promise.all(remaining.map(async (entry) => tree(entry.path))),
      ).resolves.toStrictEqual(remaining.map(() => undefined));
    },
  );

  test("a successful Reset closes only this Pi's connection and leaves another Pi online", async () => {
    const { box, old, paths, config } = await setUp();
    const wire = await wirePeer(box, config.socketPath);
    const denied = backend();
    const restart = vi.fn<Restart>(unexpected);
    const settings = { backend: denied, restart, description: "offline" };
    const initiator = extensionHost(box, { sessionId: "initiator", setup: settings });
    const other = extensionHost(box, { sessionId: "other-peer", setup: settings });
    await initiator.start();
    const first = await admit(wire, config, 0);
    await initiator.statuses.matching(({ text }) => text?.includes("✓") === true);
    await other.start();
    const second = await admit(wire, config, 1);
    await other.statuses.matching(({ text }) => text?.includes("✓") === true);
    expect([first.frame.sessionId, second.frame.sessionId]).toStrictEqual([
      "initiator",
      "other-peer",
    ]);
    const reset = initiator.command("reset");
    const consent = await initiator.menu.dialog(0);
    consent.answer("Turn off peers");
    await reset;
    await first.connection.closed;
    await other.command("status");
    expect(other.notifications.items.at(-1)?.message).toContain("Connected");
    await expect(loadConfiguration(box.agentDir)).resolves.toBeUndefined();
    expect(denied.acquire).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
    expect(old.calls().filter(([arg]) => arg === "--setup-lock")).toStrictEqual([lockCall(paths)]);
  });
});
