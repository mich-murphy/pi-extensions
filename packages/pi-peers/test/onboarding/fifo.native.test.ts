import assert from "node:assert/strict";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { acquireGateway } from "../../onboarding/acquire.js";
import type { AcquisitionPlanNative, AcquisitionSeams } from "../../onboarding/acquire.js";
import { GATEWAY_MANAGED_CAPABILITY, gatewayTarget } from "../../onboarding/catalog.js";
import { digest, durableUnlink } from "../../onboarding/files.js";
import { sandbox } from "./support.js";
import { bounded, output, trackChildren } from "./support.native.js";

async function artifact(root: string, children: ReturnType<typeof trackChildren>) {
  const target = gatewayTarget();
  assert(target !== undefined);
  const version = "1.2.3";
  const sourceRevision = "a".repeat(40);
  const binary = Buffer.alloc(64);
  if (target.endsWith("darwin")) {
    binary.writeUInt32LE(0xfe_ed_fa_cf, 0);
    binary.writeUInt32LE(0x01_00_00_0c, 4);
    binary.writeUInt32LE(2, 12);
  } else {
    binary.set([127, 69, 76, 70, 2, 1]);
    binary.writeUInt16LE(2, 16);
    binary.writeUInt16LE(target.startsWith("aarch64") ? 183 : 62, 18);
  }
  const identity = { schema: 2, version, sourceRevision, target };
  await Promise.all([
    fs.writeFile(join(root, "pi-gateway"), binary, { mode: 0o755 }),
    fs.writeFile(join(root, "release.json"), JSON.stringify(identity), { mode: 0o644 }),
  ]);
  const archive = join(root, "archive.tar.gz");
  await output(
    children.spawn(
      "/usr/bin/tar",
      ["--format=ustar", "-czf", archive, "pi-gateway", "release.json"],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
    ),
  );
  const bytes = await fs.readFile(archive);
  const manifest = JSON.stringify({
    ...identity,
    releaseTag: `pi-gateway-v${version}`,
    artifacts: [
      "aarch64-apple-darwin",
      "aarch64-unknown-linux-gnu",
      "x86_64-unknown-linux-gnu",
    ].map((platform) => ({
      ...identity,
      target: platform,
      file: `pi-gateway-${version}-${platform}.tar.gz`,
      size: bytes.length,
      sha256: digest(bytes),
      binarySize: binary.length,
      binarySha256: digest(binary),
    })),
  });
  return { bytes, manifest, target, version, sourceRevision };
}

async function noWriter<T>(operation: Promise<T>, fifo: string, open: typeof fs.open) {
  const outcome = operation.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  let result: Awaited<typeof outcome>;
  try {
    result = await bounded(outcome, "open with no FIFO writer", 1000);
  } catch (error) {
    const unblock = await open(fifo, constants.O_RDWR | constants.O_NONBLOCK);
    try {
      await bounded(outcome, "blocked open after releasing the FIFO");
    } finally {
      await unblock.close();
    }
    throw error;
  }
  if ("error" in result) {
    throw result.error;
  }
  return result.value;
}

function fifoMaker(children: ReturnType<typeof trackChildren>) {
  const fifo = async (path: string) => {
    await output(
      children.spawn("/usr/bin/mkfifo", ["-m", "600", path], { stdio: ["ignore", "pipe", "pipe"] }),
    );
    const entry = await fs.lstat(path);
    expect(entry.isFIFO()).toBe(true);
    expect(entry.mode & 0o777).toBe(0o600);
  };
  return fifo;
}

function stagedManifestOpen(
  fifo: (path: string) => Promise<void>,
  probes: ReadonlyArray<ReadonlyArray<string>>,
  originalOpen: typeof fs.open,
): AcquisitionSeams["fs"]["open"] {
  return async (path, flags, mode) => {
    if (typeof path !== "string" || basename(path) !== "manifest.json") {
      return originalOpen(path, flags, mode);
    }
    expect(probes).toStrictEqual([["--version", "--json"]]);
    const entry = await fs.lstat(path);
    expect(entry.isFile()).toBe(true);
    await fs.unlink(path);
    await fifo(path);
    return noWriter(originalOpen(path, flags, mode), path, originalOpen);
  };
}

function unlinkParentOpen(
  parent: string,
  child: string,
  fifo: (path: string) => Promise<void>,
  originalOpen: typeof fs.open,
): typeof fs.open {
  return async (path, flags, mode) => {
    if (path !== parent) {
      return originalOpen(path, flags, mode);
    }
    await expect(fs.lstat(child)).rejects.toMatchObject({ code: "ENOENT" });
    await fs.rmdir(parent);
    await fifo(parent);
    return noWriter(originalOpen(path, flags, mode), parent, originalOpen);
  };
}

function downloadStub(fixture: Awaited<ReturnType<typeof artifact>>): AcquisitionSeams["fetch"] {
  return async (url) =>
    new Response(url.endsWith("manifest.json") ? fixture.manifest : Uint8Array.from(fixture.bytes));
}

describe("Native file replacement", () => {
  test(
    "A staged file or unlink parent replaced with a FIFO is refused without a writer",
    { timeout: 60_000 },
    async () => {
      const box = await sandbox();
      const children = trackChildren(box);
      const fifo = fifoMaker(children);
      const fixture = await artifact(box.root, children);
      const now = 1_800_000_000_000;
      vi.useFakeTimers({ now, toFake: ["Date"] });
      box.cleanup(async () => {
        vi.useRealTimers();
      });
      const plan: AcquisitionPlanNative = {
        approved: true,
        method: "native",
        target: fixture.target,
        installRoot: join(box.root, "install"),
        version: fixture.version,
        sourceRevision: fixture.sourceRevision,
        manifestSha256: digest(fixture.manifest),
        deadlineMs: now + 20_000,
      };
      const probes: Array<ReadonlyArray<string>> = [];
      const originalOpen = fs.open;
      await expect(
        acquireGateway(plan, {
          catalog: { nix: null, native: plan },
          seams: {
            fs: { ...fs, open: stagedManifestOpen(fifo, probes, originalOpen) },
            fetch: downloadStub(fixture),
            exec: async (_file, args) => {
              probes.push(args);
              return JSON.stringify({
                name: "pi-gateway",
                version: plan.version,
                wireVersions: [2],
                capabilities: [GATEWAY_MANAGED_CAPABILITY],
              });
            },
          },
        }),
      ).rejects.toThrow("A staged gateway file has the wrong type or owner");
      await expect(fs.readdir(plan.installRoot)).resolves.toStrictEqual([]);

      const parent = join(box.root, "parent");
      const child = join(parent, "entry");
      await fs.mkdir(parent, { mode: 0o700 });
      await fs.writeFile(child, "old");
      fs.open = unlinkParentOpen(parent, child, fifo, originalOpen);
      syncBuiltinESMExports();
      try {
        await expect(durableUnlink(child)).rejects.toThrow("The folder to sync is not a folder");
        const replacement = await fs.lstat(parent);
        expect(replacement.isFIFO()).toBe(true);
      } finally {
        fs.open = originalOpen;
        syncBuiltinESMExports();
      }
    },
  );
});
