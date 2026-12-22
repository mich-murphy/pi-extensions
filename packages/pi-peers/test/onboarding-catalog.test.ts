import { describe, expect, test } from "vitest";
import { gatewayReleaseTag } from "../onboarding/artifact.js";
import {
  discoverGateway,
  gatewayCatalog,
  olderGatewayVersion,
  pinnedGatewayVersion,
  validatePin,
} from "../onboarding/catalog.js";

describe("gateway trusted catalog", () => {
  test("does not invent release availability", () => {
    const empty = { nix: null, native: null };
    const linux = { platform: "linux", arch: "x64", nixAvailable: true };
    expect(discoverGateway(linux, empty).preferred).toBeUndefined();
    expect(discoverGateway(linux, empty).unavailableReason).toContain("ships no verified gateway");
  });
  test("ships the genuine immutable Nix pin and the published native manifest pin", () => {
    const { nix, native } = gatewayCatalog;

    const reviewed = {
      sourceRevision: "b8ed648864523988e7475d62b0245755dd9a95a1",
      version: "0.4.9",
      narHash: "sha256-7EHDKvia8fbFBFYjO5PZx/kpUfaRlSjZT76HXb+OzaY=",
    };

    const published = {
      sourceRevision: "b8ed648864523988e7475d62b0245755dd9a95a1",
      version: "0.4.9",
      manifestSha256: "7bbafa9b5e2ab78de68b6bcb4fbdc6e8928bcea5711aa2c7aa432125fd5c9028",
    };

    expect(nix).toStrictEqual(reviewed);
    expect(native).toStrictEqual(published);
    expect(() => {
      validatePin(reviewed);
      validatePin(published);
    }).not.toThrow();

    for (const [platform, arch] of [
      ["darwin", "arm64"],
      ["linux", "arm64"],
      ["linux", "x64"],
    ] as const) {
      const nixHost = discoverGateway({ platform, arch, nixAvailable: true });
      expect(nixHost.preferred).toBe("nix");
      expect(nixHost.nix).toStrictEqual(reviewed);
      expect(nixHost.native).toStrictEqual(published);
      const noNix = discoverGateway({ platform, arch, nixAvailable: false });
      expect(noNix.preferred).toBe("native");
      expect(noNix.nix).toBeNull();
      expect(noNix.native).toStrictEqual(published);
      expect(noNix.unavailableReason).toBeUndefined();
    }

    for (const nixAvailable of [true, false]) {
      const intel = discoverGateway({ platform: "darwin", arch: "x64", nixAvailable });
      expect(intel.preferred).toBeUndefined();
      expect(intel.native).toBeNull();
      expect(intel.unavailableReason).toContain("no verified gateway for this OS and CPU");
    }
  });
  test("reports a Nix-only catalog unavailable without usable Nix", () => {
    const nixOnly = { nix: gatewayCatalog.nix, native: null };

    const noNix = discoverGateway(
      { platform: "darwin", arch: "arm64", nixAvailable: false },
      nixOnly,
    );

    expect(noNix.preferred).toBeUndefined();
    expect(noNix.unavailableReason).toContain("Nix is not installed");
  });
  test("accepts only canonical SHA-256 SRI content pins", () => {
    const pin = { sourceRevision: "a".repeat(40), version: "0.1.0" };
    const canonical = `sha256-${Buffer.alloc(32).toString("base64")}`;
    expect(() => {
      validatePin({ ...pin, narHash: canonical });
    }).not.toThrow();

    for (const narHash of [
      "",
      "sha256-abc",
      canonical.slice(0, -1),
      `${canonical}\n`,
      canonical.replace("sha256", "sha512"),
      canonical.replace("A=", "B="),
      "0".repeat(64),
      `sha256-${Buffer.alloc(31).toString("base64")}`,
    ]) {
      expect(() => {
        validatePin({ ...pin, narHash });
      }).toThrow("The trusted gateway release pin is invalid");
    }
  });
  test("rejects non-semver versions in pins and release tags alike", () => {
    const pin = { sourceRevision: "a".repeat(40), manifestSha256: "b".repeat(64) };

    for (const version of [
      "",
      "0.1",
      "v0.1.0",
      "0.1.0\n",
      "0.1.0\nx",
      " 0.1.0",
      "0.1.0/../x",
      "0.1.0/x",
      "0.1.0-a/b",
      "0.1.0?x",
      "0.1.0#x",
      "0.1.0%2F",
      "0.1.0-",
    ]) {
      expect(() => {
        validatePin({ ...pin, version });
      }).toThrow("The trusted gateway release pin is invalid");
      expect(() => gatewayReleaseTag(version)).toThrow(
        "The trusted gateway release pin is invalid",
      );
    }

    expect(gatewayReleaseTag("0.1.0")).toBe("pi-gateway-v0.1.0");
    expect(gatewayReleaseTag("1.2.3-rc.1")).toBe("pi-gateway-v1.2.3-rc.1");
  });
  test.each([
    ["0.4.2", "0.4.1", false],
    ["0.9.9", "0.10.0", true],
    ["unknown", "0.4.1", false],
  ] as const)("installed %s is older than pinned %s: %s", (installed, pinned, older) => {
    expect(olderGatewayVersion(installed, pinned)).toBe(older);
  });
  test("the pinned version comes from Nix, then native, else none", () => {
    expect(pinnedGatewayVersion(gatewayCatalog)).toBe("0.4.9");
    expect(
      pinnedGatewayVersion({
        nix: null,
        native: {
          sourceRevision: "a".repeat(40),
          version: "0.5.0",
          manifestSha256: "b".repeat(64),
        },
      }),
    ).toBe("0.5.0");
    expect(pinnedGatewayVersion({ nix: null, native: null })).toBeUndefined();
  });
});
