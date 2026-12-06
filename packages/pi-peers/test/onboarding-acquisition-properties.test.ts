import type { BigIntStats, PathLike, StatOptions, Stats } from "node:fs";
import {
  chmod,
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
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { acquireGateway } from "../onboarding/acquire.js";
import type {
  AcquisitionOptions,
  AcquisitionPlanNative,
  AcquisitionResult,
  AcquisitionSeams,
} from "../onboarding/acquire.js";
import { sha256 } from "../onboarding/artifact.js";
import { gatewayTarget } from "../onboarding/catalog.js";
import { fixture, tar } from "./onboarding-artifact-fixture.js";

const target = gatewayTarget();
const targets = ["aarch64-apple-darwin", "aarch64-unknown-linux-gnu", "x86_64-unknown-linux-gnu"];
const modes = [
  "valid",
  "unreviewed pin",
  "manifest bytes",
  "duplicate target",
  "archive bytes",
  "embedded revision",
  "binary checksum",
  "capability",
  "wire version",
] as const;
type Mode = (typeof modes)[number];
const json = (value: unknown) => Buffer.from(JSON.stringify(value));

function archiveWithRevision(data: ReturnType<typeof fixture>) {
  const {
    file: _file,
    size: _size,
    sha256: _sha256,
    binarySize: _binarySize,
    binarySha256: _binarySha256,
    ...metadata
  } = data.record;
  return tar([
    ["pi-gateway", data.binary, 0o755],
    ["release.json", json({ ...metadata, sourceRevision: "b".repeat(40) }), 0o644],
  ]);
}

function downloads(mode: Mode, serial: number) {
  const data = fixture(target, (binary) => {
    binary.writeUInt32LE(serial, 100);
    return binary;
  });
  const archive = mode === "embedded revision" ? archiveWithRevision(data) : data.archive;
  const record = {
    ...data.record,
    size: archive.length,
    sha256: sha256(archive),
    binarySha256: mode === "binary checksum" ? "b".repeat(64) : data.record.binarySha256,
  };
  const peers = targets.flatMap((item) => (item === target ? [] : [fixture(item).record]));
  const { sourceRevision, version } = data.pin;
  const manifest = json({
    schema: 2,
    sourceRevision,
    version,
    releaseTag: `pi-gateway-v${version}`,
    artifacts:
      mode === "duplicate target" ? [record, record, ...peers.slice(0, 1)] : [record, ...peers],
  });
  return {
    binary: data.binary,
    pin: { sourceRevision, version, manifestSha256: sha256(manifest) },
    manifest: mode === "manifest bytes" ? Buffer.concat([manifest, Buffer.from(" ")]) : manifest,
    archive: mode === "archive bytes" ? Buffer.concat([archive, Buffer.from(" ")]) : archive,
  };
}

const openFast: AcquisitionSeams["fs"]["open"] = async (...args) => {
  const handle = await open(...args);
  handle.sync = async () => undefined;
  return handle;
};

function acquisition(installRoot: string, mode: Mode, serial: number) {
  const data = downloads(mode, serial);
  const reviewed = "setup-lock-v1";
  const plan: AcquisitionPlanNative = {
    method: "native",
    approved: true,
    target: target ?? "unsupported",
    installRoot,
    deadlineMs: 30_000,
    requiredCapabilities: [reviewed],
    ...data.pin,
    manifestSha256: mode === "unreviewed pin" ? "b".repeat(64) : data.pin.manifestSha256,
  };
  const fetcher = vi.fn<AcquisitionSeams["fetch"]>(
    async (url) =>
      new Response(new Uint8Array(url.endsWith("manifest.json") ? data.manifest : data.archive)),
  );
  const program = {
    name: "pi-gateway",
    version: plan.version,
    wireVersions: mode === "wire version" ? [1] : [2],
    capabilities:
      mode === "capability" ? ["managed-on-demand-v1"] : ["managed-on-demand-v1", reviewed],
  };
  const exec = vi.fn<AcquisitionSeams["exec"]>(async (file, args) => {
    expect(args).toStrictEqual(["--version", "--json"]);
    await expect(readFile(file)).resolves.toStrictEqual(data.binary);
    return JSON.stringify(program);
  });
  const options = {
    catalog: { nix: null, native: data.pin },
    seams: {
      fs: {
        lstat,
        mkdir,
        mkdtemp,
        open: openFast,
        readlink,
        realpath,
        rename,
        rm,
        symlink,
        writeFile,
      },
      fetch: fetcher,
      exec,
    },
  } satisfies AcquisitionOptions;
  return {
    data,
    plan,
    options,
    fetcher,
    exec,
    destination: join(installRoot, `${plan.version}-${plan.sourceRevision}-native`),
  };
}

type Acquisition = ReturnType<typeof acquisition>;
const refusal = {
  "unreviewed pin": [0, 0, "does not match the trusted release"],
  "manifest bytes": [1, 0, "manifest does not match the trusted checksum"],
  "duplicate target": [1, 0, "lists an unexpected file"],
  "archive bytes": [2, 0, "archive does not match the release checksum"],
  "embedded revision": [2, 0, "release details do not match the manifest"],
  "binary checksum": [2, 0, "program does not match the release checksum"],
  capability: [2, 1, "capability mismatch"],
  "wire version": [2, 1, "needs wire 2"],
} as const;

async function assertPublishedPath(a: Acquisition, executable: string) {
  await expect(readlink(a.destination)).resolves.toBe(basename(dirname(executable)));
}

async function assertPublished(a: Acquisition, result: Promise<AcquisitionResult>) {
  const installed = await result;
  expect(a.fetcher).toHaveBeenCalledTimes(2);
  expect(a.exec.mock.calls.map(([file]) => file)).toStrictEqual([installed.executable]);
  await assertPublishedPath(a, installed.executable);
  await expect(readFile(installed.executable)).resolves.toStrictEqual(a.data.binary);
}

async function assertRefused(
  a: Acquisition,
  result: Promise<AcquisitionResult>,
  mode: Exclude<Mode, "valid">,
) {
  const [fetches, probes, reason] = refusal[mode];
  await expect(result).rejects.toThrow(reason);
  expect(a.fetcher).toHaveBeenCalledTimes(fetches);
  expect(a.exec).toHaveBeenCalledTimes(probes);
  const root = a.plan.installRoot;
  await expect(readdir(mode === "unreviewed pin" ? dirname(root) : root)).resolves.toStrictEqual(
    [],
  );
}

async function assertDownload(installRoot: string, tc: TestCase, hit: (label: Mode) => void) {
  const mode = tc.draw(sampledFrom(modes));
  const serial = tc.draw(integers({ minValue: 0, maxValue: 0xff_ff }));
  tc.note(`${mode}; download ${String(serial)}`);
  const a = acquisition(installRoot, mode, serial);
  const result = acquireGateway(a.plan, a.options);
  if (mode === "valid") {
    await assertPublished(a, result);
  } else {
    await assertRefused(a, result, mode);
  }
  hit(mode);
}

const publications = ["none", "own link", "other file", "other install"] as const;
type Publication = (typeof publications)[number];
const phases = [
  "before publication",
  "reported error",
  "after publication",
  "root sync failed",
] as const;
type Phase = (typeof phases)[number];

function publicationError(code: string) {
  return Object.assign(new Error(`Simulated ${code}`), { code });
}

function publicationIo(
  a: Acquisition,
  publication: Publication,
  phase: Phase,
  inspect: boolean,
  abort: AbortController,
) {
  let atPublication = false;
  const publish: AcquisitionSeams["fs"]["symlink"] = async (name, destination) => {
    atPublication = true;
    const effects = {
      none: async () => undefined,
      "own link": async () => symlink(name, destination),
      "other file": async () => writeFile(destination, "Other saved bytes", { flag: "wx" }),
      "other install": async () => acquireGateway(a.plan, a.options),
    };
    await effects[publication]();
    if (phase === "after publication") {
      abort.abort();
      return;
    }
    if (phase === "root sync failed") {
      return;
    }
    throw publicationError(publication.startsWith("other") ? "EEXIST" : "EIO");
  };
  function inspectPath(
    path: PathLike,
    options?: StatOptions & { bigint?: false | undefined },
  ): Promise<Stats>;
  function inspectPath(
    path: PathLike,
    options: StatOptions & { bigint: true },
  ): Promise<BigIntStats>;
  function inspectPath(path: PathLike, options?: StatOptions): Promise<Stats | BigIntStats>;
  async function inspectPath(path: PathLike, options?: StatOptions) {
    if (atPublication && !inspect && path === a.destination) {
      throw publicationError("EIO");
    }
    return lstat(path, options);
  }
  const openPath: AcquisitionSeams["fs"]["open"] = async (filename, ...args) => {
    if (phase === "root sync failed" && filename === a.plan.installRoot) {
      throw publicationError("EIO");
    }
    if (phase === "before publication" && basename(String(filename)) === "installed.json") {
      abort.abort();
    }
    return openFast(filename, ...args);
  };
  return { ...a.options.seams.fs, symlink: publish, lstat: inspectPath, open: openPath };
}

const retries = ["unchanged retry", "changed checksum", "changed capability"] as const;
type Retry = (typeof retries)[number];

async function assertRetained(a: Acquisition, inspect: boolean, publication: Publication) {
  a.fetcher.mockClear();
  a.exec.mockClear();
  const found = await readdir(a.plan.installRoot);
  const payloads = found.filter((file) => file !== basename(a.destination));
  const expectedCount =
    Number(!inspect || publication === "other install" || publication === "own link") +
    Number(!inspect && publication === "other install");
  expect(payloads).toHaveLength(expectedCount);
  for (const name of payloads) {
    await expect(readFile(join(a.plan.installRoot, name, "pi-gateway"))).resolves.toStrictEqual(
      a.data.binary,
    );
  }
  if (publication === "other file") {
    await expect(readFile(a.destination, "utf8")).resolves.toBe("Other saved bytes");
    return;
  }
  expect(found.includes(basename(a.destination))).toBe(publication !== "none");
}

async function assertReused(a: Acquisition, retry: Retry) {
  const payload = await readlink(a.destination);
  const path = join(a.plan.installRoot, payload, "pi-gateway");
  const changed = Buffer.from("Changed program bytes");
  if (retry === "changed checksum") {
    await chmod(path, 0o700);
    await writeFile(path, changed);
  }
  if (retry === "changed capability") {
    a.exec.mockResolvedValueOnce(
      JSON.stringify({
        name: "pi-gateway",
        version: a.plan.version,
        wireVersions: [2],
        capabilities: ["managed-on-demand-v1"],
      }),
    );
  }
  const result = acquireGateway(a.plan, a.options);
  await assertRetryResult(result, path, retry);
  const probes = retry === "changed checksum" ? [] : [path];
  expect(a.exec.mock.calls.map(([file]) => file)).toStrictEqual(probes);
  expect(a.fetcher).not.toHaveBeenCalled();
  await assertPublishedPath(a, path);
  await expect(readFile(path)).resolves.toStrictEqual(
    retry === "changed checksum" ? changed : a.data.binary,
  );
}

async function assertRetryResult(result: Promise<AcquisitionResult>, path: string, retry: Retry) {
  if (retry === "unchanged retry") {
    await expect(result).resolves.toMatchObject({ executable: path });
  } else {
    await expect(result).rejects.toThrow(
      retry === "changed checksum" ? "does not match the release checksum" : "capability mismatch",
    );
  }
}

type PublicationReach = Phase | Publication | Retry | "unknown inspection" | "adopted install";

function drawPublication(tc: TestCase) {
  const phase = tc.draw(sampledFrom(phases));
  const publication = phase === "reported error" ? tc.draw(sampledFrom(publications)) : "own link";
  const inspect = tc.draw(booleans());
  const retry = tc.draw(sampledFrom(retries));
  tc.note(`${phase}; ${publication}; inspect ${String(inspect)}; ${retry}`);
  return { phase, publication, inspect, retry };
}

async function assertPublication(
  installRoot: string,
  tc: TestCase,
  hit: (label: PublicationReach) => void,
) {
  const { phase, publication, inspect, retry } = drawPublication(tc);
  const a = acquisition(installRoot, "valid", 0);
  const abort = new AbortController();
  const io = publicationIo(a, publication, phase, inspect, abort);
  const result = acquireGateway(a.plan, {
    ...a.options,
    signal: abort.signal,
    seams: { ...a.options.seams, fs: io },
  });
  const verified = phase !== "reported error" || inspect;
  const saved = phase === "before publication" ? "none" : publication;
  const adopted = verified && publication === "other install";
  const reason =
    phase === "before publication"
      ? /abort/iu
      : /Simulated EIO|could not be confirmed|nothing was replaced|not confirmed on disk/u;
  await assertPublicationResult(a, result, phase === "after publication" || adopted, reason);
  await assertRetained(a, verified, saved);
  await assertRetry(a, saved, retry, hit);
  markPublication(hit, phase, saved, verified, adopted);
}

async function assertRetry(
  a: Acquisition,
  saved: Publication,
  retry: Retry,
  hit: (label: PublicationReach) => void,
) {
  if (saved === "own link" || saved === "other install") {
    await assertReused(a, retry);
    hit(retry);
  }
}

function markPublication(
  hit: (label: PublicationReach) => void,
  phase: Phase,
  saved: Publication,
  verified: boolean,
  adopted: boolean,
) {
  if (!verified) {
    hit("unknown inspection");
  }
  if (adopted) {
    hit("adopted install");
  }
  if (phase !== "before publication") {
    hit(saved);
  }
  hit(phase);
}

async function assertPublicationResult(
  a: Acquisition,
  result: Promise<AcquisitionResult>,
  approved: boolean,
  reason: RegExp,
) {
  if (approved) {
    const installed = await result;
    expect(installed.ownedPaths[0]).toBe(a.destination);
    await assertPublishedPath(a, installed.executable);
  } else {
    await expect(result).rejects.toThrow(reason);
  }
}

async function withInstall(run: (installRoot: string) => Promise<void>) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "peers-download-"));
  const installRoot = join(root, "install");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(0);
  try {
    await run(installRoot);
  } finally {
    vi.useRealTimers();
    await rm(root, { recursive: true, force: true });
  }
}

async function cleanInstall(installRoot: string, run: () => Promise<void>) {
  try {
    await run();
  } finally {
    await rm(installRoot, { recursive: true, force: true });
  }
}

describe("native gateway downloads", () => {
  test.skipIf(target === undefined)(
    "only the reviewed download and executable capabilities are published",
    async () => {
      await withInstall(async (installRoot) => {
        await reachRun(propertySettings(100), modes, async (tc, hit) =>
          cleanInstall(installRoot, async () => assertDownload(installRoot, tc, hit)),
        );
      });
    },
    propertyTimeout(5000, 100),
  );

  test.skipIf(target === undefined)(
    "publication preserves other files and keeps payloads when the result is uncertain",
    async () => {
      await withInstall(async (installRoot) => {
        await reachRun(
          propertySettings(100),
          [...phases, ...publications, ...retries, "unknown inspection", "adopted install"],
          async (tc, hit) =>
            cleanInstall(installRoot, async () => assertPublication(installRoot, tc, hit)),
        );
      });
    },
    propertyTimeout(5000, 100),
  );
});
