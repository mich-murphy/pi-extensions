import assert from "node:assert/strict";
import { readFile, readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";
import { Hegel } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { propertySettings } from "../../../../test-support/hegel-settings.js";
import { verifyArtifact, verifyManifest } from "../../onboarding/artifact.js";
import {
  alternateRevision,
  armLinuxRequirements,
  caps,
  checksum,
  fixture,
  host,
  json,
  manifestUrl,
  maximumArchive,
  maximumProgram,
  member,
  metadata,
  nix,
  probe,
  program,
  record,
  release,
  sealHeader,
  targets,
  version,
} from "./install-support.js";
import type { Fixture, ReleaseManifest, ReleaseOptions } from "./install-support.js";
import { sandbox } from "./support.js";

describe("artifact verification", () => {
  test.each(targets)(
    "authenticates the minimum executable header and preserves metadata for %s",
    async (target) => {
      await sandbox();
      const binary = minimumProgram(target);
      const data = release(target, { binary });
      const { record: matched } = verifyManifest(data.bytes, data.pin, target);
      expect(matched).toStrictEqual(data.selected);
      expect(verifyArtifact(data.archive, matched)).toStrictEqual(binary);
      expect(() => verifyManifest(data.bytes, data.pin, "not-a-target")).toThrow(
        "no build for this platform",
      );
    },
  );

  test("refuses an archive over 64 MiB even with agreeing size and digest claims", async () => {
    await sandbox();
    const data = release(targets[0]);
    const claimed = Buffer.from(data.archive);
    Object.defineProperty(claimed, "length", { value: maximumArchive + 1 });
    const matchingClaim = { ...data.selected, size: claimed.length, sha256: checksum(claimed) };
    expect(() => verifyArtifact(claimed, matchingClaim)).toThrow(
      /^The gateway archive does not match the release checksum$/u,
    );
  });

  test.each([
    ["at", 0, "The gateway archive has a malformed header"],
    ["one byte above", 1, expect.objectContaining({ code: "ERR_BUFFER_TOO_LARGE" })],
  ] as const)(
    "bounds decompression %s the 128 MiB plus 32 KiB ceiling",
    async (_side, extra, refusal) => {
      await sandbox();
      const block = Buffer.alloc(1_048_576);
      const compressed = gzipSync(block);
      block[124] = 120;
      const archive = Buffer.concat([
        gzipSync(block),
        ...Array.from({ length: 127 }, () => compressed),
        gzipSync(Buffer.alloc(32_768 + extra)),
      ]);
      const claim = record(targets[0], archive, program(targets[0]));
      expect(() => verifyArtifact(archive, claim)).toThrow(refusal);
    },
  );

  test("requires integral manifest sizes within the inclusive archive and program limits", async () => {
    await sandbox();
    for (const [field, limit] of [
      ["size", maximumArchive],
      ["binarySize", maximumProgram],
    ] as const) {
      for (const value of [1, limit]) {
        const data = release(targets[0], { record: { [field]: value } });
        expect(verifyManifest(data.bytes, data.pin, targets[0]).record[field]).toBe(value);
      }
      for (const value of [0, 1.5, limit + 1, Number.MAX_SAFE_INTEGER + 1]) {
        const data = release(targets[0], { record: { [field]: value } });
        expect(() => verifyManifest(data.bytes, data.pin, targets[0])).toThrow(
          "lists an invalid file size",
        );
      }
    }
    for (const field of ["sha256", "binarySha256"] as const) {
      for (const value of ["a".repeat(63), "a".repeat(65), "A".repeat(64), `${"a".repeat(63)}é`]) {
        const data = release(targets[0], { record: { [field]: value } });
        expect(() => verifyManifest(data.bytes, data.pin, targets[0])).toThrow(
          "lists an invalid checksum",
        );
      }
    }
  });
});

describe.runIf(host !== undefined)("pinned acquisition", () => {
  test.each([
    ["malicious bytes", () => Buffer.from("malicious")],
    ["one extra ASCII space", (bytes: Buffer) => Buffer.concat([bytes, Buffer.from(" ")])],
  ] as const)(
    "authenticates manifest bytes before parsing or fetching an archive: %s",
    async (_kind, change) => {
      const f = await fixture();
      f.fetcher.mockResolvedValueOnce(new Response(Uint8Array.from(change(f.data.bytes))));
      await expect(f.run()).rejects.toThrow(
        "The gateway release manifest does not match the trusted checksum",
      );
      await f.rejectedAttempt(1, 0);
    },
  );

  test.each([
    ["wrong tag", (m) => ({ ...m, releaseTag: "v0.1.0" }), "wrong name or version"],
    ["wrong version", (m) => ({ ...m, version: "0.1.1" }), "wrong name or version"],
    ["wrong schema", (m) => ({ ...m, schema: 1 }), "wrong name or version"],
    [
      "too few targets",
      (m) => ({ ...m, artifacts: m.artifacts.slice(1) }),
      "wrong name or version",
    ],
    [
      "duplicate target",
      (m) => ({
        ...m,
        artifacts: [
          ...m.artifacts.slice(0, 1),
          ...m.artifacts.slice(0, 1),
          ...m.artifacts.slice(2),
        ],
      }),
      "lists an unexpected file",
    ],
    [
      "wrong artifact name",
      (m) => ({ ...m, artifacts: m.artifacts.map((r) => ({ ...r, file: "another.tar.gz" })) }),
      "lists an unexpected file",
    ],
    [
      "wrong artifact revision",
      (m) => ({
        ...m,
        artifacts: m.artifacts.map((r) => ({ ...r, sourceRevision: alternateRevision })),
      }),
      "lists an unexpected file",
    ],
    [
      "wrong artifact schema",
      (m) => ({ ...m, artifacts: m.artifacts.map((r) => ({ ...r, schema: 1 })) }),
      "lists an unexpected file",
    ],
    [
      "wrong artifact version",
      (m) => ({ ...m, artifacts: m.artifacts.map((r) => ({ ...r, version: "0.1.1" })) }),
      "lists an unexpected file",
    ],
  ] satisfies Array<[string, (m: ReleaseManifest) => ReleaseManifest, string]>)(
    "rejects a digest-pinned manifest with %s",
    async (_name, change, message) => {
      const f = await fixture({ manifest: (m) => json(change(m)) });
      await expect(f.run()).rejects.toThrow(message);
      await f.rejectedAttempt(1, 0);
    },
  );

  test("checks manifest revision against the plan even when its bytes match the digest", async () => {
    const f = await fixture();
    const native = { ...f.data.pin, sourceRevision: alternateRevision };
    await expect(f.run(native, undefined, { nix, native })).rejects.toThrow(
      "wrong name or version",
    );
    await f.rejectedAttempt(1, 0);
  });

  test.each(["empty", "zeros of the same length", "extra ASCII space", "wrong pinned digest"])(
    "checks compressed bytes before unpacking: %s",
    async (kind) => {
      const f = await corruptedArchive(kind);
      await expect(f.run()).rejects.toThrow(
        /^The gateway archive does not match the release checksum$/u,
      );
      await f.rejectedAttempt(2, 0);
    },
  );

  test.each([
    ["duplicate executable", (p, r, t) => Buffer.concat([p, p, r, t])],
    [
      "unexpected file",
      (p, r, t) => Buffer.concat([p, r, member("extra", 0o644, Buffer.from("x")), t]),
    ],
    ["wrong executable mode", (p, r, t) => Buffer.concat([editHeader(p, 100, "0000775"), r, t])],
    ["wrong metadata mode", (p, r, t) => Buffer.concat([p, editHeader(r, 100, "0000600"), t])],
    ["invalid magic", (p, r, t) => Buffer.concat([editHeader(p, 257, "other"), r, t])],
    ["invalid format version", (p, r, t) => Buffer.concat([editHeader(p, 263, "01"), r, t])],
    ["symlink type", (p, r, t) => Buffer.concat([editHeader(p, 156, "2"), r, t])],
    ["link name", (p, r, t) => Buffer.concat([editHeader(p, 157, "other"), r, t])],
    ["nonempty path prefix", (p, r, t) => Buffer.concat([editHeader(p, 345, "dir"), r, t])],
    ["bad checksum", (p, r, t) => Buffer.concat([p, r, t]).fill(49, 148, 149)],
    [
      "oversize program claim",
      (p, r, t) =>
        Buffer.concat([
          editHeader(p, 124, (maximumProgram + 1).toString(8).padStart(11, "0")),
          r,
          t,
        ]),
    ],
  ] satisfies Array<[string, NonNullable<ReleaseOptions["tar"]>]>)(
    "refuses an authenticated archive with %s",
    async (_name, tar) => {
      const f = await fixture({ tar });
      await expect(f.run()).rejects.toThrow("The gateway archive has an unsafe entry");
      await f.rejectedAttempt(2, 0);
    },
  );

  test.each([
    [
      "at-limit program without its claimed bytes",
      (p, r, t) =>
        Buffer.concat([editHeader(p, 124, maximumProgram.toString(8).padStart(11, "0")), r, t]),
      "cut short",
    ],
    [
      "non-octal size",
      (p, r, t) => Buffer.concat([editHeader(p, 124, "x"), r, t]),
      "malformed header",
    ],
    ["cut-short member", (p) => p.subarray(0, 513), "cut short"],
    [
      "missing member padding",
      (p, r, t) => Buffer.concat([p.subarray(0, 616), r, t]),
      "malformed header",
    ],
    ["short trailer", (p, r, t) => Buffer.concat([p, r, t.subarray(1)]), "unexpected contents"],
    [
      "nonzero trailer",
      (p, r, t) => Buffer.concat([p, r, t, Buffer.from([1])]),
      "unexpected contents",
    ],
  ] satisfies Array<[string, NonNullable<ReleaseOptions["tar"]>, string]>)(
    "rejects a malformed archive with %s",
    async (_name, tar, reason) => {
      const f = await fixture({ tar });
      await expect(f.run()).rejects.toThrow(reason);
      await f.rejectedAttempt(2, 0);
    },
  );

  test("accepts a metadata member at 16,384 bytes and the NUL regular-file type", async () => {
    const f = await fixture({ tar: metadataSizedTar(16_384) });
    await expect(f.run()).resolves.toMatchObject({ version });
    expect(f.exec).toHaveBeenCalledTimes(1);
  });

  test("rejects a metadata member at 16,385 bytes", async () => {
    const f = await fixture({ tar: metadataSizedTar(16_385) });
    await expect(f.run()).rejects.toThrow("unsafe entry");
    await f.rejectedAttempt(2, 0);
  });

  test.each([
    [
      "embedded revision",
      { embedded: { sourceRevision: alternateRevision } },
      "archive release details do not match the manifest",
    ],
    [
      "program length",
      { record: { binarySize: 105 } },
      "program does not match the release checksum",
    ],
    [
      "program digest",
      { record: { binarySha256: "b".repeat(64) } },
      "program does not match the release checksum",
    ],
  ] satisfies Array<[string, ReleaseOptions, string]>)(
    "rejects a valid compressed checksum with a wrong %s before probing",
    async (_name, options, message) => {
      const f = await fixture(options);
      await expect(f.run()).rejects.toThrow(message);
      await f.rejectedAttempt(2, 0);
    },
  );

  test.each(["short header", "wrong magic", "wrong CPU", "wrong executable type"])(
    "does not probe authenticated bytes with a %s",
    async (kind) => {
      assert(host !== undefined);
      const { binary, format } = wrongProgram(host, kind);
      const f = await fixture({ binary });
      await expect(f.run()).rejects.toThrow(
        `The gateway program was built for another platform (${format} expected)`,
      );
      await f.rejectedAttempt(2, 0);
    },
  );

  test.each([
    ["empty probe record", {}],
    ["wrong name", { ...probe, name: "not-the-gateway" }],
    ["wrong version", { ...probe, version: "0.2.0" }],
    ["missing managed capability", { ...probe, capabilities: caps.slice(1) }],
    ["missing requested capability", { ...probe, capabilities: caps.slice(0, 2) }],
  ])("does not publish a program with %s", async (_name, reply) => {
    const f = await fixture();
    f.exec.mockResolvedValueOnce(JSON.stringify(reply));
    await expect(f.run()).rejects.toThrow("capability mismatch");
    await f.rejectedAttempt(2, 1);
  });

  test.each([[1], ["2"]].map((wireVersions) => ({ wireVersions })))(
    "requires numeric wire 2, not $wireVersions",
    async ({ wireVersions }) => {
      const f = await fixture();
      f.exec.mockResolvedValueOnce(JSON.stringify({ ...probe, wireVersions }));
      await expect(f.run()).rejects.toThrow(
        `The gateway program is too old: The gateway 0.1.0 (pinned) speaks wire ${JSON.stringify(wireVersions)}; this adapter needs wire 2. Tag a gateway release that speaks it and re-pin the catalog.`,
      );
      await f.rejectedAttempt(2, 1);
    },
  );

  test("publishes exact generated executable bytes and refuses corruption at the right verification phase", async () => {
    const f = await fixture();
    assert(host !== undefined);
    const target = host;
    await new Hegel(async (tc) => {
      const serial = tc.draw(integers({ minValue: 0, maxValue: 65_535 }));
      const binary = program(target, 104, serial);
      const installRoot = join(f.box.home, "generated");
      const valid = release(target, { binary });
      const fault = tc.draw(sampledFrom(generatedFaults));
      f.fetcher.mockReset().mockImplementation(async (url) => {
        assert([manifestUrl, valid.archiveUrl].includes(url));
        return releaseResponse(valid, url);
      });
      f.exec.mockReset().mockImplementation(async (file, args) => {
        expect(args).toStrictEqual(["--version", "--json"]);
        await expect(readFile(file)).resolves.toStrictEqual(binary);
        return JSON.stringify(probe);
      });
      try {
        const result = await f.run({ ...valid.pin, installRoot }, undefined, {
          nix,
          native: valid.pin,
        });
        await expect(readFile(result.executable)).resolves.toStrictEqual(binary);
        const [payload] = result.ownedPaths;
        assert(payload !== undefined);
        expect(result.ownedPaths).toStrictEqual([payload]);
        await expect(readdir(installRoot)).resolves.toStrictEqual([basename(payload)]);
        const files = await readdir(payload);
        expect(files.toSorted()).toStrictEqual(["manifest.json", "pi-gateway"]);
        expect(result.executable).toBe(join(payload, "pi-gateway"));
        expect(f.fetcher).toHaveBeenCalledTimes(2);
        expect(f.exec).toHaveBeenCalledTimes(1);
        await checkGeneratedRefusal(f, target, binary, fault);
      } finally {
        await Promise.all(
          [installRoot, join(f.box.home, "refused")].map(async (folder) =>
            rm(folder, { recursive: true, force: true }),
          ),
        );
      }
    })
      .settings(propertySettings(40))
      .run();
  });
});

describe("Linux artifact claims", () => {
  test("rejects changed Linux ABI metadata even when the archive and manifest digests match", async () => {
    await sandbox();
    const data = release(targets[1], {
      embedded: { requirements: { ...armLinuxRequirements, requiredLibgcc: null } },
    });
    const { record: authenticated } = verifyManifest(data.bytes, data.pin, targets[1]);
    expect(() => verifyArtifact(data.archive, authenticated)).toThrow(
      "The gateway archive release details do not match the manifest",
    );
  });

  test.each(["short ELF", "wrong ELF magic", "wrong ELF machine", "non-executable ELF type"])(
    "rejects x64 claims for a %s",
    async (kind) => {
      await sandbox();
      const { binary } = wrongProgram(targets[2], kind);
      const data = release(targets[2], { binary });
      expect(() => verifyArtifact(data.archive, data.selected)).toThrow(
        "The gateway program was built for another platform (ELF expected)",
      );
    },
  );
});

function minimumProgram(target: string): Buffer {
  const binary = program(target, target === targets[0] ? 32 : 64);
  if (target === targets[2]) {
    binary.writeUInt16LE(3, 16);
  }
  return binary;
}

async function corruptedArchive(kind: string): Promise<Fixture> {
  if (kind === "wrong pinned digest") {
    return fixture({ record: { sha256: "0".repeat(64) } });
  }
  const f = await fixture();
  const archives = new Map([
    ["empty", Buffer.alloc(0)],
    ["zeros of the same length", Buffer.alloc(f.data.archive.length)],
    ["extra ASCII space", Buffer.concat([f.data.archive, Buffer.from(" ")])],
  ]);
  const bytes = archives.get(kind);
  assert(bytes !== undefined);
  f.fetcher
    .mockResolvedValueOnce(new Response(Uint8Array.from(f.data.bytes)))
    .mockResolvedValueOnce(new Response(Uint8Array.from(bytes)));
  return f;
}

function editHeader(entry: Buffer, offset: number, change: string): Buffer {
  entry.write(change, offset);
  sealHeader(entry.subarray(0, 512));
  return entry;
}

function metadataSizedTar(size: number): NonNullable<ReleaseOptions["tar"]> {
  assert(host !== undefined);
  const bytes = json(metadata(host));
  const padded = Buffer.concat([bytes, Buffer.alloc(size - bytes.length, 32)]);
  return (p, _r, t) =>
    Buffer.concat([editHeader(p, 156, "\0"), member("release.json", 0o644, padded, 0), t]);
}

const headerFaults = new Map<string, "short" | "magic" | "machine" | "type">([
  ["short header", "short"],
  ["short ELF", "short"],
  ["wrong magic", "magic"],
  ["wrong ELF magic", "magic"],
  ["wrong CPU", "machine"],
  ["wrong ELF machine", "machine"],
  ["wrong executable type", "type"],
  ["non-executable ELF type", "type"],
]);

function wrongProgram(target: string, kind: string): { binary: Buffer; format: string } {
  const mac = target === targets[0];
  const minimum = mac ? 32 : 64;
  const fault = headerFaults.get(kind);
  const binary = program(target, fault === "short" ? minimum - 1 : minimum);
  const fields = mac
    ? ({ magic: [0, 0, 1], machine: [0x01_00_00_07, 4, 4], type: [1, 12, 4] } as const)
    : ({
        magic: [0, 0, 1],
        machine: [target === targets[1] ? 62 : 183, 18, 2],
        type: [1, 16, 2],
      } as const);
  if (fault !== undefined && fault !== "short") {
    const [value, offset, width] = fields[fault];
    binary.writeUIntLE(value, offset, width);
  }
  return { binary, format: mac ? "Mach-O" : "ELF" };
}

function releaseResponse(data: ReturnType<typeof release>, url: string): Response {
  return new Response(Uint8Array.from(url === manifestUrl ? data.bytes : data.archive));
}

const generatedFaults = [
  "plan",
  "manifest",
  "duplicate target",
  "compressed",
  "metadata",
  "binary digest",
  "capability",
  "wire",
] as const;
type GeneratedFault = (typeof generatedFaults)[number];

async function checkGeneratedRefusal(
  f: Fixture,
  target: string,
  binary: Buffer,
  fault: GeneratedFault,
): Promise<void> {
  const installRoot = join(f.box.home, "refused");
  const generated = release(target, generatedReleaseOptions(fault, binary));
  const trusted = { nix, native: generated.pin };
  const plan =
    fault === "plan" ? { ...generated.pin, sourceRevision: alternateRevision } : generated.pin;
  const manifest =
    fault === "manifest" ? Buffer.concat([generated.bytes, Buffer.from(" ")]) : generated.bytes;
  const archive =
    fault === "compressed"
      ? Buffer.concat([generated.archive, Buffer.from(" ")])
      : generated.archive;
  f.fetcher
    .mockClear()
    .mockResolvedValueOnce(new Response(Uint8Array.from(manifest)))
    .mockResolvedValueOnce(new Response(Uint8Array.from(archive)));
  f.exec.mockClear();
  if (fault === "capability") {
    f.exec.mockResolvedValueOnce(JSON.stringify({ ...probe, capabilities: [caps[0], caps[2]] }));
  } else if (fault === "wire") {
    f.exec.mockResolvedValueOnce(JSON.stringify({ ...probe, wireVersions: [1] }));
  }
  const outcomes = {
    plan: [0, 0, "The gateway install plan does not match the trusted release for this computer"],
    manifest: [1, 0, "manifest does not match the trusted checksum"],
    "duplicate target": [1, 0, "lists an unexpected file"],
    compressed: [2, 0, "archive does not match the release checksum"],
    metadata: [2, 0, "release details do not match the manifest"],
    "binary digest": [2, 0, "program does not match the release checksum"],
    capability: [2, 1, "capability mismatch"],
    wire: [2, 1, "speaks wire [1]; this adapter needs wire 2"],
  } as const;
  const [fetches, probes, reason] = outcomes[fault];
  await expect(f.run({ ...plan, installRoot }, undefined, trusted)).rejects.toThrow(reason);
  expect(f.fetcher).toHaveBeenCalledTimes(fetches);
  expect(f.exec).toHaveBeenCalledTimes(probes);
  await expect(readRefusedRoot(installRoot)).resolves.toBe(fault === "plan" ? "absent" : "empty");
}

async function readRefusedRoot(path: string): Promise<"empty" | "nonempty" | "absent"> {
  try {
    const names = await readdir(path);
    return names.length === 0 ? "empty" : "nonempty";
  } catch (error) {
    assert(error instanceof Error && "code" in error && error.code === "ENOENT");
    return "absent";
  }
}

function generatedReleaseOptions(fault: GeneratedFault, binary: Buffer): ReleaseOptions {
  if (fault === "duplicate target") {
    return {
      binary,
      manifest: (m) =>
        json({
          ...m,
          artifacts: [
            ...m.artifacts.slice(0, 1),
            ...m.artifacts.slice(0, 1),
            ...m.artifacts.slice(2),
          ],
        }),
    };
  }
  if (fault === "metadata") {
    return { binary, embedded: { sourceRevision: alternateRevision } };
  }
  if (fault === "binary digest") {
    return { binary, record: { binarySha256: "b".repeat(64) } };
  }
  return { binary };
}
