import { statSync } from "node:fs";
import {
  lstat,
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
import { afterEach, describe, expect, test } from "vitest";
import { createPrivate } from "../onboarding/files.js";

const roots: Array<string> = [];

async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "pi-files-test-"));
  roots.push(root);

  return root;
}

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

  test("a folder reached through a symlink is not synced", async () => {
    const root = await fixtureRoot();
    const link = path.join(root, "link");
    await symlink(root, link);
    await expect(createPrivate(path.join(link, "setup.json"), "x")).rejects.toMatchObject({
      code: "ELOOP",
      syscall: "open",
    });
  });
});
