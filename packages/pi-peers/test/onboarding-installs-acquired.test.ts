import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { acquireGateway } from "../onboarding/acquire.js";
import type { AcquisitionPlan, AcquisitionSeams } from "../onboarding/acquire.js";
import { gatewayTarget } from "../onboarding/catalog.js";
import { pruneSupersededInstalls } from "../onboarding/installs.js";
import { fixture } from "./onboarding-artifact-fixture.js";

const fs = {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} satisfies AcquisitionSeams["fs"];

const narHash = `sha256-${Buffer.alloc(32, 251).toString("base64")}`;

const VERSION = JSON.stringify({
  name: "pi-gateway",
  version: "0.1.0",
  wireVersions: [2],
  capabilities: ["managed-on-demand-v1"],
});

function installName(kind: "install" | "repair-install", index: number): string {
  return `${kind}-${index.toString(16).padStart(24, "0")}`;
}

const INSTALL_GRACE_MS = 60 * 60 * 1000;

function afterGrace(): number {
  return Date.now() + 2 * INSTALL_GRACE_MS;
}

function nativePlan(f: ReturnType<typeof fixture>, installRoot: string): AcquisitionPlan {
  return {
    approved: true,
    method: "native",
    ...f.pin,
    target: gatewayTarget() ?? "unsupported",
    installRoot,
    deadlineMs: Date.now() + 30_000,
  };
}

async function nativeAcquire(directory: string, name: string) {
  const f = fixture(gatewayTarget());

  const fetch = vi.fn<AcquisitionSeams["fetch"]>(
    async (url) =>
      new Response(new Uint8Array(url.endsWith("manifest.json") ? f.manifest : f.archive)),
  );

  return acquireGateway(nativePlan(f, join(directory, name)), {
    catalog: { nix: null, native: f.pin },
    seams: { fetch, exec: async () => VERSION },
  });
}

async function nixAcquire(directory: string, name: string, store: string) {
  const f = fixture(gatewayTarget());
  const exec = vi.fn<AcquisitionSeams["exec"]>(async () => VERSION);
  exec.mockImplementationOnce(async (_file, args) => {
    await symlink(store, String(args.at(args.indexOf("--out-link") + 1)));

    return "";
  });

  return acquireGateway(
    {
      ...nativePlan(f, join(directory, name)),
      method: "nix",
      narHash,
      nixExecutable: "/nix/store/test-nix/bin/nix",
    },
    {
      catalog: { nix: { ...f.pin, narHash }, native: null },
      seams: { exec, fs: { ...fs, realpath: async () => `${store}/bin/pi-gateway` } },
    },
  );
}

describe("cleanup of install folders that real acquisition created", () => {
  let directory: string;
  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), "pi-acq-installs-")));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  test("native: the superseded install goes, the recorded one and its program stay", async () => {
    await nativeAcquire(directory, installName("install", 1));
    const current = await nativeAcquire(directory, installName("repair-install", 2));
    await expect(
      pruneSupersededInstalls(directory, [current.executable], afterGrace()),
    ).resolves.toBe(1);
    await expect(readdir(directory)).resolves.toStrictEqual([installName("repair-install", 2)]);
    const program = await lstat(current.executable);
    expect(program.isFile()).toBe(true);
  });
  test("native: installed.json alone keeps the install it names", async () => {
    const cached = await nativeAcquire(directory, installName("install", 3));
    await nativeAcquire(directory, installName("repair-install", 4));
    await writeFile(
      join(directory, "installed.json"),
      JSON.stringify({ executable: cached.executable, sha256: "a".repeat(64) }),
    );
    await expect(pruneSupersededInstalls(directory, [], afterGrace())).resolves.toBe(1);
    await expect(readdir(directory)).resolves.toStrictEqual([
      installName("install", 3),
      "installed.json",
    ]);
  });
  test("nix: the old out-link folder goes, the current GC root stays", async () => {
    await nixAcquire(directory, installName("install", 5), "/nix/store/old-pi-gateway-0.4.1");
    const current = await nixAcquire(
      directory,
      installName("repair-install", 6),
      "/nix/store/new-pi-gateway-0.4.2",
    );
    expect(current.executable).toBe("/nix/store/new-pi-gateway-0.4.2/bin/pi-gateway");
    await expect(
      pruneSupersededInstalls(directory, [current.executable], afterGrace()),
    ).resolves.toBe(1);
    await expect(readdir(directory)).resolves.toStrictEqual([installName("repair-install", 6)]);
    const [attempt] = await readdir(join(directory, installName("repair-install", 6)));
    await expect(
      readlink(join(directory, installName("repair-install", 6), String(attempt), "result")),
    ).resolves.toBe("/nix/store/new-pi-gateway-0.4.2");
  });
  test("folders acquisition has just created are kept until the grace period ends", async () => {
    await nativeAcquire(directory, installName("install", 7));
    await nixAcquire(directory, installName("install", 8), "/nix/store/old-pi-gateway-0.4.1");
    await expect(pruneSupersededInstalls(directory, [])).resolves.toBe(0);
    await expect(readdir(directory)).resolves.toHaveLength(2);
  });
});
