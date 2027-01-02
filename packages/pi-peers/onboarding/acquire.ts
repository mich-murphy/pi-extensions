import { execFile } from "node:child_process";
import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { access, lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { errnoCode } from "../../shared/errno.ts";
import {
  MAX_ARCHIVE,
  gatewayReleaseTag,
  jsonObject,
  verifyArtifact,
  verifyManifest,
} from "./artifact.ts";
import {
  GATEWAY_WIRE_VERSION,
  GATEWAY_MANAGED_CAPABILITY,
  gatewayCatalog,
  gatewayTarget,
  validatePin,
  wireMismatch,
} from "./catalog.ts";
import type { GatewayCatalog, GatewayNixPin, GatewayReleasePin } from "./catalog.ts";
import { foreignFolder, linkedFolder, openFolder, RefusalError, sharedFolder } from "./refusal.ts";
import { parseJson } from "./schema.ts";

export type AcquisitionPlanCommon = Readonly<{
  approved: true;
  target: string;
  installRoot: string;
  deadlineMs: number;
  nixExecutable?: string;
  requiredCapabilities?: ReadonlyArray<string>;
}>;

export type AcquisitionPlanNix = AcquisitionPlanCommon &
  Readonly<GatewayNixPin & { method: "nix" }>;

export type AcquisitionPlanNative = AcquisitionPlanCommon &
  Readonly<GatewayReleasePin & { method: "native" }>;

export type AcquisitionPlan = AcquisitionPlanNix | AcquisitionPlanNative;

export type AcquisitionResult = {
  executable: string;
  ownedPaths: Array<string>;
  recoveryEffects: Array<string>;
  sourceRevision: string;
  version: string;
};

export type AcquisitionSeams = {
  fs: {
    lstat: typeof lstat;
    mkdir: typeof mkdir;
    mkdtemp: typeof mkdtemp;
    open: typeof open;
    realpath: (filename: string) => Promise<string>;
    rm: typeof rm;
    writeFile: typeof writeFile;
  };
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  exec: (file: string, args: Array<string>, signal: AbortSignal) => Promise<string>;
};

const production: AcquisitionSeams = {
  fs: { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile },
  fetch: globalThis.fetch,
  exec: async (file, args, signal) =>
    new Promise((resolve, reject) => {
      execFile(
        file,
        args,
        {
          signal,
          maxBuffer: 65_536,
          timeout: 600_000,
          windowsHide: true,
          env: {
            HOME: os.homedir(),
            PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
            TMPDIR: os.tmpdir(),
            LANG: "C.UTF-8",
          },
        },
        (error, stdout) => {
          if (error) {
            reject(new Error("A command run during gateway setup failed", { cause: error }));
          } else {
            resolve(stdout);
          }
        },
      );
    }),
};

export async function discoverNixExecutable(): Promise<string | undefined> {
  const candidates = [
    "/nix/var/nix/profiles/default/bin/nix",
    "/run/current-system/sw/bin/nix",
    "/usr/bin/nix",
    "/usr/local/bin/nix",
  ];

  const results = await Promise.all(
    candidates.map(async (candidate) => {
      try {
        await access(candidate, 1);
        const absolute = await realpath(candidate);
        const version = await production.exec(absolute, ["--version"], AbortSignal.timeout(3000));

        return /^nix \([^\n)]+\) \d/u.test(version) ? absolute : undefined;
      } catch {
        return undefined;
      }
    }),
  );

  return results.find((result) => result !== undefined);
}

async function download(
  url: string,
  maximum: number,
  signal: AbortSignal,
  fetcher: AcquisitionSeams["fetch"],
): Promise<Buffer> {
  let current = url;

  for (let redirects = 0; redirects <= 3; redirects++) {
    validateDownloadOrigin(current);
    // eslint-disable-next-line no-await-in-loop -- Ordered redirect/stream/ancestor steps cannot run concurrently.
    const response = await fetchOnce(current, signal, fetcher);

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      // eslint-disable-next-line no-await-in-loop -- Ordered redirect/stream/ancestor steps cannot run concurrently.
      await response.body?.cancel();
      const location = response.headers.get("location");

      if (location === null || location.length === 0) {
        throw new Error("The gateway release page did not redirect to a download");
      }

      current = new URL(location, current).href;
      continue;
    }

    return readBoundedResponse(response, maximum, signal);
  }

  throw new Error("The gateway download redirected too many times");
}

async function fetchOnce(
  url: string,
  signal: AbortSignal,
  fetcher: AcquisitionSeams["fetch"],
): Promise<Response> {
  try {
    return await fetcher(url, { signal, redirect: "manual", credentials: "omit" });
  } catch (error) {
    signal.throwIfAborted();
    throw downloadFailed(error);
  }
}

function downloadFailed(cause: unknown): RefusalError {
  const refusal = new RefusalError(
    "the gateway download failed",
    "Check your internet connection, then try again",
  );

  refusal.cause = cause;

  return refusal;
}

function validateDownloadOrigin(url: string): void {
  const parsed = new URL(url);

  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    ![
      "github.com",
      "release-assets.githubusercontent.com",
      "objects.githubusercontent.com",
    ].includes(parsed.hostname) ||
    parsed.port
  ) {
    throw new Error("The gateway download redirected to an untrusted origin");
  }
}

async function readBoundedResponse(
  response: Response,
  maximum: number,
  signal: AbortSignal,
): Promise<Buffer> {
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maximum) {
    await response.body?.cancel();
    throw downloadFailed(undefined);
  }

  const reader = response.body.getReader();
  const parts: Array<Uint8Array> = [];
  let size = 0;

  try {
    for (;;) {
      signal.throwIfAborted();
      // eslint-disable-next-line no-await-in-loop -- Ordered redirect/stream/ancestor steps cannot run concurrently.
      const item = await reader.read();

      if (item.done) {
        break;
      }

      size += item.value.length;

      if (size > maximum) {
        throw new Error("The gateway download is larger than expected");
      }

      parts.push(item.value);
    }
  } finally {
    await reader.cancel();
  }

  return Buffer.concat(parts);
}

async function privateRoot(root: string, io: AcquisitionSeams["fs"]): Promise<void> {
  if (!path.isAbsolute(root) || path.normalize(root) !== root || root === path.parse(root).root) {
    throw new Error("The gateway install folder must be a private absolute path");
  }

  let current = path.parse(root).root;

  for (const component of root.slice(current.length).split(path.sep)) {
    current = path.join(current, component);
    // eslint-disable-next-line no-await-in-loop -- Validate ancestors in path order before descending.
    await ensureSafeAncestor(current, io);
  }

  const stat = await io.lstat(root);

  if (stat.uid !== process.getuid?.()) {
    throw foreignFolder(root);
  }

  if ((stat.mode & 0o077) !== 0) {
    throw openFolder(root);
  }
}

async function ensureSafeAncestor(current: string, io: AcquisitionSeams["fs"]): Promise<void> {
  try {
    const stat = await io.lstat(current);
    validateAncestorStat(current, stat);
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") {
      throw error;
    }

    await io.mkdir(current, { mode: 0o700 });
  }
}

export type AcquisitionOptions = {
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  seams?: Partial<AcquisitionSeams>;
  catalog?: GatewayCatalog;
};

export async function acquireGateway(
  approvedPlan: AcquisitionPlan,
  options: AcquisitionOptions = {},
): Promise<AcquisitionResult> {
  const plan = Object.freeze({
    ...approvedPlan,
    requiredCapabilities: Object.freeze([...(approvedPlan.requiredCapabilities ?? [])]),
  });

  const io = { ...production, ...options.seams };
  const catalog = options.catalog ?? gatewayCatalog;
  validateAcquisitionPlan(plan, catalog);
  const signal = acquisitionSignal(plan, options.signal);
  options.onProgress?.("Preparing private gateway installation");
  await privateRoot(plan.installRoot, io.fs);

  const installDirectory = await prepareAttempt(plan, io.fs);

  try {
    signal.throwIfAborted();

    const executable =
      plan.method === "nix"
        ? await acquireNix(plan, installDirectory, io, signal, options.onProgress)
        : await acquireNative(plan, installDirectory, io, signal, options.onProgress);

    signal.throwIfAborted();
    await probeGateway(executable, plan, io, signal);

    if (plan.method === "nix") {
      await recordNixExecutableForRetention(plan, installDirectory, executable, io.fs);
    } else {
      await flushNative(plan.installRoot, installDirectory, executable, io.fs, signal);
    }

    return completedAcquisition(plan, executable, installDirectory);
  } catch (error) {
    try {
      await io.fs.rm(installDirectory, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "The gateway install and its cleanup failed",
        {
          cause: cleanupError,
        },
      );
    }

    throw error;
  }
}

function validateAcquisitionPlan(plan: AcquisitionPlan, catalog: GatewayCatalog): void {
  validatePin(plan);
  const trusted = plan.method === "nix" ? catalog.nix : catalog.native;

  if (!plan.approved || !trusted || plan.target !== gatewayTarget()) {
    throw new Error(
      "The gateway install plan does not match the trusted release for this computer",
    );
  }

  if (
    trusted.sourceRevision !== plan.sourceRevision ||
    trusted.version !== plan.version ||
    !matchesContentPin(plan, catalog)
  ) {
    throw new Error(
      "The gateway install plan does not match the trusted release for this computer",
    );
  }
}

function matchesContentPin(plan: AcquisitionPlan, catalog: GatewayCatalog): boolean {
  if (plan.method === "native") {
    return catalog.native?.manifestSha256 === plan.manifestSha256;
  }

  return typeof plan.narHash === "string" && catalog.nix?.narHash === plan.narHash;
}

function acquisitionSignal(plan: AcquisitionPlan, externalSignal?: AbortSignal): AbortSignal {
  const remaining = plan.deadlineMs - Date.now();
  if (!Number.isSafeInteger(plan.deadlineMs) || remaining <= 0 || remaining > 3_600_000) {
    throw new Error("The gateway install deadline has passed or is invalid");
  }

  const signal = AbortSignal.any([
    AbortSignal.timeout(remaining),
    ...(externalSignal ? [externalSignal] : []),
  ]);

  signal.throwIfAborted();

  return signal;
}

async function prepareAttempt(plan: AcquisitionPlan, io: AcquisitionSeams["fs"]): Promise<string> {
  const prefix =
    plan.method === "nix"
      ? `${plan.version}-${plan.sourceRevision}-nix-`
      : `.gateway-${plan.version}-${plan.sourceRevision}-native-`;

  return io.mkdtemp(path.join(plan.installRoot, prefix));
}

async function acquireNix(
  plan: AcquisitionPlanNix,
  destination: string,
  io: AcquisitionSeams,
  signal: AbortSignal,
  onProgress?: (message: string) => void,
): Promise<string> {
  const nix = trustedNixExecutable(plan.nixExecutable);
  await io.fs.writeFile(
    path.join(destination, "acquisition-intent.json"),
    JSON.stringify({
      sourceRevision: plan.sourceRevision,
      version: plan.version,
      method: "nix",
      narHash: plan.narHash,
    }),
    { flag: "wx", mode: 0o400 },
  );
  const link = path.join(destination, "result");
  onProgress?.("Building pinned Nix gateway (cache misses may take several minutes)");
  await io.exec(
    nix,
    [
      "build",
      "--extra-experimental-features",
      "nix-command flakes",
      "--no-write-lock-file",
      "--out-link",
      link,
      `github:mich-murphy/pi-extensions/${plan.sourceRevision}?narHash=${encodeURIComponent(plan.narHash)}#pi-gateway`,
    ],
    signal,
  );
  const executable = await io.fs.realpath(path.join(link, "bin/pi-gateway"));

  if (!executable.startsWith("/nix/store/") || !executable.endsWith("/bin/pi-gateway")) {
    throw new Error("Nix built the gateway at an unexpected path");
  }

  return executable;
}

async function acquireNative(
  plan: AcquisitionPlanNative,
  installDirectory: string,
  io: AcquisitionSeams,
  signal: AbortSignal,
  onProgress?: (message: string) => void,
): Promise<string> {
  const origin = `https://github.com/mich-murphy/pi-extensions/releases/download/${gatewayReleaseTag(plan.version)}/`;
  onProgress?.("Downloading and authenticating pinned native gateway");
  const bytes = await download(`${origin}manifest.json`, 65_536, signal, io.fetch);

  const { record } = verifyManifest(
    bytes,
    {
      sourceRevision: plan.sourceRevision,
      version: plan.version,
      manifestSha256: plan.manifestSha256,
    },
    plan.target,
  );

  const executable = path.join(installDirectory, "pi-gateway");
  const archive = await download(`${origin}${record.file}`, MAX_ARCHIVE, signal, io.fetch);
  const binary = verifyArtifact(archive, record);
  await io.fs.writeFile(executable, binary, { flag: "wx", mode: 0o500 });
  await io.fs.writeFile(path.join(installDirectory, "manifest.json"), bytes, {
    flag: "wx",
    mode: 0o400,
  });

  return executable;
}

async function probeGateway(
  executable: string,
  plan: AcquisitionPlan,
  io: AcquisitionSeams,
  signal: AbortSignal,
): Promise<void> {
  const version = jsonObject(parseJson(await io.exec(executable, ["--version", "--json"], signal)));
  const capabilities = version.capabilities;
  const wires = version.wireVersions;

  if (
    version.name === "pi-gateway" &&
    !(Array.isArray(wires) && wires.includes(GATEWAY_WIRE_VERSION))
  ) {
    throw new Error(`The gateway program is too old: ${wireMismatch("The", plan.version, wires)}`);
  }

  if (
    version.name !== "pi-gateway" ||
    version.version !== plan.version ||
    !Array.isArray(capabilities) ||
    ![GATEWAY_MANAGED_CAPABILITY, ...(plan.requiredCapabilities ?? [])].every((capability) =>
      capabilities.includes(capability),
    )
  ) {
    throw new Error("The gateway program is too old or incompatible (capability mismatch)");
  }
}

function validateAncestorStat(folder: string, stat: Stats): void {
  const uid = process.getuid?.();

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw linkedFolder(folder);
  }

  if (stat.uid !== 0 && stat.uid !== uid) {
    throw foreignFolder(folder);
  }

  if ((stat.mode & 0o022) !== 0 && !(stat.uid === 0 && (stat.mode & 0o1000) !== 0)) {
    throw sharedFolder(folder);
  }
}

function trustedNixExecutable(nix: string | undefined): string {
  if (
    nix === undefined ||
    nix.length === 0 ||
    !path.isAbsolute(nix) ||
    path.normalize(nix) !== nix ||
    !(
      nix.startsWith("/nix/store/") ||
      [
        "/usr/bin/nix",
        "/usr/local/bin/nix",
        "/nix/var/nix/profiles/default/bin/nix",
        "/run/current-system/sw/bin/nix",
      ].includes(nix)
    )
  ) {
    throw new Error("Nix is not installed in a trusted location");
  }

  return nix;
}

async function recordNixExecutableForRetention(
  plan: AcquisitionPlanNix,
  installDirectory: string,
  executable: string,
  io: AcquisitionSeams["fs"],
): Promise<void> {
  await io.writeFile(
    path.join(installDirectory, "installed.json"),
    JSON.stringify({ sourceRevision: plan.sourceRevision, version: plan.version, executable }),
    { flag: "wx", mode: 0o400 },
  );
}

async function flushNative(
  installRoot: string,
  installDirectory: string,
  executable: string,
  io: AcquisitionSeams["fs"],
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  await syncPath(executable, "file", io);
  await syncPath(path.join(installDirectory, "manifest.json"), "file", io);
  signal.throwIfAborted();
  await syncPath(installDirectory, "directory", io);
  signal.throwIfAborted();
  await syncPath(installRoot, "directory", io);
  signal.throwIfAborted();
}

async function syncPath(
  filename: string,
  kind: "file" | "directory",
  io: AcquisitionSeams["fs"],
): Promise<void> {
  const handle = await io.open(
    filename,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );

  try {
    const stat = await handle.stat();

    const expected =
      kind === "file" ? stat.isFile() : stat.isDirectory() && (stat.mode & 0o077) === 0;

    if (!expected || stat.uid !== process.getuid?.()) {
      throw new Error(`A staged gateway ${kind} has the wrong type or owner`);
    }

    await handle.sync();
  } finally {
    await handle.close();
  }
}

function completedAcquisition(
  plan: AcquisitionPlan,
  executable: string,
  installDirectory: string,
): AcquisitionResult {
  return {
    executable,
    ownedPaths: [installDirectory],
    recoveryEffects:
      plan.method === "nix"
        ? [
            "Dedicated per-attempt Nix result GC root retained; no default profile changed. Interrupted older attempts are not adopted and do not block retry; the managed launcher removes install folders that setup no longer names.",
          ]
        : [],
    sourceRevision: plan.sourceRevision,
    version: plan.version,
  };
}
