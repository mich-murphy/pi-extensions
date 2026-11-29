import { describe, expect, test } from "vitest";
import {
  jsonObject,
  MAX_ARCHIVE,
  sha256,
  verifyArtifact,
  verifyManifest,
} from "../onboarding/artifact.js";
import type { VerifiedManifest } from "../onboarding/artifact.js";
import { parseJson } from "../onboarding/schema.js";
import { fixture, tar } from "./onboarding-artifact-fixture.js";

describe("bounded authenticated artifacts", () => {
  test("accepts exact manifest and object target", () => {
    const f = fixture();
    expect(verifyManifest(f.manifest, f.pin, f.record.target).record).toStrictEqual(f.record);
    expect(verifyArtifact(f.archive, f.record)).toStrictEqual(f.binary);
  });
  test.each([
    ["unprefixed version tag", { releaseTag: "v0.1.0" }, {}],
    ["pin source differing from manifest source", {}, { sourceRevision: "b".repeat(40) }],
  ])("rejects %s even with a matching trusted digest", (_name, manifestChange, pinChange) => {
    const f = fixture();

    const manifest = Buffer.from(
      JSON.stringify({
        ...Object.fromEntries(Object.entries(jsonObject(parseJson(f.manifest)))),
        ...manifestChange,
      }),
    );

    const pin = { ...f.pin, ...pinChange, manifestSha256: sha256(manifest) };
    expect(() => verifyManifest(manifest, pin, f.record.target)).toThrow("wrong name or version");
  });
  test("rejects an archive of the wrong size, the wrong digest, or over the size limit", () => {
    const f = fixture();
    expect(() => verifyArtifact(Buffer.alloc(0), f.record)).toThrow(
      "The gateway archive does not match the release checksum",
    );
    expect(() => verifyArtifact(f.archive, { ...f.record, sha256: "0".repeat(64) })).toThrow(
      "The gateway archive does not match the release checksum",
    );
    const oversized = Buffer.alloc(MAX_ARCHIVE + 1);
    expect(() =>
      verifyArtifact(oversized, { ...f.record, size: oversized.length, sha256: sha256(oversized) }),
    ).toThrow("The gateway archive does not match the release checksum");
  });
  test.each([
    [
      "a duplicate member",
      [
        ["pi-gateway", "binary", 0o755],
        ["pi-gateway", "binary", 0o755],
      ],
      "The gateway archive has an unsafe entry",
    ],
  ] satisfies Array<[string, Array<[string, "binary" | "emptyObject", number]>, string]>)(
    "rejects %s",
    (_name, members, message) => {
      const f = fixture();

      const contents: Record<"binary" | "emptyObject", Buffer> = {
        binary: f.binary,
        emptyObject: Buffer.from("{}"),
      };

      const archive = tar(members.map(([name, content, mode]) => [name, contents[content], mode]));
      expect(() =>
        verifyArtifact(archive, { ...f.record, size: archive.length, sha256: sha256(archive) }),
      ).toThrow(message);
    },
  );
  test.each([["aarch64-unknown-linux-gnu", "/lib/ld-linux-aarch64.so.1"]])(
    "accepts authenticated Linux ABI metadata and ELF for %s",
    (target, loader) => {
      const f = fixture(target);
      const { record } = verifyManifest(f.manifest, f.pin, target);
      expect(record).toStrictEqual(f.record);
      expect(record.requirements).toStrictEqual({
        requiredGlibc: "2.34",
        requiredLibgcc: "3.0",
        loader,
        neededLibraries: ["libc.so.6", "libgcc_s.so.1"],
      });
      expect(verifyArtifact(f.archive, record)).toStrictEqual(f.binary);
    },
  );
  test.each([
    ["truncated header", (binary: Buffer) => binary.subarray(0, 63)],
    [
      "magic",
      (binary: Buffer) => {
        binary[0] = 0;

        return binary;
      },
    ],
    [
      "wrong architecture",
      (binary: Buffer) => {
        binary.writeUInt16LE(183, 18);

        return binary;
      },
    ],
    [
      "non-executable type",
      (binary: Buffer) => {
        binary.writeUInt16LE(1, 16);

        return binary;
      },
    ],
  ] as const)("rejects authenticated Linux binary with %s", (_label, transform) => {
    const f = fixture("x86_64-unknown-linux-gnu", transform);
    const { record } = verifyManifest(f.manifest, f.pin, f.record.target);
    expect(() => verifyArtifact(f.archive, record)).toThrow(
      "The gateway program was built for another platform (ELF expected)",
    );
  });
  test.each([["requiredLibgcc", null]])(
    "rejects embedded Linux %s differing from the authenticated manifest",
    (key, value) => {
      const f = fixture("aarch64-unknown-linux-gnu");

      const {
        file: _file,
        size: _size,
        sha256: _hash,
        binarySize: _binarySize,
        binarySha256: _binaryHash,
        ...metadata
      } = f.record;

      const archive = tar([
        ["pi-gateway", f.binary, 0o755],
        [
          "release.json",
          Buffer.from(
            JSON.stringify({
              ...metadata,
              requirements: {
                ...Object.fromEntries(Object.entries(jsonObject(metadata.requirements))),
                [key]: value,
              },
            }),
          ),
          0o644,
        ],
      ]);

      const record = { ...f.record, size: archive.length, sha256: sha256(archive) };
      const trusted = verifyManifest(f.manifest, f.pin, record.target).manifest;
      const index = trusted.artifacts.findIndex((item) => item.target === record.target);
      trusted.artifacts[index] = record;
      const manifest = Buffer.from(JSON.stringify(trusted));

      const verified: VerifiedManifest = verifyManifest(
        manifest,
        { ...f.pin, manifestSha256: sha256(manifest) },
        record.target,
      );

      expect(() => verifyArtifact(archive, verified.record)).toThrow(
        "The gateway archive release details do not match the manifest",
      );
    },
  );
});
