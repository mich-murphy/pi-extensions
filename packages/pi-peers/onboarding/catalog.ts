import { Schema } from "effect";

export type GatewayReleasePin = {
  sourceRevision: string;
  version: string;
  manifestSha256: string;
};

export type GatewayNixPin = Pick<GatewayReleasePin, "sourceRevision" | "version"> & {
  narHash: string;
};

export type GatewayCatalog = {
  nix: GatewayNixPin | null;
  native: GatewayReleasePin | null;
};

export const GATEWAY_WIRE_VERSION = 2;

export function wireMismatch(
  source: string,
  pinned: string,
  wires: Schema.Json | undefined,
): string {
  return `${source} gateway ${pinned} (pinned) speaks wire ${JSON.stringify(wires ?? null)}; this adapter needs wire ${String(GATEWAY_WIRE_VERSION)}. Tag a gateway release that speaks it and re-pin the catalog.`;
}

export const GATEWAY_MANAGED_CAPABILITY = "managed-on-demand-v1";
export const GATEWAY_LOCK_CAPABILITIES = ["setup-lock-v1"] as const;

export const GATEWAY_LOCAL_SETUP_CAPABILITIES = [
  ...GATEWAY_LOCK_CAPABILITIES,
  "config-generation-v1",
  "gateway-control-v1",
] as const;

export const GATEWAY_REMOTE_SETUP_CAPABILITIES = [
  ...GATEWAY_LOCAL_SETUP_CAPABILITIES,
  "tailscale-identity-v1",
] as const;

export const gatewayCatalog: GatewayCatalog = {
  nix: {
    sourceRevision: "b81034c753d6a234c0ef73cb3f197536483c87ec",
    version: "0.4.3",
    narHash: "sha256-j/K+8Wc+1uwbyU2kDUhYf5YMzNRfn+G55CSrv3thP9I=",
  },
  native: {
    sourceRevision: "b81034c753d6a234c0ef73cb3f197536483c87ec",
    version: "0.4.3",
    manifestSha256: "a0fb8ae572d5138a20553c5529c2d194bf94b6ab35ed9a65212d1cc8facd3954",
  },
};

const targets = new Map([
  ["darwin/arm64", "aarch64-apple-darwin"],
  ["linux/arm64", "aarch64-unknown-linux-gnu"],
  ["linux/x64", "x86_64-unknown-linux-gnu"],
]);

export function gatewayTarget(platform: string = process.platform, arch: string = process.arch) {
  return targets.get(`${platform}/${arch}`);
}

export const isGatewayVersion = Schema.is(
  Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u)),
);

const RELEASE = /^(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)/u;

function release(version: string): Array<number> | undefined {
  const groups = RELEASE.exec(version)?.groups;

  return groups === undefined ? undefined : [groups.major, groups.minor, groups.patch].map(Number);
}

export function olderGatewayVersion(installed: string, pinned: string): boolean {
  const have = release(installed);
  const want = release(pinned);

  if (have === undefined || want === undefined) {
    return false;
  }

  const index = have.findIndex((part, position) => part !== want[position]);

  return index !== -1 && (have[index] ?? 0) < (want[index] ?? 0);
}

export function pinnedGatewayVersion(catalog: GatewayCatalog): string | undefined {
  return catalog.nix?.version ?? catalog.native?.version;
}

export function validatePin(
  pin: Pick<GatewayReleasePin, "sourceRevision" | "version"> & {
    manifestSha256?: string;
    narHash?: string;
  },
): void {
  if (
    !/^[a-f0-9]{40}$/u.test(pin.sourceRevision) ||
    !isGatewayVersion(pin.version) ||
    (pin.manifestSha256 !== undefined && !/^[a-f0-9]{64}$/u.test(pin.manifestSha256)) ||
    (pin.narHash !== undefined &&
      (!/^sha256-[A-Za-z0-9+/]{43}=$/u.test(pin.narHash) ||
        `sha256-${Buffer.from(pin.narHash.slice(7), "base64").toString("base64")}` !== pin.narHash))
  ) {
    throw new Error("The trusted gateway release pin is invalid");
  }
}

export function discoverGateway(
  options: { platform?: string; arch?: string; nixAvailable: boolean },
  catalog = gatewayCatalog,
) {
  const target = gatewayTarget(options.platform, options.arch);
  let preferred: "nix" | "native" | undefined;
  let unavailableReason: string | undefined;

  if (target === undefined) {
    unavailableReason = "no verified gateway for this OS and CPU";
  } else if (options.nixAvailable && catalog.nix !== null) {
    preferred = "nix";
  } else if (catalog.native === null) {
    unavailableReason =
      catalog.nix === null
        ? "this pi-peers version ships no verified gateway"
        : "Nix is not installed and there is no verified download for this platform";
  } else {
    preferred = "native";
  }

  return {
    target,
    preferred,
    nix: target !== undefined && options.nixAvailable ? catalog.nix : null,
    native: target === undefined ? null : catalog.native,
    unavailableReason,
  };
}
