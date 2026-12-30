import { arrays, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { assertHegel, propertySettings } from "../../../../test-support/hegel-settings.js";
import { gatewayReleaseTag } from "../../onboarding/artifact.js";
import {
  discoverGateway,
  gatewayCatalog,
  olderGatewayVersion,
  pinnedGatewayVersion,
  validatePin,
} from "../../onboarding/catalog.js";
import { acquisitionDescription } from "../../onboarding/setup.js";
import { sandbox } from "./support.js";

const native = { version: "0.1.0", sourceRevision: "a".repeat(40), manifestSha256: "c".repeat(64) };
const nix = {
  version: "0.2.0",
  sourceRevision: "b".repeat(40),
  narHash: `sha256-${Buffer.alloc(32).toString("base64")}`,
};
const invalid = "The trusted gateway release pin is invalid";

describe("gateway release catalog", () => {
  test.each([
    ["darwin", "arm64", "aarch64-apple-darwin"],
    ["linux", "arm64", "aarch64-unknown-linux-gnu"],
    ["linux", "x64", "x86_64-unknown-linux-gnu"],
  ])("offers only pinned routes on %s/%s", async (platform, arch, target) => {
    await sandbox();
    const discover = (nixAvailable: boolean) =>
      discoverGateway({ platform, arch, nixAvailable }, { nix, native });
    expect(discover(true)).toStrictEqual({
      target,
      preferred: "nix",
      nix,
      native,
      unavailableReason: undefined,
    });
    expect(discover(false)).toStrictEqual({
      target,
      preferred: "native",
      nix: null,
      native,
      unavailableReason: undefined,
    });
    expect(
      discoverGateway({ platform, arch, nixAvailable: true }, { nix: null, native }),
    ).toMatchObject({ preferred: "native", nix: null, native });
    expect(
      discoverGateway({ platform, arch, nixAvailable: true }, { nix: null, native: null }),
    ).toStrictEqual({
      target,
      preferred: undefined,
      nix: null,
      native: null,
      unavailableReason: "this pi-peers version ships no verified gateway",
    });
    expect(
      discoverGateway({ platform, arch, nixAvailable: false }, { nix, native: null }),
    ).toStrictEqual({
      target,
      preferred: undefined,
      nix: null,
      native: null,
      unavailableReason: "Nix is not installed and there is no verified download for this platform",
    });
  });

  test.each([
    ["darwin", "x64"],
    ["win32", "x64"],
    ["linux", "ia32"],
  ])("offers no verified gateway on %s/%s even with Nix", async (platform, arch) => {
    await sandbox();
    for (const nixAvailable of [false, true]) {
      expect(discoverGateway({ platform, arch, nixAvailable }, { nix, native })).toStrictEqual({
        target: undefined,
        preferred: undefined,
        nix: null,
        native: null,
        unavailableReason: "no verified gateway for this OS and CPU",
      });
    }
  });

  test("ships the reviewed gateway pins", async () => {
    await sandbox();
    expect(gatewayCatalog).toStrictEqual({
      nix: {
        version: "0.4.9",
        sourceRevision: "b8ed648864523988e7475d62b0245755dd9a95a1",
        narHash: "sha256-7EHDKvia8fbFBFYjO5PZx/kpUfaRlSjZT76HXb+OzaY=",
      },
      native: {
        version: "0.4.9",
        sourceRevision: "b8ed648864523988e7475d62b0245755dd9a95a1",
        manifestSha256: "7bbafa9b5e2ab78de68b6bcb4fbdc6e8928bcea5711aa2c7aa432125fd5c9028",
      },
    });
  });

  test("accepts canonical generated pins and rejects a character edit anywhere in a pin", async () => {
    await sandbox();
    const hex = sampledFrom("0123456789abcdef".split(""));
    const base64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    assertHegel(propertySettings(50), (tc) => {
      const sourceRevision = tc.draw(arrays(hex, { minSize: 40, maxSize: 40 })).join("");
      const manifestSha256 = tc.draw(arrays(hex, { minSize: 64, maxSize: 64 })).join("");
      const bytes = tc.draw(
        arrays(integers({ minValue: 0, maxValue: 255 }), { minSize: 32, maxSize: 32 }),
      );
      const narHash = `sha256-${Buffer.from(bytes).toString("base64")}`;
      const pin = {
        sourceRevision,
        version: tc.draw(sampledFrom(["0.1.0", "1.2.3-rc.1", "10.0.7"])),
        ...tc.draw(sampledFrom([null, { manifestSha256 }])),
        ...tc.draw(sampledFrom([null, { narHash }])),
      };
      expect(() => {
        validatePin(pin);
      }).not.toThrow();
      for (const [key, value] of Object.entries({ sourceRevision, manifestSha256, narHash })) {
        const index = tc.draw(integers({ minValue: 0, maxValue: value.length - 1 }));
        const head = value.slice(0, index);
        const tail = value.slice(index + 1);
        for (const edit of [head + tail, `${head}!${value.slice(index)}`, `${head}é${tail}`]) {
          expect(() => {
            validatePin({ ...pin, [key]: edit });
          }).toThrow(invalid);
        }
      }
      const last = base64.indexOf(narHash.slice(-2, -1));
      for (const delta of [1, 2, 3]) {
        expect(() => {
          validatePin({
            ...pin,
            narHash: `${narHash.slice(0, -2)}${base64.charAt(last + delta)}=`,
          });
        }).toThrow(invalid);
      }
    });
  });

  test("rejects noncanonical hex and NAR checksum spellings", async () => {
    await sandbox();
    for (const [key, count] of [
      ["sourceRevision", 40],
      ["manifestSha256", 64],
    ] as const) {
      for (const value of [
        "a".repeat(count - 1),
        "a".repeat(count + 1),
        "A".repeat(count),
        ...[" ", "\n", "?", "é"].map((c) => "a".repeat(count - 1) + c),
      ]) {
        expect(() => {
          validatePin({ ...native, [key]: value });
        }).toThrow(invalid);
      }
    }
    for (const narHash of [
      "",
      "sha256-abc",
      nix.narHash.slice(0, -1),
      `${nix.narHash}\n`,
      nix.narHash.replace("sha256-", "sha512-"),
      "a".repeat(64),
      `${nix.narHash.slice(0, -2)}B=`,
      ...[31, 33].map((size) => `sha256-${Buffer.alloc(size).toString("base64")}`),
    ]) {
      expect(() => {
        validatePin({ ...native, narHash });
      }).toThrow(invalid);
    }
  });

  test("pins and formats release tags without accepting path or query syntax", async () => {
    await sandbox();
    for (const version of ["0.1.0", "1.2.3-rc.1"]) {
      expect(() => {
        validatePin({ ...native, version });
      }).not.toThrow();
      expect(gatewayReleaseTag(version)).toBe(`pi-gateway-v${version}`);
    }
    for (const version of [
      "",
      "0.1",
      "v0.1.0",
      " 0.1.0",
      ...["\n", "\nx", "/../x", "/x", "-a/b", "?x", "#x", "%2F", "-"].map(
        (suffix) => `0.1.0${suffix}`,
      ),
    ]) {
      expect(() => {
        validatePin({ ...native, version });
      }).toThrow(invalid);
      expect(() => gatewayReleaseTag(version)).toThrow(invalid);
    }
  });

  test("offers numeric upgrades but not downgrades or unknown releases", async () => {
    await sandbox();
    expect(olderGatewayVersion("0.9.9", "0.10.0")).toBe(true);
    for (const installed of ["0.4.2", "0.4.1", "unknown"]) {
      expect(olderGatewayVersion(installed, "0.4.1")).toBe(false);
    }
    expect(pinnedGatewayVersion({ nix, native: { ...native, version: "0.5.0" } })).toBe("0.2.0");
    expect(pinnedGatewayVersion({ nix: null, native: { ...native, version: "0.5.0" } })).toBe(
      "0.5.0",
    );
    expect(pinnedGatewayVersion({ nix: null, native: null })).toBeUndefined();
  });

  test("review text names each authorized pin and explicitly discloses fallback", async () => {
    await sandbox();
    const privacy = ". Private dedicated install, no shell profile or OS service registration.";
    const nativeText = `Acquire 0.1.0 from reviewed native source ${native.sourceRevision}, artifact manifest SHA256 ${native.manifestSha256}`;
    const nixText = `Acquire 0.2.0 from reviewed nix source ${nix.sourceRevision}, source NAR hash ${nix.narHash}`;
    expect(acquisitionDescription({ ...native, method: "native" }, native)).toBe(
      nativeText + privacy,
    );
    expect(acquisitionDescription({ ...nix, method: "nix" }, null)).toBe(
      `${nixText}; no published native fallback is available${privacy}`,
    );
    expect(acquisitionDescription({ ...nix, method: "nix" }, native)).toBe(
      `${nixText}; if Nix is unusable/build fails, this Apply also authorizes verified native fallback 0.1.0 source ${native.sourceRevision} manifest SHA256 ${native.manifestSha256}${privacy}`,
    );
  });
});
