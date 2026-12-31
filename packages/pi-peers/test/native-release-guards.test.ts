import assert from "node:assert/strict";
import fs, {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import type { Run } from "./native-release-fixture.js";
import {
  expectCleanup,
  expectPrepareRefusal,
  expectRefusal,
  fingerprint,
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
  ...(
    [
      ["dev", "device"],
      ["ino", "inode"],
    ] as const
  ).map(([key, name]) => ({
    name: `a record with only the wrong ${name}`,
    message: "Nix root identity, ownership or mode changed",
    arrange: async (run: Run) =>
      writeFile(
        run.record,
        JSON.stringify({ ...run.recordData, [key]: String(BigInt(run.identity[key]) + 1n) }),
      ),
  })),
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

const storePath = `/nix/store/${"a".repeat(32)}-test-gateway/bin/pi-gateway`;
const storeBytes = "pinned gateway bytes\n";
const storeSha = "7e8e859fe6e3bf6219313748db8e4f64c0bc631def7f889af969039360d390e8";

async function localStore(run: Run) {
  const binary = join(run.runner, "local-store-gateway");
  await writeFile(binary, storeBytes, { mode: 0o500 });
  await writeFile(
    run.record,
    JSON.stringify({ ...run.recordData, executable: storePath, binarySha256: storeSha }),
  );
  return binary;
}

async function withLocalStore<T>(
  binary: string,
  command: () => Promise<T>,
  atFirstRead?: () => Promise<void>,
) {
  const open = fs.open;
  let beforeRead = atFirstRead;
  const boundary = vi.spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
    if (path !== storePath) {
      return open(path, flags, mode);
    }
    const action = beforeRead;
    beforeRead = undefined;
    await action?.();
    return open(binary, flags, mode);
  });
  try {
    return await command();
  } finally {
    boundary.mockRestore();
    syncBuiltinESMExports();
  }
}

async function failPrivateHome(runner: string, record: string, absentPath: string, host: string) {
  const makeDirectory = fs.mkdir;
  const pending: Array<Promise<string | undefined>> = [];
  let preparing: string | undefined;
  const boundary = vi.spyOn(fs, "mkdir").mockImplementation(async (path, options) => {
    if (
      typeof path === "string" &&
      dirname(dirname(path)) === runner &&
      basename(path) === "home"
    ) {
      preparing = await readFile(record, "utf8");
      return makeDirectory(absentPath, options);
    }
    const creating = makeDirectory(path, options);
    pending.push(creating);
    return creating;
  });
  try {
    const result = await invoke(
      "prepare",
      "--runner-temp",
      runner,
      "--target",
      host,
      "--out",
      record,
    );
    return { preparing, result };
  } finally {
    boundary.mockRestore();
    syncBuiltinESMExports();
    await Promise.allSettled(pending);
  }
}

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

  test("prepare saves a redacted failed record after creating the owned root", async () => {
    const box = await sandbox();
    assert(target !== undefined);
    const out = join(box.root, "run.json");
    const absent = join(box.root, "ghp_releasefixture", "github_pat_releasefixture");
    const diagnostic = `ENOENT: no such file or directory, mkdir '${box.root}/[redacted]/[redacted]'`;
    const { preparing, result } = await failPrivateHome(box.root, out, absent, target);
    assert(preparing !== undefined);
    expect(JSON.parse(preparing)).toMatchObject({ status: "preparing", target });
    expectRefusal(result, diagnostic);
    const entries = await readdir(box.root);
    const roots = entries.filter((name) => name.startsWith("gateway-nix-"));
    expect(roots).toHaveLength(1);
    const [name] = roots;
    assert(name !== undefined);
    const root = join(box.root, name);
    const stat = await lstat(root, { bigint: true });
    expect(stat.isDirectory()).toBe(true);
    const marker = await readFile(join(root, "owner.json"), "utf8");
    const failed = await readFile(out, "utf8");
    expect(
      failed.replaceAll(/ghp_releasefixture|github_pat_releasefixture/gu, "<token leaked>"),
    ).not.toContain("<token leaked>");
    expect(JSON.parse(failed)).toMatchObject({
      root,
      target,
      dev: String(stat.dev),
      ino: String(stat.ino),
      uid: process.getuid?.(),
      status: "failed",
      retained: "root kept for runner teardown",
      error: diagnostic,
    });
    expect(JSON.parse(marker)).toMatchObject({
      root,
      dev: String(stat.dev),
      ino: String(stat.ino),
      uid: process.getuid?.(),
    });
  });

  test("install-fixture refuses a new inode planted after authentication and preserves the replacement", async () => {
    const box = await sandbox();
    const run = await owned(join(box.root, "runner"));
    const binary = await localStore(run);
    const replacement = join(run.consumer, "replacement");
    await writeFile(replacement, "replacement fixture bytes\n", { mode: 0o600 });
    const expected = await fingerprint(replacement);
    const unchanged = [run.record, run.marker, run.extracted, binary];
    const before = await inventory(unchanged);
    const result = await withLocalStore(
      binary,
      async () => install(run),
      async () => rename(replacement, run.fixture),
    );
    expectRefusal(result, "Fixture changed while being verified");
    await expect(lstat(replacement)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fingerprint(run.fixture)).resolves.toStrictEqual(expected);
    await expect(inventory(unchanged)).resolves.toStrictEqual(before);
  });

  test.each(["0700", "4500", "2500", "1500"])(
    "verify-fixture accepts mode 0500 and refuses matching bytes in mode %s",
    async (mode) => {
      const box = await sandbox();
      const run = await owned(join(box.root, "runner"));
      const binary = await localStore(run);
      await chmod(run.fixture, 0o700);
      await writeFile(run.fixture, storeBytes);
      await chmod(run.fixture, 0o500);
      const verify = async () =>
        invoke(
          "verify-fixture",
          "--runner-temp",
          run.runner,
          "--record",
          run.record,
          "--fixture",
          run.fixture,
        );
      const valid = await withLocalStore(binary, verify);
      expect(valid).toStrictEqual({
        code: 0,
        stderr: "",
        stdout: `${JSON.stringify({ fixtureSha256: storeSha, mode: "0500", storeExecutable: storePath }, null, 2)}\n`,
      });
      const refusedMode = Number.parseInt(mode, 8);
      await chmod(run.fixture, refusedMode);
      const { mode: currentMode } = await lstat(run.fixture);
      expect(currentMode & 0o7777).toBe(refusedMode);
      const paths = [...ownedPaths(run), binary];
      const before = await inventory(paths);
      expectRefusal(
        await withLocalStore(binary, verify),
        "Fixture is not this run's Nix binary with mode 0500",
      );
      await expect(inventory(paths)).resolves.toStrictEqual(before);
    },
  );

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
