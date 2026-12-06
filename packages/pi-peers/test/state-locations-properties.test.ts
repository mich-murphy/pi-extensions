import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.js";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.js";
import { loadConfiguration } from "../adapter/config.js";
import { stateLocations } from "../adapter/locations.js";
import communication from "../index.js";
import type { PeersContext } from "../index.js";
import { setupPaths } from "../onboarding/backend.js";
import { extensionFixture } from "./extension-fixture.js";
import { inboxFixture } from "./inbox-session-fixture.js";

const sets = {
  current: { config: "pi-peers.json", directory: "pi-peers" },
  legacy: { config: "session-communication.json", directory: "comms" },
};

function drawSet(tc: TestCase) {
  return {
    config: tc.draw(booleans()),
    entry: tc.draw(sampledFrom(["absent", "directory", "file"] as const)),
  };
}

function drawProfile(tc: TestCase) {
  return { current: drawSet(tc), legacy: drawSet(tc) };
}

type Half = ReturnType<typeof drawSet>;
type Profile = ReturnType<typeof drawProfile>;

function config(root: string, machineId: string) {
  return {
    machineId,
    socketPath: join(root, "s"),
    scopeIds: ["team"],
    label: "Profile",
    policies: [],
  };
}

async function populateSet(agent: string, kind: keyof Profile, shape: Half, machineId: string) {
  const path = join(agent, sets[kind].config);
  const entry = join(agent, sets[kind].directory);
  const bytes = JSON.stringify(config(agent, machineId));
  if (shape.config) {
    await writeFile(path, bytes);
  }
  const writers = {
    absent: async () => undefined,
    directory: async () => mkdir(entry),
    file: async () => writeFile(entry, machineId),
  };
  await writers[shape.entry]();
  return [path, shape.config ? bytes : undefined] as const;
}

async function populateProfile(agent: string, shape: Profile, name: string) {
  await mkdir(agent);
  return Promise.all([
    populateSet(agent, "current", shape.current, `${name}-current`),
    populateSet(agent, "legacy", shape.legacy, `${name}-legacy`),
  ]);
}

const present = (set: Half) => set.config || set.entry !== "absent";

async function assertProfile(
  root: string,
  agent: string,
  via: string,
  shape: Profile,
  name: string,
) {
  const kind = !present(shape.current) && present(shape.legacy) ? "legacy" : "current";
  const { active, ignored } = stateLocations(via);
  const directory = join(agent, sets[kind].directory);
  const adapter = join(via, sets[kind].config);
  const socket = setupPaths(via).socket;
  const expected = shape[kind].config ? config(agent, `${name}-${kind}`) : undefined;
  expect(active).toMatchObject({
    kind,
    config: adapter,
    directory,
    socketRoot: sets[kind].directory,
  });
  expect(ignored?.kind).toBe(
    present(shape.current) && present(shape.legacy) ? "legacy" : undefined,
  );
  expect(setupPaths(via)).toMatchObject({
    directory,
    adapter,
    gateway: join(directory, "gateway.json"),
    socket,
  });
  expect(socket).toBe(join(root, ".pi", sets[kind].directory, active.id, "s"));
  expect(socket).toBe(setupPaths(agent).socket);
  await expect(loadConfiguration(via)).resolves.toStrictEqual(expected);
  return { socket, expected: shape[kind].entry === "file" ? undefined : expected?.machineId };
}

function projectContext(project: string): PeersContext {
  return {
    mode: "rpc",
    hasUI: false,
    signal: undefined,
    isIdle: () => true,
    sessionManager: {
      getCwd: () => project,
      getSessionId: () => "profile",
      getSessionName: () => undefined,
      getHeader: () => null,
    },
    ui: {
      select: async () => undefined,
      input: async () => undefined,
      notify: () => undefined,
      setStatus: () => undefined,
    },
  };
}

async function assertProjectNotLoaded(project: string, expected: string | undefined) {
  const ext = extensionFixture();
  const machines: Array<string> = [];
  const ctx = projectContext(project);
  communication(ext.api, {
    description: "In-process runtime recorder",
    backend: {
      acquire: async () => {
        throw new Error("Unexpected acquisition");
      },
    },
    runtime: async (chosen) => {
      machines.push(chosen.machineId);
      const { session } = inboxFixture();
      return {
        session,
        dispose: async () => {
          session.close();
        },
      };
    },
  });
  try {
    await ext.event("session_start", { type: "session_start" }, ctx);
    expect(machines).toStrictEqual(expected === undefined ? [] : [expected]);
  } finally {
    await ext.event("session_shutdown", { type: "session_shutdown" }, ctx);
  }
}

async function assertProfileBytes(entries: ReadonlyArray<readonly [string, string | undefined]>) {
  await Promise.all(
    entries.map(async ([path, bytes]) => {
      if (bytes === undefined) {
        await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
        return;
      }
      await expect(readFile(path, "utf8")).resolves.toBe(bytes);
    }),
  );
}

const profileReach = [
  "only project config",
  "state entry masks legacy config",
  "alias converges",
  "distinct profile sockets",
] as const;

async function assertIsolation(tc: TestCase, hit: (label: (typeof profileReach)[number]) => void) {
  const one = drawProfile(tc);
  const two = drawProfile(tc);
  tc.note(JSON.stringify({ one, two }));
  const root = await realpath(await mkdtemp(join(tmpdir(), "pa-loc-")));
  const first = join(root, "first");
  const second = join(root, "second");
  const alias = join(root, "alias");
  const project = join(root, "project");
  vi.stubEnv("HOME", root);
  vi.stubEnv("PI_CODING_AGENT_DIR", alias);
  try {
    const [firstBytes, secondBytes] = await Promise.all([
      populateProfile(first, one, "first"),
      populateProfile(second, two, "second"),
      mkdir(project),
    ]);
    await symlink(first, alias);
    const projectPath = join(project, sets.current.config);
    const projectBytes = JSON.stringify(config(project, "project"));
    await writeFile(projectPath, projectBytes);
    const [left, right] = await Promise.all([
      assertProfile(root, first, alias, one, "first"),
      assertProfile(root, second, second, two, "second"),
    ]);
    expect(left.socket).not.toBe(right.socket);
    await assertProjectNotLoaded(project, left.expected);
    await assertProfileBytes([...firstBytes, ...secondBytes, [projectPath, projectBytes]]);
    hit("alias converges");
    hit("distinct profile sockets");
    if (!present(one.current) && !present(one.legacy)) {
      hit("only project config");
    }
    if (!one.current.config && one.current.entry !== "absent" && one.legacy.config) {
      hit("state entry masks legacy config");
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}

describe("profile state isolation", () => {
  test(
    "profile aliases and separate profiles select complete state sets without loading project config",
    { timeout: propertyTimeout(5000) },
    async () => {
      const reached = await reachRun(propertySettings(), profileReach, assertIsolation);
      expect(reached.size).toBe(profileReach.length);
    },
  );
});
