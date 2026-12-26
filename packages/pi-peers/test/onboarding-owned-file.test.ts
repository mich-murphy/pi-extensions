import { readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { digest } from "../onboarding/files.js";
import { replaceOwned } from "../onboarding/owned-file.js";

function rewriteOnceStaged(root: string, file: string): () => void {
  let pending: NodeJS.Immediate | undefined;

  const poll = () => {
    if (readdirSync(root).some((name) => name.includes(".staged-"))) {
      writeFileSync(file, "concurrent\n");

      return;
    }

    pending = setImmediate(poll);
  };

  pending = setImmediate(poll);

  return () => {
    clearImmediate(pending);
  };
}

const roots: Array<string> = [];

async function ownedFile(): Promise<{ root: string; file: string }> {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "pi-owned-file-test-"));
  roots.push(root);
  const file = path.join(root, "setup.json");
  await writeFile(file, "v0\n", { mode: 0o600 });

  return { root, file };
}

describe("replaceOwned", () => {
  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a file changed between the two checks is kept and no staged file is left", async () => {
    const { root, file } = await ownedFile();

    const stop = rewriteOnceStaged(root, file);

    try {
      await expect(replaceOwned(file, digest("v0\n"), "refused\n")).rejects.toThrow(
        "the saved settings changed",
      );
    } finally {
      stop();
    }

    await expect(readFile(file, "utf8")).resolves.toBe("concurrent\n");
    const entries = await readdir(root);
    expect(entries.filter((name) => name.includes(".staged-"))).toStrictEqual([]);
  });

  test("a successful replace leaves only the replaced file", async () => {
    const { root, file } = await ownedFile();
    await replaceOwned(file, digest("v0\n"), "v1\n");
    await expect(readFile(file, "utf8")).resolves.toBe("v1\n");
    await expect(readdir(root)).resolves.toStrictEqual(["setup.json"]);
  });
});
