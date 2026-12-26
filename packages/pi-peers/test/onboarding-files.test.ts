import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";
import { createPrivate, durableUnlink } from "../onboarding/files.js";

const run = promisify(execFile);
const repository = path.resolve(import.meta.dirname, "../../..");
const filesSource = path.resolve(import.meta.dirname, "../onboarding/files.ts");

const swapScript = `
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createJiti } from "jiti";
const [source, folder, replacement] = process.argv.slice(1);
const { rename, unlink } = fs;
fs.unlink = async (file) => {
  await unlink(file);
  await rename(folder, folder + ".aside");
  await rename(replacement, folder);
};
syncBuiltinESMExports();
const { durableUnlink } = await createJiti(import.meta.url).import(source);
try {
  await durableUnlink(folder + "/entry");
  console.log("synced");
} catch (error) {
  console.log(error instanceof Error ? error.message : String(error));
}
`;

const roots: Array<string> = [];

async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "pi-files-test-"));
  roots.push(root);

  return root;
}

async function folderWithEntry(root: string): Promise<string> {
  const folder = path.join(root, "folder");
  await mkdir(folder, { mode: 0o700 });
  await writeFile(path.join(folder, "entry"), "x", { mode: 0o600 });

  return folder;
}

async function unlinkWhileSwapping(folder: string, replacement: string): Promise<string> {
  const { stdout } = await run(
    process.execPath,
    ["--input-type=module", "-e", swapScript, filesSource, folder, replacement],
    { cwd: repository, timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 65_536 },
  );

  return stdout.trim();
}

describe("the folder sync after a change", () => {
  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("syncs a real directory", async () => {
    const folder = await folderWithEntry(await fixtureRoot());
    await expect(durableUnlink(path.join(folder, "entry"))).resolves.toBeUndefined();
    await expect(readdir(folder)).resolves.toStrictEqual([]);
  });

  test("refuses a regular file and a symlink without following it", async () => {
    const root = await fixtureRoot();
    const folder = await folderWithEntry(root);
    const link = path.join(root, "link");
    await symlink(folder, link);
    await expect(durableUnlink(path.join(link, "entry"))).rejects.toMatchObject({
      code: "ELOOP",
      syscall: "open",
    });
    await writeFile(path.join(folder, "entry"), "x", { mode: 0o600 });
    const file = path.join(root, "file");
    await writeFile(file, "x", { mode: 0o600 });
    await expect(unlinkWhileSwapping(folder, file)).resolves.toBe(
      "The folder to sync is not a folder",
    );
  });

  test("rejects a named FIFO without blocking", { timeout: 30_000 }, async () => {
    const root = await fixtureRoot();
    const folder = await folderWithEntry(root);
    const fifo = path.join(root, "fifo");
    await run("/usr/bin/mkfifo", ["-m", "600", fifo], { timeout: 5000 });
    await expect(unlinkWhileSwapping(folder, fifo)).resolves.toBe(
      "The folder to sync is not a folder",
    );
    const stat = await lstat(folder);
    expect(stat.isFIFO()).toBe(true);
  });
});

function smallestSizeSeen(file: string) {
  let smallest = Number.POSITIVE_INFINITY;
  let pending: NodeJS.Immediate | undefined;

  const poll = () => {
    const size = statSync(file, { throwIfNoEntry: false })?.size;
    smallest = Math.min(smallest, size ?? smallest);
    pending = setImmediate(poll);
  };

  pending = setImmediate(poll);

  return {
    stop: () => {
      clearImmediate(pending);

      return smallest;
    },
  };
}

describe("createPrivate", () => {
  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("the file never exists under its name with less than its whole content", async () => {
    const root = await fixtureRoot();
    const file = path.join(root, "setup.json");
    const content = "x".repeat(64 * 1024 * 1024);
    const watch = smallestSizeSeen(file);

    try {
      await createPrivate(file, content);
    } finally {
      expect(watch.stop()).toBe(content.length);
    }

    await expect(readdir(root)).resolves.toStrictEqual(["setup.json"]);
    const stat = await lstat(file);
    expect([stat.mode & 0o777, stat.nlink]).toStrictEqual([0o600, 1]);
  });

  test("an existing file or link is refused, kept, and no staged file is left", async () => {
    const root = await fixtureRoot();
    const file = path.join(root, "setup.json");
    await writeFile(file, "kept", { mode: 0o600 });
    await expect(createPrivate(file, "new")).rejects.toMatchObject({ code: "EEXIST" });
    await expect(readFile(file, "utf8")).resolves.toBe("kept");
    const link = path.join(root, "link.json");
    await symlink(file, link);
    await expect(createPrivate(link, "new")).rejects.toMatchObject({ code: "EEXIST" });
    await expect(readFile(file, "utf8")).resolves.toBe("kept");
    const entries = await readdir(root);
    expect(entries.toSorted()).toStrictEqual(["link.json", "setup.json"]);
  });
});
