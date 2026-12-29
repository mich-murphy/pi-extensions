import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { BigIntStats, Stats, StatOptions } from "node:fs";
import fs, {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  symlink,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { errnoCode } from "../../../shared/errno.js";
import { executableDigest } from "../../onboarding/backend.js";
import {
  createPrivate,
  durableRename,
  durableUnlink,
  privateDirectory,
  regularBytes,
} from "../../onboarding/files.js";
import { replaceOwned } from "../../onboarding/owned-file.js";
import { sandbox } from "./support.js";

const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const changed = { reason: "the saved settings changed", fix: "Open /peers again to review them" };

async function mode(file: string): Promise<number> {
  const entry = await lstat(file);
  return entry.mode & 0o777;
}

describe("private setup files", () => {
  test("reads exactly 32 KiB but refuses larger and nonregular saved records", async () => {
    const box = await sandbox();
    const file = join(box.home, "setup.json");
    const bytes = Buffer.alloc(32_768, 122);
    await expect(regularBytes(file)).resolves.toBeUndefined();
    await writeFile(file, bytes);
    await expect(regularBytes(file)).resolves.toStrictEqual(bytes);
    await truncate(file, 32_769);
    const reason = "A setup file is not a regular file or is too large";
    await expect(regularBytes(file)).rejects.toThrow(reason);
    await expect(regularBytes(box.home)).rejects.toThrow(reason);
  });

  test.each([
    ["saved record", regularBytes, 32_768, "A setup file is too large"],
    ["executable", executableDigest, 134_217_728, "The gateway program grew while it was checked"],
  ] as const)(
    "rejects %s growth after checking the descriptor size",
    async (_kind, read, limit, reason) => {
      const box = await sandbox();
      const file = join(box.home, "candidate");
      await writeFile(file, "x", { mode: 0o700, flag: "wx" });
      const growth = await growAfterStat(file, limit + 1);
      await growth.run(async () => {
        await expect(read(file)).rejects.toThrow(reason);
      });
      expect(growth.sizes).toStrictEqual([1]);
      await expect(lstat(file)).resolves.toMatchObject({ size: limit + 1 });
    },
  );

  test("follows a saved-record symlink only when explicitly asked", async () => {
    const box = await sandbox();
    const file = join(box.home, "setup.json");
    const link = join(box.home, "alias.json");
    const bytes = Buffer.from("saved\n");
    await writeFile(file, bytes);
    await symlink("setup.json", link);
    await expect(regularBytes(link)).rejects.toThrow(
      "A setup file is not a regular file or is too large",
    );
    await expect(regularBytes(link, true)).resolves.toStrictEqual(bytes);
    await expect(readlink(link)).resolves.toBe("setup.json");
    await expect(readFile(file)).resolves.toStrictEqual(bytes);
  });

  test("hashes exact executable bytes and rejects non-executable files, links, directories and oversize files", async () => {
    const box = await sandbox();
    const file = join(box.home, "pi-gateway");
    const bytes = Buffer.from([0, 1, 255, 10]);
    await writeFile(file, bytes, { mode: 0o600 });
    const reason = "The gateway program is not a normal program file; repair the installation";
    await expect(executableDigest(file)).rejects.toThrow(reason);
    await chmod(file, 0o500);
    await expect(executableDigest(file)).resolves.toBe(hash(bytes));
    const link = join(box.home, "alias");
    await symlink("pi-gateway", link);
    await expect(executableDigest(link)).rejects.toMatchObject({ code: "ELOOP" });
    await expect(executableDigest(box.home)).rejects.toThrow(reason);
    await chmod(file, 0o700);
    await truncate(file, 134_217_728);
    const expected = createHash("sha256").update(bytes);
    const zeros = Buffer.alloc(1_048_576);
    for (let i = 0; i < 127; i++) {
      expected.update(zeros);
    }
    expected.update(zeros.subarray(bytes.length));
    await expect(executableDigest(file)).resolves.toBe(expected.digest("hex"));
    await truncate(file, 134_217_729);
    await expect(executableDigest(file)).rejects.toThrow(reason);
  });

  test("creates missing private components without changing existing ancestor modes", async () => {
    const box = await sandbox();
    const ancestor = join(box.home, "existing");
    const parent = join(ancestor, "new");
    const directory = join(parent, "private");
    await mkdir(ancestor);
    await chmod(ancestor, 0o775);
    await privateDirectory(directory);
    await expect(mode(parent)).resolves.toBe(0o700);
    await expect(mode(directory)).resolves.toBe(0o700);
    await expect(mode(ancestor)).resolves.toBe(0o775);
    await expect(privateDirectory(directory)).resolves.toBeUndefined();
  });

  test("syncs each containing directory just after creating its missing child", async () => {
    const box = await sandbox();
    const parent = join(box.home, "new");
    const child = join(parent, "private");
    const observations: Array<[string, Array<string>]> = [];
    await withSyncedHandles(
      box.home,
      async (entry) => {
        await collectDirectorySync(entry, box.home, "starting directory", observations);
        await collectDirectorySync(entry, parent, "new parent", observations);
      },
      async () => privateDirectory(child),
    );
    expect(observations).toStrictEqual([
      ["starting directory", ["new"]],
      ["new parent", ["private"]],
    ]);
  });

  test.each([
    ["symlink component", async (entry: string) => symlink("real", entry)],
    ["regular-file component", async (entry: string) => writeFile(entry, "kept")],
  ])("does not descend through a %s", async (_type, seed) => {
    const box = await sandbox();
    const entry = join(box.home, "unsafe");
    const real = join(box.home, "real");
    await mkdir(real, { mode: 0o700 });
    await seed(entry);
    const previous = await lstat(entry);
    await expect(privateDirectory(join(entry, "uncreated"))).rejects.toMatchObject({
      message: `${entry} is a link, not a folder`,
      fix: "Use a Pi agent folder whose path has no links",
    });
    await expect(readdir(real)).resolves.toStrictEqual([]);
    await expect(lstat(entry)).resolves.toMatchObject({ ino: previous.ino, mode: previous.mode });
  });

  test("refuses an existing group-readable destination without chmod", async () => {
    const box = await sandbox();
    const folder = join(box.home, "directory");
    await mkdir(folder);
    await chmod(folder, 0o750);
    await expect(privateDirectory(folder)).rejects.toMatchObject({
      message: `${folder} is readable by other users`,
      fix: `Run chmod 700 ${folder}, then try again`,
    });
    await expect(mode(folder)).resolves.toBe(0o750);
  });

  test("publishes a complete private file and leaves no staging name or extra hard link", async () => {
    const box = await sandbox();
    const path = join(box.home, "setup.json");
    await createPrivate(path, "content");
    await expect(readFile(path, "utf8")).resolves.toBe("content");
    await expect(mode(path)).resolves.toBe(0o600);
    await expect(lstat(path)).resolves.toMatchObject({ nlink: 1 });
    await expect(readdir(box.home)).resolves.toStrictEqual(["setup.json"]);
  });

  test("flushes unpublished bytes before linking and syncs the containing folder after publication", async () => {
    const box = await sandbox();
    const path = join(box.home, "setup.json");
    const observations: Array<SyncSnapshot> = [];
    await withSyncedHandles(
      box.home,
      async (entry) => {
        observations.push(await publicationSnapshot(box.home, path, entry));
      },
      async () => createPrivate(path, "content"),
    );
    expect(observations).toStrictEqual([
      { kind: "staged", staged: "content", published: undefined },
      { kind: "containing folder", staged: undefined, published: "content" },
    ]);
  });

  test("does not expose a final name when the staged file cannot be written", async () => {
    const box = await sandbox();
    const filename = "a".repeat(250);
    await expect(createPrivate(join(box.home, filename), "content")).rejects.toMatchObject({
      code: "ENAMETOOLONG",
    });
    await expect(readdir(box.home)).resolves.toStrictEqual([]);
  });

  test.each(["ENOTSUP", "EOPNOTSUPP", "EPERM"])(
    "reports that the folder needs hard-link support when publication fails with %s",
    async (code) => {
      const box = await sandbox();
      const path = join(box.home, "setup.json");
      const error = Object.assign(new Error("link failed"), { code });
      await withLinkFailure(path, error, async () => {
        await expect(createPrivate(path, "content")).rejects.toMatchObject({
          folder: box.home,
          reason: `${box.home} doesn't allow hard links, which setup needs`,
          fix: "Use a Pi agent folder on a file system that supports them",
        });
      });
      await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readdir(box.home)).resolves.toStrictEqual([]);
    },
  );

  test("passes an unexpected link error through unchanged and removes the staged file", async () => {
    const box = await sandbox();
    const path = join(box.home, "setup.json");
    const error = Object.assign(new Error("link failed"), { code: "EIO" });
    await withLinkFailure(path, error, async () => {
      await expect(createPrivate(path, "content")).rejects.toBe(error);
    });
    await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readdir(box.home)).resolves.toStrictEqual([]);
  });

  test("refuses a second create without replacing the original inode, mode or bytes", async () => {
    const box = await sandbox();
    const path = join(box.home, "setup.json");
    await writeFile(path, "kept", { mode: 0o600 });
    const before = await lstat(path);
    await expect(createPrivate(path, "content")).rejects.toMatchObject({ code: "EEXIST" });
    await expect(lstat(path)).resolves.toMatchObject({
      ino: before.ino,
      mode: before.mode,
      nlink: 1,
    });
    await expect(readFile(path, "utf8")).resolves.toBe("kept");
    await expect(readdir(box.home)).resolves.toStrictEqual(["setup.json"]);
  });

  test("refuses to create through a symlink without modifying its target", async () => {
    const box = await sandbox();
    const target = join(box.home, "original");
    const path = join(box.home, "setup.json");
    await writeFile(target, "kept", { mode: 0o600 });
    await symlink("original", path);
    const before = await lstat(path);
    const saved = await lstat(target);
    await expect(createPrivate(path, "content")).rejects.toMatchObject({ code: "EEXIST" });
    await expect(readlink(path)).resolves.toBe("original");
    await expect(readFile(target, "utf8")).resolves.toBe("kept");
    await expect(lstat(path)).resolves.toMatchObject({ ino: before.ino, mode: before.mode });
    await expect(lstat(target)).resolves.toMatchObject({ ino: saved.ino, mode: saved.mode });
    await expect(readdir(box.home)).resolves.toStrictEqual(["original", "setup.json"]);
  });

  test("replaces settings with matching reviewed bytes and leaves no backup or staging files", async () => {
    const box = await sandbox();
    const path = join(box.home, "setup.json");
    await writeFile(path, "v0\n", { mode: 0o600 });
    await replaceOwned(path, hash("v0\n"), "v1\n");
    await expect(readFile(path, "utf8")).resolves.toBe("v1\n");
    await expect(mode(path)).resolves.toBe(0o600);
    await expect(readdir(box.home)).resolves.toStrictEqual(["setup.json"]);
  });

  test("will not recreate a deleted settings file or replace changed settings through a stale hash", async () => {
    const box = await sandbox();
    const path = join(box.home, "setup.json");
    await expect(replaceOwned(path, hash("v0\n"), "v1\n")).rejects.toMatchObject(changed);
    await expect(readdir(box.home)).resolves.toStrictEqual([]);
    await writeFile(path, "concurrent\n", { mode: 0o600 });
    const saved = await lstat(path);
    await expect(replaceOwned(path, hash("v0\n"), "v1\n")).rejects.toMatchObject(changed);
    await expect(readFile(path, "utf8")).resolves.toBe("concurrent\n");
    await expect(lstat(path)).resolves.toMatchObject({ ino: saved.ino, mode: saved.mode });
    await expect(readdir(box.home)).resolves.toStrictEqual(["setup.json"]);
  });

  test.each([
    [
      "edited",
      async (path: string) => writeFile(path, "concurrent\n"),
      "concurrent\n",
      ["setup.json"],
    ],
    ["deleted", async (path: string) => unlink(path), undefined, []],
  ] as const)(
    "keeps the competing result when settings are %s during the staged flush",
    async (_kind, compete, survivingBytes, names) => {
      const box = await sandbox();
      const path = join(box.home, "setup.json");
      await writeFile(path, "v0\n", { mode: 0o600 });
      const onFlush = vi.fn<(entry: Stats) => Promise<void>>(async (entry) => {
        const snapshot = await publicationSnapshot(box.home, path, entry);
        expect(snapshot).toStrictEqual({ kind: "staged", staged: "v1\n", published: "v0\n" });
        await compete(path);
      });
      await withSyncedHandles(box.home, onceForFile(onFlush), async () => {
        await expect(replaceOwned(path, hash("v0\n"), "v1\n")).rejects.toMatchObject(changed);
      });
      expect(onFlush).toHaveBeenCalledOnce();
      await expect(readOptional(path)).resolves.toBe(survivingBytes);
      await expect(readdir(box.home)).resolves.toStrictEqual(names);
    },
  );

  test("refuses to sync a source parent that rename replaced with a regular file", async () => {
    const box = await sandbox();
    const real = join(box.home, "real");
    const parent = join(box.home, "source-parent");
    await mkdir(real);
    await symlink("real", parent);
    await writeFile(join(real, "entry"), "content");
    await expect(durableRename(join(parent, "entry"), parent)).rejects.toThrow(
      "The folder to sync is not a folder",
    );
    await expect(readFile(parent, "utf8")).resolves.toBe("content");
    await expect(readdir(real)).resolves.toStrictEqual([]);
  });

  test("durably renames between real parents and unlinks from the new directory", async () => {
    const box = await sandbox();
    const from = join(box.home, "from");
    const to = join(box.home, "to");
    await Promise.all([mkdir(from), mkdir(to)]);
    const source = join(from, "entry");
    const destination = join(to, "entry");
    await writeFile(source, "content");
    await durableRename(source, destination);
    await expect(readdir(from)).resolves.toStrictEqual([]);
    await expect(readFile(destination, "utf8")).resolves.toBe("content");
    await durableUnlink(destination);
    await expect(readdir(to)).resolves.toStrictEqual([]);
  });

  test("will not sync a symbolic-link parent after unlink or rename", async () => {
    const box = await sandbox();
    const real = join(box.home, "real");
    const link = join(box.home, "link");
    await mkdir(real);
    await symlink("real", link);
    await Promise.all([
      writeFile(join(real, "unlink"), "content"),
      writeFile(join(real, "rename"), "content"),
    ]);
    const refusal = { code: "ELOOP", syscall: "open" };
    await expect(durableUnlink(join(link, "unlink"))).rejects.toMatchObject(refusal);
    await expect(
      durableRename(join(link, "rename"), join(box.home, "renamed")),
    ).rejects.toMatchObject(refusal);
    await expect(
      durableRename(join(box.home, "renamed"), join(link, "another")),
    ).rejects.toMatchObject(refusal);
    await expect(readlink(link)).resolves.toBe("real");
  });
});

type ObservedMethods = {
  sync: (this: FileHandle) => Promise<void>;
  stat: (this: FileHandle, options?: StatOptions) => Promise<Stats | BigIntStats>;
};

function isObservedMethods(value: unknown): value is ObservedMethods {
  return (
    typeof value === "object" &&
    value !== null &&
    "sync" in value &&
    typeof value.sync === "function" &&
    "stat" in value &&
    typeof value.stat === "function"
  );
}

async function fileHandlePrototype(path: string): Promise<ObservedMethods> {
  const handle = await open(path);
  try {
    const prototype: unknown = Reflect.getPrototypeOf(handle);
    assert(isObservedMethods(prototype));
    return prototype;
  } finally {
    await handle.close();
  }
}

async function withSyncedHandles(
  path: string,
  observe: (entry: Stats) => Promise<void>,
  run: () => Promise<void>,
): Promise<void> {
  const prototype = await fileHandlePrototype(path);
  const scope = new AsyncLocalStorage<boolean>();
  const sync = prototype.sync;
  const spy = vi.spyOn(prototype, "sync").mockImplementation(async function (this: FileHandle) {
    await sync.call(this);
    if (scope.getStore() === true) {
      await observe(await this.stat());
    }
  });
  try {
    await scope.run(true, run);
  } finally {
    spy.mockRestore();
  }
}

function sameEntry(actual: Stats | BigIntStats, expected: Stats): boolean {
  return actual.dev === expected.dev && actual.ino === expected.ino;
}

async function growAfterStat(file: string, size: number) {
  const prototype = await fileHandlePrototype(file);
  const known = await lstat(file);
  const stat = prototype.stat;
  const sizes: Array<number | bigint> = [];
  return {
    sizes,
    run: async (operation: () => Promise<void>): Promise<void> => {
      const spy = vi.spyOn(prototype, "stat").mockImplementation(async function (
        this: FileHandle,
        options,
      ) {
        const entry = await stat.call(this, options);
        if (sizes.length === 0 && sameEntry(entry, known)) {
          sizes.push(entry.size);
          await truncate(file, size);
        }
        return entry;
      });
      try {
        await operation();
      } finally {
        spy.mockRestore();
      }
    },
  };
}

async function collectDirectorySync(
  entry: Stats,
  path: string,
  label: string,
  observations: Array<[string, Array<string>]>,
): Promise<void> {
  const known = await lstat(path);
  if (sameEntry(entry, known)) {
    observations.push([label, await readdir(path)]);
  }
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

type SyncSnapshot = { kind: string; staged: string | undefined; published: string | undefined };

async function publicationSnapshot(
  home: string,
  path: string,
  entry: Stats,
): Promise<SyncSnapshot> {
  const names = await readdir(home);
  const staged = names.find((name) => name.startsWith("setup.json.staged-"));
  const published = await readOptional(path);
  if (entry.isDirectory()) {
    assert(sameEntry(entry, await lstat(home)));
    assert(staged === undefined);
    return { kind: "containing folder", staged, published };
  }
  assert(staged !== undefined);
  const file = join(home, staged);
  assert(sameEntry(entry, await lstat(file)));
  return { kind: "staged", staged: await readFile(file, "utf8"), published };
}

function onceForFile(run: (entry: Stats) => Promise<void>) {
  let called = false;
  return async (entry: Stats): Promise<void> => {
    if (!called && entry.isFile()) {
      called = true;
      await run(entry);
    }
  };
}

async function withLinkFailure(
  path: string,
  error: Error,
  operation: () => Promise<void>,
): Promise<void> {
  const link = fs.link;
  try {
    fs.link = async (source, destination) => {
      if (destination === path) {
        throw error;
      }
      await link(source, destination);
    };
    syncBuiltinESMExports();
    await operation();
  } finally {
    fs.link = link;
    syncBuiltinESMExports();
  }
}
