import assert from "node:assert/strict";
import fs, { chmod, lstat, mkdir, readdir, symlink, truncate, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import type { Run } from "./native-release-fixture.js";
import {
  expectCleanup,
  expectPrepareRefusal,
  expectRefusal,
  foreignText,
  installArgs,
  inventory,
  owned,
  ownedPaths,
  target,
} from "./native-release-fixture.js";
import { sandbox } from "./support/sandbox.js";

const nixExecutables = new Set([
  "/nix/var/nix/profiles/default/bin/nix",
  "/run/current-system/sw/bin/nix",
  "/usr/bin/nix",
  "/usr/local/bin/nix",
]);

async function invoke(...args: Array<string>) {
  const original = {
    argv: process.argv,
    code: process.exitCode,
    home: process.env.HOME,
    tmp: process.env.TMPDIR,
  };
  let stdout = "";
  let stderr = "";
  const output = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  });
  const errors = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  });
  const access = fs.access;
  const nixDiscovery = vi.spyOn(fs, "access").mockImplementation(async (path, mode) => {
    if (typeof path === "string" && nixExecutables.has(path)) {
      throw new Error("System Nix discovery is outside this test");
    }
    return access(path, mode);
  });
  try {
    syncBuiltinESMExports();
    process.argv = [process.execPath, "verify-gateway-nix.ts", ...args];
    process.exitCode = undefined;
    vi.resetModules();
    await import("../../../scripts/verify-gateway-nix.ts");
    return { code: process.exitCode ?? 0, stdout, stderr };
  } finally {
    process.argv = original.argv;
    process.exitCode = original.code;
    restoreEnv("HOME", original.home);
    restoreEnv("TMPDIR", original.tmp);
    errors.mockRestore();
    output.mockRestore();
    nixDiscovery.mockRestore();
    syncBuiltinESMExports();
  }
}

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) {
    Reflect.deleteProperty(process.env, name);
  } else {
    process.env[name] = value;
  }
}

async function cleanup(run: Run) {
  return invoke("cleanup", "--runner-temp", run.runner, "--record", run.record);
}

async function install(run: Run, fixture = run.fixture) {
  return invoke("install-fixture", "--runner-temp", run.runner, ...installArgs(run, fixture));
}

const cleanupCases = [
  {
    name: "a noncanonical recorded root",
    message: "Record does not name an owned Nix root",
    arrange: async (run: Run) =>
      writeFile(
        run.record,
        JSON.stringify({
          ...run.recordData,
          root: `${run.runner}/./${run.root.split("/").at(-1)}`,
        }),
      ),
  },
  {
    name: "a mismatched inode",
    message: "Nix root identity, ownership or mode changed",
    arrange: async (run: Run) =>
      writeFile(run.record, JSON.stringify({ ...run.recordData, ino: `${run.identity.ino}0` })),
  },
  {
    name: "a nonprivate root",
    message: "Nix root identity, ownership or mode changed",
    arrange: async (run: Run) => chmod(run.root, 0o755),
  },
  {
    name: "a forged marker nonce",
    message: "Nix root marker does not match record",
    arrange: async (run: Run) => {
      await chmod(run.marker, 0o600);
      await writeFile(run.marker, JSON.stringify({ ...run.identity, nonce: "c".repeat(32) }));
    },
  },
  {
    name: "a non-acquired run",
    message: "Nix record is not an acquired run (status preparing)",
    arrange: async (run: Run) =>
      writeFile(run.record, JSON.stringify({ ...run.recordData, status: "preparing" })),
  },
];

const parentRefusal = "Fixture directory is not canonical, owned and private from other writers";
const digestRefusal = "Fixture is not the authenticated native binary; refusing to replace";
const installCases = [
  {
    name: "an immediate fixture parent symlink",
    message: parentRefusal,
    arrange: async (run: Run) => {
      const alias = join(run.runner, "alias");
      await symlink(run.consumer, alias);
      return { fixture: join(alias, "pi-gateway"), paths: [alias] };
    },
  },
  {
    name: "a symlink higher in the fixture path",
    message: parentRefusal,
    arrange: async (run: Run) => {
      const alias = join(run.runner, "alias");
      await symlink(run.runner, alias);
      return { fixture: join(alias, "consumer", "pi-gateway"), paths: [alias] };
    },
  },
  {
    name: "a fixture digest that does not match the extracted record",
    message: digestRefusal,
    arrange: async (run: Run) => {
      await writeFile(run.extracted, JSON.stringify({ binarySha256: "c".repeat(64) }));
      return { fixture: run.fixture, paths: [] };
    },
  },
  {
    name: "an executable path outside the store after authenticating the fixture",
    message: "Not a Nix store gateway executable",
    arrange: async (run: Run) => ({ fixture: run.fixture, paths: [] }),
  },
];

describe("Nix release command guards", { concurrent: false }, () => {
  test.each(cleanupCases)(
    "cleanup refuses $name without deleting files",
    async ({ arrange, message }) => {
      const box = await sandbox();
      const run = await owned(join(box.root, "runner"));
      await arrange(run);
      const paths = ownedPaths(run);
      const before = await inventory(paths);
      expectRefusal(await cleanup(run), message);
      await expect(inventory(paths)).resolves.toStrictEqual(before);
    },
  );

  test("cleanup reports and removes only the acquired root", async () => {
    const box = await sandbox();
    const run = await owned(join(box.root, "runner"));
    const before = await inventory([run.record, run.fixture, run.extracted]);
    await expectCleanup(await cleanup(run), run, before);
  });

  test.each(installCases)(
    "install-fixture refuses $name without replacing files",
    async ({ arrange, message }) => {
      const box = await sandbox();
      const run = await owned(join(box.root, "runner"));
      const { fixture, paths: planted } = await arrange(run);
      const paths = [...ownedPaths(run), ...planted];
      const before = await inventory(paths);
      expectRefusal(await install(run, fixture), message);
      await expect(inventory(paths)).resolves.toStrictEqual(before);
    },
  );

  test.each([
    {
      name: "regular file",
      plant: async (out: string, _foreign: string) => writeFile(out, foreignText),
    },
    { name: "symlink", plant: async (out: string, foreign: string) => symlink(foreign, out) },
  ])("prepare refuses an existing $name and retains only its owner marker", async ({ plant }) => {
    const box = await sandbox();
    assert(target !== undefined);
    const runner = join(box.root, "runner");
    const out = join(runner, "out");
    const foreign = join(runner, "foreign");
    await mkdir(runner, { mode: 0o700 });
    await writeFile(foreign, foreignText);
    await plant(out, foreign);
    const paths = [out, foreign];
    const before = await inventory(paths);
    const oldNames = await readdir(runner);
    const result = await invoke(
      "prepare",
      "--runner-temp",
      runner,
      "--target",
      target,
      "--out",
      out,
    );
    await expectPrepareRefusal(result, runner, out, oldNames);
    await expect(inventory(paths)).resolves.toStrictEqual(before);
  });

  test("install-fixture authenticates a binary at the exact cap and refuses one byte more before hashing", async () => {
    const box = await sandbox();
    const run = await owned(join(box.root, "runner"));
    const exact = join(run.consumer, "exact");
    const oversized = join(run.consumer, "oversized");
    await writeFile(exact, "");
    await writeFile(oversized, "");
    await truncate(exact, 134_217_728);
    await truncate(oversized, 134_217_729);
    const observedExact = await lstat(exact, { bigint: true });
    const observedOversized = await lstat(oversized, { bigint: true });
    const before = await inventory(ownedPaths(run));
    expectRefusal(await install(run, exact), digestRefusal);
    expectRefusal(
      await install(run, oversized),
      `Refusing owned read of untrusted, non-regular or large file ${oversized}`,
    );
    await expect(lstat(exact, { bigint: true })).resolves.toMatchObject({
      ino: observedExact.ino,
      size: 134_217_728n,
      mtimeNs: observedExact.mtimeNs,
    });
    await expect(lstat(oversized, { bigint: true })).resolves.toMatchObject({
      ino: observedOversized.ino,
      size: 134_217_729n,
      mtimeNs: observedOversized.mtimeNs,
    });
    await expect(inventory(ownedPaths(run))).resolves.toStrictEqual(before);
  });

  test("restores process state when parsing throws before the command handler", async () => {
    const before = {
      argv: process.argv,
      stdout: Object.getOwnPropertyDescriptor(process.stdout, "write"),
      stderr: Object.getOwnPropertyDescriptor(process.stderr, "write"),
      access: fs.access,
      code: process.exitCode,
    };
    try {
      process.exitCode = 23;
      await expect(invoke("--unexpected-option")).rejects.toMatchObject({
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      });
      expect(process.exitCode).toBe(23);
    } finally {
      process.exitCode = before.code;
    }
    expect(process.argv).toBe(before.argv);
    expect(process.exitCode).toBe(before.code);
    expect(Object.getOwnPropertyDescriptor(process.stdout, "write")).toStrictEqual(before.stdout);
    expect(Object.getOwnPropertyDescriptor(process.stderr, "write")).toStrictEqual(before.stderr);
    expect(fs.access).toBe(before.access);
  });
});
