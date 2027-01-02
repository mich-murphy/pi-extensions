import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { loadConfiguration } from "../../adapter/config.js";
import { stateLocations } from "../../adapter/locations.js";
import { createAdapterRuntime } from "../../adapter/runtime.js";
import { setupPaths } from "../../onboarding/backend.js";
import { doctorReport } from "../../onboarding/doctor.js";
import { extensionHost, sandbox } from "./support.js";

const shapes = [
  { config: false, state: "absent" },
  { config: false, state: "directory" },
  { config: false, state: "file" },
  { config: true, state: "absent" },
  { config: true, state: "directory" },
  { config: true, state: "file" },
] as const;

type Shape = (typeof shapes)[number];
const cases = shapes.flatMap((current) => shapes.map((legacy) => ({ current, legacy })));
const names = {
  current: { config: "pi-peers.json", directory: "pi-peers" },
  legacy: { config: "session-communication.json", directory: "comms" },
} as const;

function config(machineId: string, socketPath: string) {
  return JSON.stringify({
    machineId,
    socketPath,
    scopeIds: ["local"],
    label: "private-label",
    policies: [],
  });
}

async function seed(
  profile: string,
  kind: keyof typeof names,
  shape: Shape,
  socket: string,
  machine: string,
) {
  const { config: file, directory } = names[kind];
  const raw = config(machine, socket);
  if (shape.config) {
    await writeFile(join(profile, file), raw);
  }
  if (shape.state === "directory") {
    await mkdir(join(profile, directory));
    await writeFile(join(profile, directory, "keep"), `original ${machine}`);
  } else if (shape.state === "file") {
    await writeFile(join(profile, directory), `original ${machine}`);
  }
  return { raw, file, directory, machine, shape };
}

function stateWitness(profile: string, directory: string, machine: string, state: Shape["state"]) {
  const contents = `original ${machine}`;
  return {
    absent: [],
    file: [[join(profile, directory), contents] as const],
    directory: [[join(profile, directory, "keep"), contents] as const],
  }[state];
}

async function unchanged(
  profile: string,
  ...sets: ReadonlyArray<Awaited<ReturnType<typeof seed>>>
) {
  const files = await readdir(profile);
  expect(files.toSorted()).toStrictEqual(
    sets
      .flatMap(({ file, directory, shape }) => [
        ...(shape.config ? [file] : []),
        ...(shape.state === "absent" ? [] : [directory]),
      ])
      .toSorted(),
  );
  const expectedFiles = sets.flatMap(({ raw, file, directory, machine, shape }) => [
    ...(shape.config ? [[join(profile, file), raw] as const] : []),
    ...stateWitness(profile, directory, machine, shape.state),
  ]);
  await Promise.all(
    expectedFiles.map(async ([path, contents]) => {
      await expect(readFile(path, "utf8")).resolves.toBe(contents);
    }),
  );
  const directories = sets.flatMap(({ directory, shape }) =>
    shape.state === "directory" ? [join(profile, directory)] : [],
  );
  await Promise.all(
    directories.map(async (path) => {
      await expect(readdir(path)).resolves.toStrictEqual(["keep"]);
    }),
  );
}

const present = ({ config: hasConfig, state }: Shape) => hasConfig || state !== "absent";
const id = (directory: string) => createHash("sha256").update(directory).digest("hex").slice(0, 16);

function savedFilesText(legacy: boolean, ignored: boolean): RegExp {
  if (legacy) {
    return /older.*keep working/u;
  }
  return ignored ? /present but ignored/u : /^Current/u;
}

async function checkDoctorFiles(
  agent: string,
  configPath: string,
  directory: string,
  oldConfig: string,
  oldDirectory: string,
  { useLegacy, both, hasConfig }: { useLegacy: boolean; both: boolean; hasConfig: boolean },
) {
  const report = await doctorReport(agent);
  expect(report.technical[0]).toBe(`User-agent config: ${configPath}`);
  expect(report.technical[1]).toMatch(useLegacy ? /^State set: legacy/u : /^State set: current/u);
  const saved = report.rows.find(({ label }) => label === "Saved files");
  expect(saved?.level).toBe(useLegacy || both ? "warn" : "ok");
  expect(saved?.value).toMatch(savedFilesText(useLegacy, both));
  expect(report.technical[1]).toContain(useLegacy ? directory : "pi-peers/");
  expect(report.technical.some((line) => line.startsWith("To migrate:"))).toBe(useLegacy);
  const legacyWarning = report.technical.find((line) => line.startsWith("Warning: legacy state"));
  expect(legacyWarning).toBe(
    both
      ? `Warning: legacy state (${join(agent, oldConfig)}, ${oldDirectory}) is present but ignored because current state exists; the two sets are never mixed.`
      : undefined,
  );
  expect(report.rows.find(({ label }) => label === "Config file")).toMatchObject({
    level: hasConfig ? "ok" : "warn",
  });
  expect(report.rows.find(({ label }) => label === "Config file")?.value).toContain(configPath);
  expect(JSON.stringify(report)).not.toContain("private-label");
}

async function checkProfile(
  real: string,
  agent: string,
  canonicalHome: string,
  [cur, old]: ReadonlyArray<Awaited<ReturnType<typeof seed>>>,
) {
  assert(cur && old);
  const useLegacy = !present(cur.shape) && present(old.shape);
  const both = present(cur.shape) && present(old.shape);
  const selected = useLegacy ? old : cur;
  const canonical = await realpath(real);
  const directory = join(canonical, selected.directory);
  const configPath = join(agent, selected.file);
  const expectedId = id(directory);
  const expectedSocket = join(canonicalHome, ".pi", selected.directory, expectedId, "s");
  const { active, ignored } = stateLocations(agent);
  expect(active).toStrictEqual({
    kind: useLegacy ? "legacy" : "current",
    config: configPath,
    directory,
    socketRoot: selected.directory,
    id: expectedId,
  });
  expect(ignored?.config).toBe(both ? join(agent, old.file) : undefined);
  expect(ignored?.directory).toBe(both ? join(canonical, old.directory) : undefined);
  expect(active.id).toMatch(/^[a-f0-9]{16}$/u);
  const paths = setupPaths(agent);
  expect(paths).toMatchObject({
    directory,
    adapter: configPath,
    gateway: join(directory, "gateway.json"),
    socket: expectedSocket,
  });
  expect(setupPaths(real)).toStrictEqual({ ...paths, adapter: join(real, selected.file) });
  const loaded = await loadConfiguration(agent);
  expect(loaded?.machineId).toBe(selected.shape.config ? selected.machine : undefined);
  await checkDoctorFiles(agent, configPath, directory, old.file, join(canonical, old.directory), {
    useLegacy,
    both,
    hasConfig: selected.shape.config,
  });
  return {
    expectedSocket,
    machine:
      selected.shape.config && selected.shape.state !== "file" ? selected.machine : undefined,
  };
}

const machines = (machine: string | undefined) => (machine === undefined ? [] : [machine]);

describe("Locations", () => {
  test.each(cases)(
    "selects one whole state set: current $current.config/$current.state, legacy $legacy.config/$legacy.state",
    async ({ current, legacy }) => {
      const box = await sandbox();
      const first = box.agentDir;
      const other = join(box.root, "b");
      const alias = join(box.root, "alias");
      await Promise.all([mkdir(first), mkdir(other)]);
      await symlink(first, alias);
      box.setEnv("PI_CODING_AGENT_DIR", alias);
      const project = join(box.root, "pi-peers.json");
      const projectBytes = config("project", join(box.root, "p"));
      await writeFile(project, projectBytes);
      const socket = join(box.root, "s");
      const profiles = await Promise.all([
        Promise.all([
          seed(first, "current", current, socket, "first-cur"),
          seed(first, "legacy", legacy, socket, "first-old"),
        ]),
        Promise.all([
          seed(other, "current", legacy, socket, "other-cur"),
          seed(other, "legacy", current, socket, "other-old"),
        ]),
      ]);
      const canonicalHome = await realpath(box.home);
      const defaults = await Promise.all([
        checkProfile(first, alias, canonicalHome, profiles[0]),
        checkProfile(other, other, canonicalHome, profiles[1]),
      ]);
      expect(defaults[0]?.expectedSocket).not.toBe(defaults[1]?.expectedSocket);
      expect(
        Buffer.byteLength(
          setupPaths(first).socket.replace(canonicalHome, "/Users/a-typical-user-name"),
        ),
      ).toBeLessThanOrEqual(100);
      const create = vi.fn<typeof createAdapterRuntime>(async (cfg, peer, host, ctx, ensure) =>
        createAdapterRuntime(cfg, peer, host, ctx, ensure, false),
      );
      const acquire = vi.fn<() => Promise<string>>(async () => {
        throw new Error("Unexpected acquisition");
      });
      const host = extensionHost(box, {
        setup: { backend: { acquire }, description: "offline", runtime: create },
      });
      await host.start();
      expect(create.mock.calls.map(([cfg]) => cfg.machineId)).toStrictEqual(
        machines(defaults[0]?.machine),
      );
      expect(acquire).not.toHaveBeenCalled();
      await host.shutdown();
      await unchanged(first, ...profiles[0]);
      await unchanged(other, ...profiles[1]);
      await expect(readFile(project, "utf8")).resolves.toBe(projectBytes);
    },
  );
});
