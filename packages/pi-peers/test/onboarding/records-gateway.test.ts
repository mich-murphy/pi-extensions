import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  symlink,
  truncate,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import {
  applyLocal,
  executableDigest,
  readInstalled,
  readManaged,
  resetLocal,
  reusableExecutable,
} from "../../onboarding/backend.js";
import type { SetupBackend } from "../../onboarding/backend.js";
import { GATEWAY_REMOTE_SETUP_CAPABILITIES } from "../../onboarding/catalog.js";
import { doctorReport } from "../../onboarding/doctor.js";
import { pruneSupersededInstalls } from "../../onboarding/installs.js";
import { managedLauncher, pruneStartupLogs, validateExecutable } from "../../onboarding/managed.js";
import type { localPlan } from "../../onboarding/plan.js";
import { prepareSetup } from "../../onboarding/setup.js";
import {
  versionCall,
  localCaps,
  noPin,
  ignore,
  json,
  listing,
  privateFile,
  backend,
  neverActivate,
  failProgress,
  contains,
  matches,
  tree,
  unchanged,
  lockCall,
  extras,
  cacheOnly,
  setUp,
  rows,
  substitute,
  safeVersionCalls,
} from "./records-support.js";
import type { Tree, Plan, Stub, Box } from "./records-support.js";
import { gatewayStub, sandbox, seedManaged } from "./support.js";

const linkedPlan = (plan: ReturnType<typeof localPlan>) => ({
  ...plan,
  gateway: {
    ...plan.gateway,
    remote: { endpoint: { mode: "connect" as const, address: "100.64.0.2:6155" } },
  },
});

const competitorFiles = [
  "installed",
  "metadata",
  "adapter",
  "gateway",
  "journal",
  "prepared",
  "pairing",
  "repair",
  "reset",
  "target",
] as const;

async function orphanProgram(
  { box, old, paths }: Pick<Awaited<ReturnType<typeof cacheOnly>>, "box" | "old" | "paths">,
  reset: boolean,
  damage: string,
) {
  if (reset) {
    await unlink(paths.installed);
    await seedManaged(box, old.executable);
    await resetLocal(box.agentDir);
  }
  const start = old.calls().length;
  if (damage === "missing") {
    await unlink(old.executable);
  }
  if (damage === "tampered") {
    await substitute(old.executable);
  }
  if (damage === "local capability") {
    await old.configure({ version: { capabilities: localCaps.slice(0, -1) } });
  }
  if (damage === "linked capability") {
    await old.configure({ version: { capabilities: localCaps } });
  }
  return start;
}

const planForOrphan = (plan: Plan, damage: string) =>
  damage === "linked capability" ? linkedPlan(plan) : plan;

async function spoilProgram(old: Stub, damage: string) {
  if (damage === "missing") {
    await unlink(old.executable);
  } else if (damage === "tampered") {
    await substitute(old.executable);
  } else if (damage === "incompatible") {
    await old.configure({ version: { capabilities: localCaps.slice(0, -1) } });
  }
}

async function prepareOrphanRace(old: Stub, incompatible: boolean) {
  if (!incompatible) {
    await unlink(old.executable);
  }
}

function acquisitionCompetitor(
  {
    box,
    old,
    paths,
    descriptor,
  }: Pick<Awaited<ReturnType<typeof cacheOnly>>, "box" | "old" | "paths" | "descriptor">,
  file: (typeof competitorFiles)[number],
  incompatible: boolean,
  next: Stub,
) {
  const destinations = { ...paths, ...extras(paths), target: old.executable };
  let expected: Tree;
  let target: Tree;
  const acquire = vi.fn<SetupBackend["acquire"]>(async () => {
    if (file === "target") {
      if (incompatible) {
        await writeFile(`${old.executable}.tmp`, await readFile(old.executable), {
          mode: 0o700,
        });
        await rename(`${old.executable}.tmp`, old.executable);
      } else {
        await writeFile(old.executable, '#!/bin/sh\nprintf ran > "$0.ran"\n', { mode: 0o700 });
      }
    } else {
      await privateFile(destinations[file], file === "installed" ? json(descriptor) : "external");
    }
    expected = await tree(box.agentDir);
    target = await tree(old.executable);
    return next.executable;
  });
  return { acquire, snapshot: () => ({ expected, target }) };
}

async function replaceProgramFile(box: Box, path: string, kind: string) {
  if (kind === "missing") {
    await unlink(path);
  }
  if (kind === "script") {
    await substitute(path);
  }
  if (kind === "symlink") {
    await rename(path, `${path}.original`);
    await symlink(`${path}.original`, path);
  }
  if (kind === "non-executable") {
    await chmod(path, 0o600);
  }
  if (kind === "FIFO") {
    const maker = await gatewayStub(box);
    const settings = `${maker.executable}.settings`;
    await privateFile(settings, `mkfifo "${path}"\n${await readFile(settings, "utf8")}`);
    await unlink(path);
    const { gatewayVersion } = await import("../../onboarding/managed.js");
    await gatewayVersion(maker.executable);
    const info = await lstat(path);
    assert(info.isFIFO());
  }
  if (kind === "oversized") {
    await truncate(path, 128 * 1024 * 1024 + 1);
  }
}

const badProgramMessage = (kind: string) =>
  kind === "script" ? /no longer matches/u : /ENOENT|ELOOP|normal program file/u;

function sizedVersion(bytes: number) {
  const record = {
    name: "pi-gateway",
    version: "0.1.0",
    wireVersions: [2],
    capabilities: [...localCaps, ""],
  };
  const padded = bytes - Buffer.byteLength(`${JSON.stringify(record)}\n`);
  assert(padded >= 0);
  return { version: { capabilities: [...localCaps, "x".repeat(padded)] } };
}

const fixedSeconds = Date.UTC(2030, 0, 1) / 1000;

const installFolder = (directory: string, name: string, digit: string) =>
  join(directory, `${name}-${digit.repeat(24)}`);

const logName = (index: number) => `startup-${index.toString(16).padStart(24, "0")}.log`;

async function agedDirectory(path: string, age: number) {
  await mkdir(path, { mode: 0o700 });
  await utimes(path, fixedSeconds - age, fixedSeconds - age);
}

async function writeLog(directory: string, index: number, age: number) {
  const path = join(directory, logName(index));
  await privateFile(path, `start ${index}`);
  await utimes(path, fixedSeconds - age, fixedSeconds - age);
}

describe("saved Peers setup records", () => {
  test.each([
    { name: "invalid digest", patch: { sha256: "not a digest" } },
    { name: "uppercase digest", patch: { sha256: "A".repeat(64) } },
    { name: "relative executable", patch: { executable: "gateway" } },
    { name: "control in executable", patch: { executable: "/gateway\n" } },
    { name: "unknown key", patch: { extra: true } },
  ])(
    "refuses a damaged cache with $name rather than acquiring or overriding it",
    async ({ patch }) => {
      const { box, old, paths, plan, descriptor } = await cacheOnly();
      const denied = backend();
      await privateFile(paths.installed, json({ ...descriptor, ...patch }));
      await unchanged(box.agentDir, async () => {
        await expect(applyLocal(box.agentDir, plan, denied, ignore)).rejects.toMatchObject({
          message: "the record of the installed gateway program is damaged",
          fix: matches(/move .* aside.*reopen Pi/u),
        });
      });
      expect(denied.acquire).not.toHaveBeenCalled();
      expect(old.calls()).toStrictEqual([]);
    },
  );

  test("distinguishes no cache from an interrupted bootstrap and reuses its exact descriptor bytes", async () => {
    const { box, old, paths, plan, bytes, descriptor } = await cacheOnly({
      version: { release: null, capabilities: localCaps },
    });
    await unlink(paths.installed);
    await expect(readInstalled(box.agentDir)).resolves.toBeUndefined();
    await privateFile(paths.installed, bytes);
    const before = await tree(paths.installed);
    const denied = backend();
    await expect(reusableExecutable(box.agentDir)).resolves.toBe(old.executable);
    await expect(applyLocal(box.agentDir, plan, denied, ignore)).resolves.toMatchObject({
      executable: descriptor.executable,
      executableSha256: descriptor.sha256,
    });
    await expect(tree(paths.installed)).resolves.toStrictEqual(before);
    expect(denied.acquire).not.toHaveBeenCalled();
    expect(old.calls().slice(-2)).toStrictEqual([lockCall(paths), versionCall]);
  });

  test.each([
    {
      name: "protocol one",
      version: { wireVersions: [1] },
      message: /out of date: it does not speak peers protocol v2/u,
      project: (plan: Plan) => plan,
    },
    {
      name: "a different program name",
      version: { name: "something-else" },
      message: /out of date/u,
      project: (plan: Plan) => plan,
    },
    {
      name: "no managed capability",
      version: { capabilities: localCaps.slice(1) },
      message: /out of date/u,
      project: (plan: Plan) => plan,
    },
    {
      name: "no generation capability",
      version: { capabilities: localCaps.filter((cap) => cap !== "config-generation-v1") },
      message: /out of date/u,
      project: (plan: Plan) => plan,
    },
    {
      name: "no control capability",
      version: { capabilities: localCaps.filter((cap) => cap !== "gateway-control-v1") },
      message: /out of date/u,
      project: (plan: Plan) => plan,
    },
    {
      name: "only retired pairing for linked setup",
      version: { capabilities: [...localCaps, "pairing-v1"] },
      message: /out of date/u,
      project: linkedPlan,
    },
  ])(
    "refuses acquired programs with $name before any lock or journal",
    async ({ version, message, project }) => {
      const { box, old, paths, plan } = await cacheOnly({ version });
      const acquire = vi.fn<SetupBackend["acquire"]>(async () => old.executable);
      await unchanged(box.agentDir, async () => {
        await expect(
          applyLocal(box.agentDir, project(plan), { acquire }, ignore),
        ).rejects.toMatchObject({
          message: matches(message),
          fix: "Update pi-extensions, then choose Setup in /peers",
        });
      });
      expect(acquire).toHaveBeenCalledOnce();
      expect(old.calls()).toStrictEqual([versionCall, versionCall]);
      await expect(tree(paths.journal)).resolves.toBeUndefined();
    },
  );

  test.each([
    { reset: false, damage: "missing" },
    { reset: false, damage: "tampered" },
    { reset: true, damage: "missing" },
    { reset: true, damage: "tampered" },
    { reset: true, damage: "local capability" },
    { reset: false, damage: "linked capability" },
  ])(
    "replaces a cache-only $damage program after approval (previous Reset=$reset)",
    async ({ reset, damage }) => {
      const { box, old, paths, plan } = await cacheOnly();
      const start = await orphanProgram({ box, old, paths }, reset, damage);
      const orphan = await tree(old.executable);
      const floor = extras(paths).floor;
      await privateFile(floor, "never delete");
      const newStub = await gatewayStub(box);
      const acquire = vi.fn<SetupBackend["acquire"]>(async () => newStub.executable);
      const next = await applyLocal(box.agentDir, planForOrphan(plan, damage), { acquire }, ignore);
      expect(acquire).toHaveBeenCalledExactlyOnceWith(
        matches(new RegExp(`^${paths.directory}/install-[a-f0-9]{24}$`, "u")),
        expect.any(Function),
      );
      const sha256 = await executableDigest(newStub.executable);
      expect(next).toMatchObject({ executable: newStub.executable, executableSha256: sha256 });
      await expect(readInstalled(box.agentDir)).resolves.toStrictEqual({
        executable: newStub.executable,
        sha256,
      });
      expect(newStub.calls()).toStrictEqual([versionCall, lockCall(paths)]);
      expect(old.calls().slice(start)).toStrictEqual(
        safeVersionCalls(damage.endsWith("capability"), 2),
      );
      await expect(tree(old.executable)).resolves.toStrictEqual(orphan);
      await expect(tree(`${old.executable}.ran`)).resolves.toBeUndefined();
      await expect(readFile(floor, "utf8")).resolves.toBe("never delete");
      await expect(listing(paths.directory)).resolves.not.toMatch(/\.previous-|pairing\.json/u);
    },
  );

  test.each([
    { damage: "missing", message: "ENOENT", probed: false },
    { damage: "incompatible", message: "out of date", probed: true },
  ])(
    "does not bootstrap over a committed install whose helper is $damage",
    async ({ damage, message, probed }) => {
      const { box, old, paths, plan } = await setUp();
      await spoilProgram(old, damage);
      const denied = backend();
      await unchanged(box.agentDir, async () => {
        await expect(reusableExecutable(box.agentDir)).rejects.toThrow(message);
        await expect(applyLocal(box.agentDir, plan, denied, ignore)).rejects.toThrow(
          "already set up",
        );
      });
      expect(denied.acquire).not.toHaveBeenCalled();
      expect(old.calls()).toStrictEqual(safeVersionCalls(probed));
      await expect(tree(paths.journal)).resolves.toBeUndefined();
    },
  );

  test.each([
    ...competitorFiles.map((file) => ({ file, incompatible: false })),
    ...(["installed", "prepared", "target"] as const).map((file) => ({ file, incompatible: true })),
  ])(
    "rejects competing $file changes during acquisition (old program incompatible=$incompatible)",
    async ({ file, incompatible }) => {
      const { box, old, paths, plan, descriptor } = await cacheOnly({
        version: { capabilities: localCaps.slice(0, -1) },
      });
      await prepareOrphanRace(old, incompatible);
      const next = await gatewayStub(box);
      const competitor = acquisitionCompetitor(
        { box, old, paths, descriptor },
        file,
        incompatible,
        next,
      );
      const { acquire } = competitor;
      await expect(applyLocal(box.agentDir, plan, { acquire }, ignore)).rejects.toThrow(
        /changed|already set up|damaged/u,
      );
      expect(acquire).toHaveBeenCalledOnce();
      const { expected, target } = competitor.snapshot();
      await expect(tree(box.agentDir)).resolves.toStrictEqual(expected);
      await expect(tree(old.executable)).resolves.toStrictEqual(target);
      await expect(tree(`${old.executable}.ran`)).resolves.toBeUndefined();
      expect(
        old.calls().every((call) => JSON.stringify(call) === JSON.stringify(versionCall)),
      ).toBe(true);
      expect(next.calls()).toStrictEqual([versionCall, lockCall(paths)]);
    },
  );

  test.each(
    ["missing", "script", "symlink", "non-executable", "FIFO", "oversized"].map((kind) => ({
      kind,
      error: badProgramMessage(kind),
    })),
  )("managed read refuses the $kind executable without running it", async ({ kind, error }) => {
    const { box, old, config } = await setUp();
    const path = old.executable;
    await replaceProgramFile(box, path, kind);
    await unchanged(box.agentDir, async () => {
      await expect(readManaged(box.agentDir, config)).rejects.toThrow(error);
    });
    expect(old.calls()).toStrictEqual([]);
    await expect(tree(`${path}.ran`)).resolves.toBeUndefined();
  });

  test("a regular executable exactly 128 MiB is eligible for hashing", async () => {
    const box = await sandbox();
    const path = join(box.root, "at-limit");
    await writeFile(path, "", { mode: 0o700 });
    await truncate(path, 128 * 1024 * 1024);
    const hash = createHash("sha256");
    const block = Buffer.alloc(1024 * 1024);
    for (let megabyte = 0; megabyte < 128; megabyte += 1) {
      hash.update(block);
    }
    await expect(executableDigest(path)).resolves.toBe(hash.digest("hex"));
  });

  test.each(["missing", "tampered", "config-generation-v1", "gateway-control-v1"])(
    "a no-pin orphan with %s does not offer Apply or write on cancellation",
    async (damage) => {
      const { box, old } = await cacheOnly({
        version: { capabilities: localCaps.filter((cap) => cap !== damage) },
      });
      await spoilProgram(old, damage);
      const activate = neverActivate();
      await unchanged(box.agentDir, async () => {
        const route = await prepareSetup(box.agentDir, activate, undefined, undefined, noPin);
        const apply = rows(route.screen?.(failProgress)).find((item) => item.label === "Apply");
        expect(apply).toMatchObject({
          value: contains("Blocked"),
          activation: { kind: "none" },
        });
        expect(route.cancelled()).toMatchObject({
          message: contains("Setup unavailable"),
          level: "warning",
        });
      });
      expect(activate).not.toHaveBeenCalled();
      await expect(tree(`${old.executable}.ran`)).resolves.toBeUndefined();
      expect(old.calls()).toStrictEqual(safeVersionCalls(damage.endsWith("-v1")));
    },
  );

  test("remote discovery refuses a hash-valid local-only cache without changing it", async () => {
    const { box, old } = await cacheOnly({ version: { release: null, capabilities: localCaps } });
    await unchanged(box.agentDir, async () => {
      await expect(reusableExecutable(box.agentDir)).resolves.toBe(old.executable);
      await expect(
        reusableExecutable(box.agentDir, GATEWAY_REMOTE_SETUP_CAPABILITIES),
      ).resolves.toBeUndefined();
    });
    expect(old.calls()).toStrictEqual([versionCall, versionCall]);
  });

  test("version probing accepts exactly 16,384 bytes and refuses 16,385 before locking", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box, sizedVersion(16_384));
    await expect(validateExecutable(stub.executable)).resolves.toBeUndefined();
    await stub.configure(sizedVersion(16_385));
    await unchanged(box.agentDir, async () => {
      await expect(validateExecutable(stub.executable)).rejects.toThrow(/maxBuffer/u);
      await expect(validateExecutable("pi-gateway")).rejects.toThrow("path is not absolute");
    });
    expect(stub.calls()).toStrictEqual([versionCall, versionCall]);
  });

  test("Doctor and Reset keep superseded installs; the next managed start prunes only eligible directories and caps logs", async () => {
    const { box, old, paths, setup, plan } = await setUp();
    const retired = installFolder(paths.directory, "install", "1");
    const repair = installFolder(paths.directory, "repair-install", "2");
    const tooNew = installFolder(paths.directory, "install", "3");
    const link = installFolder(paths.directory, "install", "4");
    const unknown = join(paths.directory, "install-custom");
    await Promise.all([
      agedDirectory(retired, 3601),
      agedDirectory(repair, 3601),
      agedDirectory(tooNew, 3599),
      agedDirectory(unknown, 3601),
    ]);
    await symlink(unknown, link);
    const unreferenced = [retired, repair, tooNew, link, unknown];
    const before = await Promise.all(unreferenced.map(async (path) => tree(path)));
    await doctorReport(box.agentDir);
    await resetLocal(box.agentDir);
    await expect(Promise.all(unreferenced.map(async (path) => tree(path)))).resolves.toStrictEqual(
      before,
    );
    await applyLocal(box.agentDir, plan, backend(), ignore);
    const logs = Array.from({ length: 22 }, (_, index) => index);
    await Promise.all(logs.map(async (index) => writeLog(paths.directory, index, 60 - index)));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(fixedSeconds * 1000);
    try {
      const start = old.calls().length;
      await expect(
        managedLauncher(setup)(Number.POSITIVE_INFINITY, box.signal),
      ).resolves.toStrictEqual({ gatewaySha256: setup.gatewaySha256 });
      await expect(old.called(start + 1)).resolves.toStrictEqual([
        "--managed",
        "--config",
        paths.gateway,
      ]);
    } finally {
      vi.useRealTimers();
    }
    await expect(Promise.all(unreferenced.map(async (path) => tree(path)))).resolves.toStrictEqual([
      undefined,
      undefined,
      ...before.slice(2),
    ]);
    const names = await readdir(paths.directory);
    const present = names.filter((name) => /^startup-[a-f0-9]{24}\.log$/u.test(name));
    expect(present).toHaveLength(20);
    expect(
      present.filter((name) => logs.some((index) => logName(index) === name)).toSorted(),
    ).toStrictEqual(logs.slice(3).map((index) => logName(index)));
  });

  test("startup log cleanup keeps the newest log even when all logs are over fourteen days old", async () => {
    const box = await sandbox();
    await Promise.all([writeLog(box.root, 1, 15 * 86_400), writeLog(box.root, 2, 16 * 86_400)]);
    await expect(pruneStartupLogs(box.root, fixedSeconds * 1000)).resolves.toBe(1);
    await expect(readFile(join(box.root, logName(1)), "utf8")).resolves.toBe("start 1");
    await expect(tree(join(box.root, logName(2)))).resolves.toBeUndefined();
  });

  test.each(["pending.json", "prepared.json", "repair.json", "reset.json"])(
    "keeps superseded installs during recovery of %s",
    async (ledger) => {
      const { box, paths } = await cacheOnly();
      const retired = installFolder(paths.directory, "install", "1");
      await agedDirectory(retired, 3601);
      await privateFile(join(paths.directory, ledger), "{}");
      await unchanged(box.agentDir, async () => {
        await expect(
          pruneSupersededInstalls(paths.directory, [], fixedSeconds * 1000),
        ).resolves.toBe(0);
      });
    },
  );
});
