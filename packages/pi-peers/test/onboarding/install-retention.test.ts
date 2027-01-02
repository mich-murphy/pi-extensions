import assert from "node:assert/strict";
import fs, {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { Hegel } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test, vi, onTestFinished } from "vitest";
import { propertySettings } from "../../../../test-support/hegel-settings.js";
import { pruneSupersededInstalls } from "../../onboarding/installs.js";
import { managedLauncher } from "../../onboarding/managed.js";
import { gatewayStub, sandbox, seedManaged } from "./support.js";

const epoch = 1_740_000_000_000;
const hour = 3_600_000;
const day = 86_400_000;
const ageLimit = 1_209_600_000;
const hex = (index: number) => index.toString(16).padStart(24, "0");
const install = (index: number, kind = "install") => `${kind}-${hex(index)}`;
const log = (index: number) => `startup-${hex(index)}.log`;
const hash = "a".repeat(64);

async function stamp(path: string, time: number): Promise<number> {
  await utimes(path, time / 1000, time / 1000);
  const stat = await lstat(path);
  return stat.mtimeMs;
}

async function attempt(dir: string, name: string, time = epoch - 2 * hour): Promise<string> {
  const path = join(dir, name);
  await mkdir(path, { mode: 0o700 });
  await stamp(path, time);
  return path;
}

async function startup(dir: string, index: number, time: number) {
  const name = log(index);
  const path = join(dir, name);
  await writeFile(path, "startup\n", { mode: 0o600 });
  const mtime = await stamp(path, time);
  return { name, mtime };
}

async function nixAttempt(dir: string, name: string, executable: string): Promise<string> {
  const path = join(dir, name);
  const payload = join(path, "0.1.0-pinned-nix-test00");
  await mkdir(payload, { recursive: true, mode: 0o700 });
  const link = join(payload, "result");
  await symlink(join(executable, "../.."), link);
  await writeFile(
    join(payload, "installed.json"),
    JSON.stringify({ executable, version: "0.1.0" }),
  );
  await stamp(path, epoch - 2 * hour);
  return link;
}

async function savedSetup(dir: string, executable: string): Promise<void> {
  await writeFile(
    join(dir, "setup.json"),
    JSON.stringify({
      version: 1,
      executable,
      executableSha256: hash,
      adapterSha256: hash,
      gatewaySha256: hash,
      gatewayPath: join(dir, "gateway.json"),
      socketPath: join(dir, "socket"),
    }),
  );
}

describe("install retention", () => {
  test.each([
    [-1, 0],
    [0, 1],
    [1, 1],
    [-1_800_000, 0],
    [3_600_000, 1],
  ])("uses the inclusive one-hour grace at offset %i ms", async (delta, removed) => {
    const box = await sandbox();
    const name = install(1, "repair-install");
    const directory = await attempt(box.home, name, epoch);
    const { mtimeMs } = await lstat(directory);
    await expect(pruneSupersededInstalls(box.home, [], mtimeMs + hour + delta)).resolves.toBe(
      removed,
    );
    await expect(readdir(box.home)).resolves.toHaveLength(1 - removed);
  });

  test("removes only old, inspectable installation directories with exact names", async () => {
    const box = await sandbox();
    const old = await attempt(box.home, install(1));
    const bad = await attempt(box.home, install(2));
    const malformed = join(bad, "child");
    await mkdir(malformed);
    await writeFile(join(malformed, "installed.json"), "not json");
    await stamp(bad, epoch - 2 * hour);
    const untouched = [
      "unrelated",
      "install-short",
      `${install(3)}.previous`,
      `install-${"A".repeat(24)}`,
    ];
    await Promise.all(untouched.map(async (name) => attempt(box.home, name)));
    await symlink("unrelated", join(box.home, install(4)));
    await writeFile(join(box.home, install(5)), "not a directory");
    await expect(pruneSupersededInstalls(box.home, [], epoch)).resolves.toBe(1);
    await expect(lstat(old)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(malformed, "installed.json"), "utf8")).resolves.toBe("not json");
    await expect(readlink(join(box.home, install(4)))).resolves.toBe("unrelated");
    await expect(readFile(join(box.home, install(5)), "utf8")).resolves.toBe("not a directory");
    await expect(readdir(box.home)).resolves.toStrictEqual(
      [...untouched, basename(bad), install(4), install(5)].toSorted(),
    );
    await expect(pruneSupersededInstalls(join(box.home, "absent"), [], epoch)).resolves.toBe(0);
  });

  test("retains the union of caller, saved setup and cache paths while removing two superseded installs", async () => {
    const box = await sandbox();
    const current = join(box.root, "external", "current", "bin/pi-gateway");
    const cached = join(box.root, "external", "cached", "bin/pi-gateway");
    const caller = await attempt(box.home, install(1));
    const currentRoot = await nixAttempt(box.home, install(2), current);
    const cachedRoot = await nixAttempt(box.home, install(3, "repair-install"), cached);
    await nixAttempt(box.home, install(4, "repair-install"), `${current}-previous`);
    const oldNative = await attempt(box.home, install(5));
    await fsSeedNative(oldNative);
    await savedSetup(box.home, current);
    await writeFile(
      join(box.home, "installed.json"),
      JSON.stringify({ executable: cached, sha256: hash }),
    );
    await expect(
      pruneSupersededInstalls(box.home, [join(caller, "unmarked/subdir/bin")], epoch),
    ).resolves.toBe(2);
    await expect(readdir(box.home)).resolves.toStrictEqual(
      [
        install(1),
        install(2),
        install(3, "repair-install"),
        "installed.json",
        "setup.json",
      ].toSorted(),
    );
    await expect(readlink(currentRoot)).resolves.toBe(join(current, "../.."));
    await expect(readlink(cachedRoot)).resolves.toBe(join(cached, "../.."));
    await expect(lstat(oldNative)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(pruneSupersededInstalls(box.home, [], epoch)).resolves.toBe(1);
    await expect(readdir(box.home)).resolves.toStrictEqual(
      [install(2), install(3, "repair-install"), "installed.json", "setup.json"].toSorted(),
    );
  });

  test.each([
    ["pending.json", "{}"],
    ["prepared.json", "{}"],
    ["repair.json", "{}"],
    ["reset.json", "{}"],
    ["installed.json", "not json"],
    ["setup.json", "{}"],
  ])("does not sweep any install while %s needs attention", async (name, bytes) => {
    const box = await sandbox();
    const old = [install(0), install(1, "repair-install")];
    await Promise.all(old.map(async (entry) => attempt(box.home, entry)));
    await writeFile(join(box.home, name), bytes);
    await expect(pruneSupersededInstalls(box.home, [], epoch)).resolves.toBe(0);
    await expect(readdir(box.home)).resolves.toStrictEqual([...old, name].toSorted());
    await expect(readFile(join(box.home, name), "utf8")).resolves.toBe(bytes);
  });

  test("sweeps only generated old unreferenced directories while no transaction is unfinished", async () => {
    const box = await sandbox();
    await new Hegel(async (tc) => {
      const options = {
        serial: tc.draw(integers({ minValue: 1, maxValue: 65_535 })),
        prefix: tc.draw(sampledFrom(["install", "repair-install"])),
        offset: tc.draw(sampledFrom([-1, 0, 1, 60_000])),
        kind: tc.draw(sampledFrom(retentionKinds)),
        reference: tc.draw(sampledFrom(references)),
        ledger: tc.draw(sampledFrom(ledgers)),
      };
      const dir = await mkdtemp(join(box.home, "sweep-"));
      try {
        const seeded = await seedGeneratedRetention(dir, options);
        await expect(pruneSupersededInstalls(dir, seeded.caller, seeded.now)).resolves.toBe(
          seeded.removed,
        );
        await expect(readdir(dir)).resolves.toStrictEqual(seeded.kept);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    })
      .settings(propertySettings(45))
      .run();
  });

  test("an unreadable root ledger prevents the whole sweep", async () => {
    const box = await sandbox();
    const old = install(1);
    await attempt(box.home, old);
    await symlink("missing", join(box.home, "setup.json"));
    await expect(pruneSupersededInstalls(box.home, [], epoch)).resolves.toBe(0);
    await expect(readdir(box.home)).resolves.toStrictEqual([old, "setup.json"]);
  });
});

async function fsSeedNative(root: string): Promise<void> {
  const payload = join(root, ".gateway-0.1.0-pinned-native-test00");
  await mkdir(payload);
  await writeFile(join(payload, "pi-gateway"), "unreferenced bytes");
  await symlink(basename(payload), join(root, "0.1.0-pinned-native"));
  await stamp(root, epoch - 2 * hour);
}

async function launcher() {
  const box = await sandbox();
  vi.useFakeTimers({ toFake: ["Date"], now: epoch });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const stub = await gatewayStub(box);
  const { paths, setup } = await seedManaged(box, stub.executable);
  const dir = paths.directory;
  return {
    dir,
    launch: async (now = epoch) => {
      vi.setSystemTime(now);
      const before = await readdir(dir);
      await managedLauncher(setup)(Infinity, box.signal);
      await expect(stub.called(1)).resolves.toStrictEqual(["--managed", "--config", paths.gateway]);
      const after = await readdir(dir);
      expect(after.filter((name) => !before.includes(name))).toHaveLength(1);
      return before.filter((name) => name.startsWith("startup-") && after.includes(name));
    },
  };
}

describe("startup log retention", () => {
  test.each([
    [2, 2],
    [19, 19],
    [20, 19],
    [21, 19],
    [35, 19],
  ])("keeps the newest %i-log batch within the 19 existing slots", async (count, kept) => {
    const { dir, launch } = await launcher();
    const files = await Promise.all(
      Array.from({ length: count }, async (_, index) =>
        startup(dir, index, epoch - index * 60_000),
      ),
    );
    const newest = files.toSorted((a, b) => b.mtime - a.mtime);
    await expect(launch()).resolves.toStrictEqual(
      newest
        .slice(0, kept)
        .map(({ name }) => name)
        .toSorted(),
    );
  });

  test.each([
    [-1, 0],
    [0, 0],
    [1, 1],
  ])("applies the 14-day cutoff at offset %i ms to non-newest logs", async (delta, removed) => {
    const { dir, launch } = await launcher();
    const [old, latest] = await Promise.all([startup(dir, 0, epoch), startup(dir, 1, epoch + day)]);
    const kept = await launch(old.mtime + ageLimit + delta);
    expect(kept).toHaveLength(2 - removed);
    expect(kept).toContain(latest.name);
  });

  test("combines age and count without discarding the newest log", async () => {
    const { dir, launch } = await launcher();
    const fresh = await Promise.all(
      Array.from({ length: 21 }, async (_, index) => startup(dir, index, epoch - index * 60_000)),
    );
    const stale = await startup(dir, 21, epoch - 15 * day);
    await expect(launch()).resolves.toStrictEqual(
      fresh
        .slice(0, 19)
        .map(({ name }) => name)
        .toSorted(),
    );
    await expect(lstat(join(dir, stale.name))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("keeps the newest log when even it is ancient and ignores other entry kinds", async () => {
    const { dir, launch } = await launcher();
    const [newest] = await Promise.all([
      startup(dir, 1, epoch - 42 * day),
      startup(dir, 2, epoch - 56 * day),
    ]);
    const other = ["startup-x.log", `${log(5)}.previous`];
    const operator = join(dir, `operator-${log(6)}`);
    await Promise.all(other.map(async (name) => writeFile(join(dir, name), "keep")));
    await writeFile(operator, "operator-owned");
    await utimes(operator, 0, 0);
    await mkdir(join(dir, log(3)));
    await symlink("gateway.json", join(dir, log(4)));
    const gateway = await readFile(join(dir, "gateway.json"), "utf8");
    await expect(launch()).resolves.toStrictEqual(
      [...other, newest.name, log(3), log(4)].toSorted(),
    );
    await expect(readFile(operator, "utf8")).resolves.toBe("operator-owned");
    await expect(readlink(join(dir, log(4)))).resolves.toBe("gateway.json");
    await expect(readFile(join(dir, "gateway.json"), "utf8")).resolves.toBe(gateway);
  });

  test("starts the gateway even when an old log cannot be removed", async () => {
    const { dir, launch } = await launcher();
    const logs = await Promise.all([startup(dir, 1, epoch), startup(dir, 2, epoch - 15 * day)]);
    const remove = vi.spyOn(fs, "rm").mockRejectedValue(new Error("busy"));
    syncBuiltinESMExports();
    try {
      await expect(launch()).resolves.toStrictEqual(logs.map(({ name }) => name));
      expect(remove).toHaveBeenCalledTimes(1);
    } finally {
      remove.mockRestore();
      syncBuiltinESMExports();
    }
  });

  test("launch reserves a slot before opening one new private log", async () => {
    const box = await sandbox();
    vi.useFakeTimers({ toFake: ["Date"], now: epoch });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const stub = await gatewayStub(box);
    const { paths, setup } = await seedManaged(box, stub.executable);
    const originals = await Promise.all(
      Array.from({ length: 20 }, async (_, index) =>
        startup(paths.directory, index, epoch - index * 60_000),
      ),
    );
    await managedLauncher(setup)(epoch + 30_000, box.signal);
    await expect(stub.called(1)).resolves.toStrictEqual(["--managed", "--config", paths.gateway]);
    const names = await readdir(paths.directory);
    const logs = names.filter((name) => name.startsWith("startup-"));
    expect(logs).toHaveLength(20);
    const known = originals.slice(0, 19).map(({ name }) => name);
    const fresh = logs.find((name) => !known.includes(name));
    assert(fresh !== undefined);
    expect(fresh).toMatch(/^startup-[0-9a-f]{24}\.log$/u);
    expect(logs).not.toContain(log(19));
    expect(logs).toStrictEqual(expect.arrayContaining(known));
    const stat = await lstat(join(paths.directory, fresh));
    expect(stat.isFile()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(stat.nlink).toBe(1);
  });
});

const retentionKinds = ["direct", "external", "drifted", "other directory", "file"] as const;
const references = ["none", "caller", "setup", "cache"] as const;
const ledgers = ["none", "pending.json", "prepared.json", "repair.json", "reset.json"] as const;

type RetentionCase = {
  serial: number;
  prefix: string;
  offset: number;
  kind: (typeof retentionKinds)[number];
  reference: (typeof references)[number];
  ledger: (typeof ledgers)[number];
};

async function seedRetentionCandidate(dir: string, { serial, prefix, kind }: RetentionCase) {
  const name = kind === "other directory" ? `unowned-${hex(serial)}` : install(serial, prefix);
  const path = join(dir, name);
  const external = "/not-present/store/bin/pi-gateway";
  if (kind === "external" || kind === "drifted") {
    await nixAttempt(dir, name, kind === "external" ? external : `${external}-previous`);
  } else if (kind === "file") {
    await writeFile(path, "only a regular file");
  } else {
    await attempt(dir, name);
  }
  const modified = await stamp(path, epoch);
  const executable = kind === "direct" ? join(path, "pi-gateway") : external;
  return { name, modified, executable };
}

function expectedDiscardedInstalls(
  options: RetentionCase,
  name: string,
  sibling: string,
): Array<string> {
  if (options.ledger !== "none") {
    return [];
  }
  const retain = {
    direct: options.reference !== "none",
    external: options.reference !== "none",
    drifted: false,
    "other directory": true,
    file: true,
  };
  return options.offset < 0 || retain[options.kind] ? [sibling] : [sibling, name];
}

async function seedGeneratedRetention(dir: string, options: RetentionCase) {
  const { offset, reference, ledger } = options;
  const { name, modified, executable } = await seedRetentionCandidate(dir, options);
  const now = modified + hour + offset;
  const siblingName = install(0);
  await attempt(dir, siblingName);
  if (reference === "setup") {
    await savedSetup(dir, executable);
  } else if (reference === "cache") {
    await writeFile(join(dir, "installed.json"), JSON.stringify({ executable, sha256: hash }));
  }
  if (ledger !== "none") {
    await writeFile(join(dir, ledger), "{}");
  }
  const discarded = expectedDiscardedInstalls(options, name, siblingName);
  const before = await readdir(dir);
  return {
    now,
    caller: reference === "caller" ? [executable] : [],
    removed: discarded.length,
    kept: before.filter((entry) => !discarded.includes(entry)).toSorted(),
  };
}
