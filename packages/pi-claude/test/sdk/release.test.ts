import assert from "node:assert/strict";
import { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { AGENT_SDK_PACKAGE, readInstalledSdk, readJson } from "../release-contract";

const sdkLockPath = `node_modules/${AGENT_SDK_PACKAGE}`;
const stub = "packages/pi-claude/vendor/no-bundled-claude";
const platforms = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-arm64-musl",
  "linux-x64",
  "linux-x64-musl",
  "win32-arm64",
  "win32-x64",
];
const manifest = Schema.Struct({
  version: Schema.String,
  platforms: Schema.Record(
    Schema.String,
    Schema.Struct({
      binary: Schema.NonEmptyString,
      checksum: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
      size: Schema.Int.check(Schema.isGreaterThan(0)),
    }),
  ),
});
const strings = Schema.Record(Schema.String, Schema.String);
const lockedPackages = Schema.Struct({ packages: Schema.Record(Schema.String, Schema.Unknown) });
const lockSdk = Schema.Struct({ version: Schema.String });
const lockPlatformNames = Schema.Struct({ optionalDependencies: strings });
const rootPlatformStubs = Schema.Struct({ overrides: strings, optionalDependencies: strings });

async function readLock() {
  return Schema.decodeUnknownSync(lockedPackages)(
    await readJson(new URL("../../../../package-lock.json", import.meta.url)),
  ).packages;
}

describe("Claude Agent SDK release pin", () => {
  test("pins the exact installed SDK version and matches the bundled Claude Code manifest", async () => {
    const sdk = await readInstalledSdk();
    const provider = Schema.decodeUnknownSync(Schema.Struct({ dependencies: strings }))(
      await readJson(new URL("../../package.json", import.meta.url)),
    );
    const locked = await readLock();
    expect(provider.dependencies[AGENT_SDK_PACKAGE]).toBe(sdk.version);
    expect(Schema.decodeUnknownSync(lockSdk)(locked[sdkLockPath]).version).toBe(sdk.version);
    const installedManifest = Schema.decodeUnknownSync(manifest)(
      await readJson(new URL("manifest.json", import.meta.resolve(AGENT_SDK_PACKAGE))),
    );
    expect(installedManifest.version).toBe(sdk.claudeCodeVersion);
    expect(installedManifest.platforms["linux-x64"]?.binary).toBe("claude");
  });

  test("stubs every SDK platform package at the root without a nested native lock entry", async () => {
    const locked = await readLock();
    const { optionalDependencies } = Schema.decodeUnknownSync(lockPlatformNames)(
      locked[sdkLockPath],
    );
    const names = Object.keys(optionalDependencies).toSorted();
    expect(names).toStrictEqual(
      platforms.map((platform) => `${AGENT_SDK_PACKAGE}-${platform}`).toSorted(),
    );
    const root = Schema.decodeUnknownSync(rootPlatformStubs)(
      await readJson(new URL("../../../../package.json", import.meta.url)),
    );
    for (const name of names) {
      assert.equal(root.overrides[name], `file:./${stub}`, `override for ${name}`);
      assert.equal(
        root.optionalDependencies[name],
        `file:./${stub}`,
        `optional dependency for ${name}`,
      );
      assert.deepEqual(
        locked[`node_modules/${name}`],
        { link: true, resolved: stub },
        `lock entry for ${name}`,
      );
    }
    expect(
      Object.keys(locked).filter((path) =>
        path.startsWith(`${sdkLockPath}/node_modules/${AGENT_SDK_PACKAGE}-`),
      ),
    ).toStrictEqual([]);
  });
});
