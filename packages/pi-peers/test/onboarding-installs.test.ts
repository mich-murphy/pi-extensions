import { existsSync } from "node:fs";
import { mkdir, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdtempSocket } from "../../../test-support/socket-temp-dir.js";
import { applyLocal, setupPaths } from "../onboarding/backend.js";
import { pruneSupersededInstalls } from "../onboarding/installs.js";
import { managedLauncher } from "../onboarding/managed.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import { nativeFixture, nativeUntil } from "./onboarding-fixtures.js";

const INSTALL_GRACE_MS = 60 * 60 * 1000;
const UNFINISHED = ["pending.json", "prepared.json", "repair.json", "reset.json"] as const;
const NOW = Date.UTC(2026, 10, 30, 12);
const OLD = INSTALL_GRACE_MS * 2;

function installName(kind: "install" | "repair-install", index: number): string {
  return `${kind}-${index.toString(16).padStart(24, "0")}`;
}

async function age(path: string, ageMs: number): Promise<void> {
  const when = new Date(NOW - ageMs);
  await utimes(path, when, when);
}

async function nixInstall(directory: string, name: string, executable: string, ageMs: number) {
  const folder = join(directory, name);
  const attempt = join(folder, "0.4.1-rev-nix-abc123");
  await mkdir(attempt, { recursive: true, mode: 0o700 });
  await writeFile(
    join(attempt, "installed.json"),
    JSON.stringify({ sourceRevision: "rev", version: "0.4.1", executable }),
    { mode: 0o400 },
  );
  await symlink("/nix/store/absent-pi-gateway", join(attempt, "result"));
  await age(folder, ageMs);

  return folder;
}

async function nativeInstall(directory: string, name: string, ageMs: number) {
  const folder = join(directory, name);
  const payload = join(folder, ".gateway-0.4.1-rev-native-Ab12Cd");
  await mkdir(payload, { recursive: true, mode: 0o700 });
  const executable = join(payload, "pi-gateway");
  await writeFile(executable, "binary", { mode: 0o500 });
  await writeFile(join(payload, "installed.json"), JSON.stringify({ executable }), { mode: 0o400 });
  await symlink(".gateway-0.4.1-rev-native-Ab12Cd", join(folder, "0.4.1-rev-native"));
  await age(folder, ageMs);

  return { folder, executable };
}

describe("superseded gateway install folders", () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtempSocket("pi-installs-");
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  test("removes old folders that neither setup record names and keeps the ones they name", async () => {
    const current = "/nix/store/current-pi-gateway-0.4.2/bin/pi-gateway";
    const cached = "/nix/store/cached-pi-gateway-0.4.2/bin/pi-gateway";
    await nixInstall(directory, installName("repair-install", 1), current, OLD);
    await nixInstall(directory, installName("install", 2), cached, OLD);
    await nixInstall(
      directory,
      installName("repair-install", 3),
      "/nix/store/old/bin/pi-gateway",
      OLD,
    );
    await nativeInstall(directory, installName("install", 4), OLD);
    await writeFile(
      join(directory, "installed.json"),
      JSON.stringify({ executable: cached, sha256: "a".repeat(64) }),
    );
    await expect(pruneSupersededInstalls(directory, [current], NOW)).resolves.toBe(2);
    await expect(readdir(directory)).resolves.toStrictEqual(
      [installName("install", 2), installName("repair-install", 1), "installed.json"].toSorted(),
    );
  });
  test("keeps a native install whose program setup names", async () => {
    const kept = await nativeInstall(directory, installName("install", 5), OLD);
    await nativeInstall(directory, installName("install", 6), OLD);
    await expect(pruneSupersededInstalls(directory, [kept.executable], NOW)).resolves.toBe(1);
    await expect(readdir(directory)).resolves.toStrictEqual([installName("install", 5)]);
  });
  test("keeps a native install whose program setup names, even without its own record", async () => {
    const kept = await nativeInstall(directory, installName("install", 15), OLD);
    await rm(join(dirname(kept.executable), "installed.json"));
    await expect(pruneSupersededInstalls(directory, [kept.executable], NOW)).resolves.toBe(0);
    expect(existsSync(kept.executable)).toBe(true);
  });
  test("keeps folders younger than the grace period, which a running setup may still be filling", async () => {
    await nixInstall(
      directory,
      installName("install", 7),
      "/nix/store/new/bin/pi-gateway",
      INSTALL_GRACE_MS / 2,
    );
    await expect(pruneSupersededInstalls(directory, [], NOW)).resolves.toBe(0);
    await expect(readdir(directory)).resolves.toHaveLength(1);
  });
  test.each(UNFINISHED)("removes nothing while %s shows an unfinished change", async (ledger) => {
    await nixInstall(directory, installName("install", 8), "/nix/store/old/bin/pi-gateway", OLD);
    await writeFile(join(directory, ledger), "{}");
    await expect(pruneSupersededInstalls(directory, [], NOW)).resolves.toBe(0);
    await expect(readdir(directory)).resolves.toHaveLength(2);
  });
  test("never touches other names, links or files, even when they look like old installs", async () => {
    const target = await nixInstall(directory, "kept-target", "/nix/store/old/bin/pi-gateway", OLD);
    await symlink(target, join(directory, installName("install", 9)));
    await writeFile(join(directory, installName("repair-install", 10)), "file");
    await mkdir(join(directory, "install-short"));
    await mkdir(join(directory, `${installName("install", 11)}.previous`));
    await expect(pruneSupersededInstalls(directory, [], NOW)).resolves.toBe(0);
    await expect(readdir(directory)).resolves.toHaveLength(5);
  });
  test("keeps the program setup.json names even when the caller passes a stale one", async () => {
    const recorded = await nativeInstall(directory, installName("repair-install", 14), OLD);
    await writeFile(
      join(directory, "setup.json"),
      JSON.stringify({
        version: 1,
        executable: recorded.executable,
        executableSha256: "a".repeat(64),
        adapterSha256: "b".repeat(64),
        gatewaySha256: "c".repeat(64),
        gatewayPath: join(directory, "gateway.json"),
        socketPath: join(directory, "s"),
      }),
    );
    await expect(
      pruneSupersededInstalls(directory, ["/nix/store/stale/bin/pi-gateway"], NOW),
    ).resolves.toBe(0);
    await expect(readdir(directory)).resolves.toHaveLength(2);
  });
  test("an unreadable install record keeps every folder", async () => {
    await nixInstall(directory, installName("install", 12), "/nix/store/old/bin/pi-gateway", OLD);
    await writeFile(join(directory, "installed.json"), "not json");
    await expect(pruneSupersededInstalls(directory, [], NOW)).resolves.toBe(0);
    await expect(readdir(directory)).resolves.toHaveLength(2);
  });
  test("a missing folder removes nothing and does not throw", async () => {
    await expect(pruneSupersededInstalls(join(directory, "absent"), [], NOW)).resolves.toBe(0);
  });
});

describe("the managed launcher removes superseded installs before a gateway start", () => {
  let fixture: Awaited<ReturnType<typeof nativeFixture>>;
  beforeEach(async () => {
    fixture = await nativeFixture();
    vi.stubEnv("HOME", fixture.root);
  });
  afterEach(async () => {
    await nativeUntil(
      async () => !existsSync(setupPaths(join(fixture.root, "agent")).socket),
      15_000,
    );
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  }, 20_000);
  test("an old install folder is gone once the new gateway starts, and the current program still runs", async () => {
    const agent = join(fixture.root, "agent");
    const plan = localPlan(defaultChoices("Installs"), setupPaths(agent).socket);
    const setup = await applyLocal(
      agent,
      plan,
      { acquire: async () => fixture.executable },
      () => undefined,
    );
    const directory = setupPaths(agent).directory;
    const stale = await nixInstall(
      directory,
      installName("repair-install", 13),
      "/nix/store/old/bin/pi-gateway",
      NOW - Date.now() + OLD,
    );
    await expect(
      managedLauncher(setup)(performance.now() + 10_000, new AbortController().signal),
    ).resolves.toStrictEqual({
      gatewaySha256: setup.gatewaySha256,
    });
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(setup.executable)).toBe(true);
    await expect(nativeUntil(async () => existsSync(setup.socketPath))).resolves.toBeUndefined();
  }, 30_000);
});
