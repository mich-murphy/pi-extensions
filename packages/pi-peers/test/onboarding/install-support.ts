import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { expect, onTestFinished, vi } from "vitest";
import { acquireGateway } from "../../onboarding/acquire.js";
import type {
  AcquisitionPlanNative,
  AcquisitionPlanNix,
  AcquisitionSeams,
} from "../../onboarding/acquire.js";
import { gatewayTarget } from "../../onboarding/catalog.js";
import type { GatewayCatalog } from "../../onboarding/catalog.js";
import { sandbox } from "./support.js";

export const clock = 1_740_000_000_000;
export const version = "0.1.0";
export const revision = "a".repeat(40);
export const alternateRevision = "b".repeat(40);
export const maximumArchive = 67_108_864;
export const maximumProgram = 134_217_728;
const base = "https://github.com/mich-murphy/pi-extensions/releases/download/pi-gateway-v0.1.0/";
export const manifestUrl = `${base}manifest.json`;
export const targets = [
  "aarch64-apple-darwin",
  "aarch64-unknown-linux-gnu",
  "x86_64-unknown-linux-gnu",
] as const;
export const host = gatewayTarget();
export const caps = ["managed-on-demand-v1", "setup-lock-v1", "tailscale-identity-helper-v1"];
export const probe = { name: "pi-gateway", version, wireVersions: [1, 2], capabilities: caps };
export const nix = {
  version: "0.2.0",
  sourceRevision: alternateRevision,
  narHash: `sha256-${Buffer.alloc(32, 251).toString("base64")}`,
};
export const checksum = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
export const json = (value: unknown) => Buffer.from(JSON.stringify(value));

export function program(target: string, size = 104, serial = 0): Buffer {
  const binary = Buffer.alloc(size);
  if (target === "aarch64-apple-darwin") {
    binary.writeUInt32LE(0xfe_ed_fa_cf, 0);
    binary.writeUInt32LE(0x01_00_00_0c, 4);
    binary.writeUInt32LE(2, 12);
  } else {
    binary.set([127, 69, 76, 70, 2, 1]);
    binary.writeUInt16LE(2, 16);
    binary.writeUInt16LE(target.startsWith("aarch64") ? 183 : 62, 18);
  }
  if (size >= 102) {
    binary.writeUInt16LE(serial, 100);
  }
  return binary;
}

export function sealHeader(header: Buffer): void {
  header.fill(32, 148, 156);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
}

export function member(name: string, mode: number, bytes: Buffer, type = 48): Buffer {
  const result = Buffer.alloc(512 + Math.ceil(bytes.length / 512) * 512);
  const header = result.subarray(0, 512);
  header.write(name);
  header.write(mode.toString(8).padStart(7, "0"), 100);
  header.write(bytes.length.toString(8).padStart(11, "0"), 124);
  header[156] = type;
  header.write("ustar\u000000", 257);
  sealHeader(header);
  bytes.copy(result, 512);
  return result;
}

export const armLinuxRequirements = {
  requiredGlibc: "2.34",
  requiredLibgcc: "3.0",
  loader: "/lib/ld-linux-aarch64.so.1",
  neededLibraries: ["libc.so.6", "libgcc_s.so.1"],
};

export function metadata(target: string) {
  return {
    schema: 2,
    version,
    sourceRevision: revision,
    target,
    ...(target === "aarch64-unknown-linux-gnu" ? { requirements: armLinuxRequirements } : null),
  };
}

export type NativeOverrides = Partial<Omit<AcquisitionPlanNative, "approved">> & {
  approved?: boolean;
};

export type ReleaseOptions = {
  binary?: Buffer;
  embedded?: {
    sourceRevision?: string;
    requirements?: Omit<typeof armLinuxRequirements, "requiredLibgcc"> & { requiredLibgcc: null };
  };
  record?: Partial<ReturnType<typeof record>>;
  tar?: (binaryMember: Buffer, releaseMember: Buffer, trailer: Buffer) => Buffer;
  manifest?: (manifest: ReleaseManifest) => Buffer;
};

export function record(target: string, archive: Buffer, binary: Buffer) {
  return {
    ...metadata(target),
    file: `pi-gateway-${version}-${target}.tar.gz`,
    size: archive.length,
    sha256: checksum(archive),
    binarySize: binary.length,
    binarySha256: checksum(binary),
  };
}

function manifestFor(artifacts: Array<ReturnType<typeof record>>) {
  return {
    schema: 2,
    version,
    sourceRevision: revision,
    releaseTag: "pi-gateway-v0.1.0",
    artifacts,
  };
}

export type ReleaseManifest = ReturnType<typeof manifestFor>;

export function release(target: string, options: ReleaseOptions = {}) {
  const binary = options.binary ?? program(target);
  const binaryMember = member("pi-gateway", 0o755, binary);
  const releaseMember = member(
    "release.json",
    0o644,
    json({ ...metadata(target), ...options.embedded }),
  );
  const trailer = Buffer.alloc(1024);
  const archive = gzipSync(
    options.tar?.(binaryMember, releaseMember, trailer) ??
      Buffer.concat([binaryMember, releaseMember, trailer]),
  );
  const selected = { ...record(target, archive, binary), ...options.record };
  const manifest = manifestFor(
    targets.map((item) => (item === target ? selected : record(item, archive, binary))),
  );
  const bytes = options.manifest?.(manifest) ?? json(manifest);
  const pin = { version, sourceRevision: revision, manifestSha256: checksum(bytes) };
  return { binary, archive, manifest, bytes, pin, selected, archiveUrl: `${base}${selected.file}` };
}

export async function fixture(options: ReleaseOptions = {}) {
  assert(host !== undefined);
  const box = await sandbox();
  const installRoot = join(box.home, "private", "install");
  vi.useFakeTimers({ toFake: ["Date"], now: clock });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const data = release(host, options);
  const catalog = { native: data.pin, nix };
  const plan: AcquisitionPlanNative = {
    ...data.pin,
    approved: true,
    method: "native",
    target: host,
    installRoot,
    deadlineMs: clock + 120_000,
    requiredCapabilities: caps.slice(1),
  };
  const nixPlan: AcquisitionPlanNix = { ...plan, ...nix, method: "nix" };
  const destination = join(installRoot, `${version}-${revision}-native`);
  const payloadPrefix = `.gateway-${version}-${revision}-native-`;
  const fetcher = vi.fn<AcquisitionSeams["fetch"]>(async (url) => {
    assert([manifestUrl, data.archiveUrl].includes(url), `unexpected fetch ${url}`);
    return new Response(Uint8Array.from(url === manifestUrl ? data.bytes : data.archive));
  });
  const exec = vi.fn<AcquisitionSeams["exec"]>(async (file, args, signal) => {
    expect(signal.aborted).toBe(false);
    expect(args).toStrictEqual(["--version", "--json"]);
    await expect(readFile(file)).resolves.toStrictEqual(data.binary);
    return JSON.stringify(probe);
  });
  const progress = vi.fn<(message: string) => void>();
  const seams = {
    fs: {
      lstat,
      mkdir,
      mkdtemp,
      open,
      readlink,
      realpath: async (path: string) => realpath(path),
      rename: vi.fn<typeof rename>(rename),
      rm,
      symlink,
      writeFile,
    },
    fetch: fetcher,
    exec,
  };
  const run = async (
    overrides: NativeOverrides = {},
    signal?: AbortSignal,
    trusted: GatewayCatalog = catalog,
  ) =>
    acquireGateway(suppliedPlan(plan, overrides), {
      seams,
      catalog: trusted,
      ...(signal === undefined ? null : { signal }),
      onProgress: progress,
    });
  const build = async (
    overrides: Partial<AcquisitionPlanNix> = {},
    trusted: GatewayCatalog = catalog,
  ) =>
    acquireGateway({ ...nixPlan, ...overrides }, { seams, catalog: trusted, onProgress: progress });
  const unchanged = async () => {
    expect(fetcher).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalled();
    await expect(readdir(box.home)).resolves.toStrictEqual([]);
  };
  const rejectedAttempt = async (fetches: number, probes: number) => {
    expect(fetcher).toHaveBeenCalledTimes(fetches);
    expect(exec).toHaveBeenCalledTimes(probes);
    await expect(readdir(installRoot)).resolves.toStrictEqual([]);
  };
  return {
    box,
    data,
    plan,
    catalog,
    installRoot,
    destination,
    payloadPrefix,
    fetcher,
    exec,
    progress,
    seams,
    run,
    build,
    unchanged,
    rejectedAttempt,
  };
}

function suppliedPlan(
  plan: AcquisitionPlanNative,
  overrides: NativeOverrides,
): AcquisitionPlanNative {
  const { approved, ...fields } = overrides;
  const candidate = { ...plan, ...fields };
  if (approved !== undefined) {
    Reflect.set(candidate, "approved", approved);
  }
  return candidate;
}

export type Fixture = Awaited<ReturnType<typeof fixture>>;
