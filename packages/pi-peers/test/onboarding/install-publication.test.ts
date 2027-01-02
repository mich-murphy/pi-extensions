import assert from "node:assert/strict";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  rename,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import type { acquireGateway, AcquisitionSeams } from "../../onboarding/acquire.js";
import { executableDigest } from "../../onboarding/backend.js";
import { pruneSupersededInstalls } from "../../onboarding/installs.js";
import {
  caps,
  checksum,
  clock,
  fixture,
  host,
  json,
  manifestUrl,
  maximumProgram,
  nix,
  probe,
  revision,
  version,
} from "./install-support.js";
import type { Fixture } from "./install-support.js";

describe.runIf(host !== undefined)("pinned acquisition", () => {
  test("flushes exclusively staged private files and their directory before publishing the relative link", async () => {
    const f = await fixture();
    const syncs: Array<string> = [];
    const syncObservations: Array<[string, number]> = [];
    const writes = vi.fn<typeof writeFile>(writeFile);
    f.seams.fs.writeFile = writes;
    const link = vi.fn<typeof symlink>(symlink);
    f.seams.fs.symlink = async (name, destination) => {
      assert(typeof name === "string");
      expect(destination).toBe(f.destination);
      const dir = join(f.installRoot, name);
      expect(f.exec).toHaveBeenCalledExactlyOnceWith(
        join(dir, "pi-gateway"),
        ["--version", "--json"],
        expect.any(AbortSignal),
      );
      const payloadSync = syncs.slice(0, -1).toSorted();
      expect(payloadSync).toStrictEqual(
        ["installed.json", "manifest.json", "pi-gateway"].map((file) => join(dir, file)).toSorted(),
      );
      expect(syncs.at(-1)).toBe(dir);
      await link(name, destination);
    };
    f.seams.fs.open = openObserved((file, flags, handle) => {
      expect(flags & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        syncs.push(file);
        syncObservations.push([file, link.mock.calls.length]);
      };
    });
    const result = await f.run();
    const payload = dirname(result.executable);
    const target = await readlink(f.destination);
    expect(target.startsWith(f.payloadPrefix)).toBe(true);
    expect(target.slice(f.payloadPrefix.length)).toMatch(/^[a-zA-Z0-9]{6}$/u);
    expect(payload).toBe(join(f.installRoot, target));
    expect(result).toMatchObject({
      executable: join(payload, "pi-gateway"),
      ownedPaths: [f.destination, payload],
      version,
      sourceRevision: revision,
      recoveryEffects: [],
    });
    expect(f.progress.mock.calls.map(([message]) => message)).toStrictEqual([
      expect.stringMatching(/preparing.*private/iu),
      expect.stringMatching(/downloading.*authenticating/iu),
    ]);
    await expect(executableDigest(result.executable)).resolves.toBe(checksum(f.data.binary));
    expect(syncObservations.at(-1)).toStrictEqual([f.installRoot, 1]);
    const layout = [
      ["pi-gateway", 0o500],
      ["manifest.json", 0o400],
      ["installed.json", 0o400],
    ] as const;
    expect(writes.mock.calls.map(([file, , flags]) => [file, flags])).toStrictEqual(
      layout.map(([file, mode]) => [join(payload, file), { flag: "wx", mode }]),
    );
    await Promise.all(
      layout.map(async ([file, mode]) => {
        const stat = await lstat(join(payload, file));
        expect(stat.isFile()).toBe(true);
        expect(stat.mode & 0o777).toBe(mode);
        expect(stat.uid).toBe(process.getuid?.());
      }),
    );
    await expect(fileMode(payload)).resolves.toBe(0o700);
    await expect(fileMode(f.installRoot)).resolves.toBe(0o700);
    await expect(fileMode(dirname(f.installRoot))).resolves.toBe(0o700);
    expect(JSON.parse(await readFile(join(payload, "installed.json"), "utf8"))).toStrictEqual({
      version,
      sourceRevision: revision,
      executable: result.executable,
    });
    expect(f.fetcher.mock.calls.map(([url]) => url)).toStrictEqual([
      manifestUrl,
      f.data.archiveUrl,
    ]);
    expect(f.seams.fs.rename).not.toHaveBeenCalled();
  });

  test("keeps fresh acquisitions through the grace period and retains only the named native and Nix paths afterward", async () => {
    const f = await fixture();
    const outer = join(f.box.home, "attempts");
    const currentNativeRoot = join(outer, `install-${"a".repeat(24)}`);
    const oldNativeRoot = join(outer, `repair-install-${"b".repeat(24)}`);
    const currentNixRoot = join(outer, `repair-install-${"c".repeat(24)}`);
    const oldNixRoot = join(outer, `install-${"d".repeat(24)}`);
    const currentNative = await f.run({ installRoot: currentNativeRoot });
    await f.run({ installRoot: oldNativeRoot });
    const currentStore = "/nix/store/current-pi-gateway";
    await buildWithStoreLink(f, currentNixRoot, currentStore);
    await buildWithStoreLink(f, oldNixRoot, "/nix/store/old-pi-gateway");
    const all = [currentNativeRoot, oldNativeRoot, currentNixRoot, oldNixRoot];
    const ages = await Promise.all(
      all.map(async (path) => {
        await utimes(path, clock / 1000, clock / 1000);
        const entry = await lstat(path);
        return entry.mtimeMs;
      }),
    );
    const kept = [currentNative.executable, join(currentStore, "bin/pi-gateway")];
    await expect(pruneSupersededInstalls(outer, kept, Math.min(...ages) + 3_599_999)).resolves.toBe(
      0,
    );
    await expect(readdir(outer)).resolves.toStrictEqual(
      all.map((path) => basename(path)).toSorted(),
    );
    await expect(pruneSupersededInstalls(outer, kept, Math.max(...ages) + 3_600_000)).resolves.toBe(
      2,
    );
    await expect(readdir(outer)).resolves.toStrictEqual(
      [basename(currentNativeRoot), basename(currentNixRoot)].toSorted(),
    );
    await expect(readFile(currentNative.executable)).resolves.toStrictEqual(f.data.binary);
    const [attempt] = await readdir(currentNixRoot);
    assert(attempt !== undefined);
    await expect(readlink(join(currentNixRoot, attempt, "result"))).resolves.toBe(currentStore);
  });

  test.each(["pi-gateway", "installed.json", "manifest.json"])(
    "refuses to follow a symlink replacing the saved %s",
    async (name) => {
      const f = await fixture();
      const result = await f.run();
      const file = join(dirname(result.executable), name);
      const target = join(f.box.home, "foreign-file");
      const bytes = await readFile(file);
      await rename(file, target);
      await symlink(target, file);
      const original = await lstat(target);
      f.exec.mockClear();
      f.fetcher.mockClear();
      await expect(f.run()).rejects.toMatchObject({ code: "ELOOP" });
      expect(f.exec).not.toHaveBeenCalled();
      expect(f.fetcher).not.toHaveBeenCalled();
      await expect(readFile(target)).resolves.toStrictEqual(bytes);
      await expect(lstat(target)).resolves.toMatchObject({
        ino: original.ino,
        mode: original.mode,
      });
      await expect(readlink(file)).resolves.toBe(target);
    },
  );

  test.each(["legacy directory", "relative publication link"])(
    "reuses an authenticated %s in place and probes on every call",
    async (layout) => {
      const f = await fixture();
      const { executable, ownedPaths } = await seedLayout(f, layout);
      const prior = await lstat(executable);
      f.progress.mockClear();
      const first = await f.run();
      expect(f.progress.mock.calls.map(([message]) => message)).toStrictEqual([
        expect.stringMatching(/preparing.*private/iu),
        expect.stringMatching(/reauthenticating.*existing/iu),
      ]);
      await expect(f.run()).resolves.toStrictEqual(first);
      expect(first).toMatchObject({ executable, ownedPaths });
      await expect(lstat(executable)).resolves.toMatchObject({ ino: prior.ino });
      await expect(readdir(f.installRoot)).resolves.toStrictEqual(
        ownedPaths.map((file) => basename(file)).toSorted(),
      );
      expect(f.fetcher).not.toHaveBeenCalled();
      expect(f.exec.mock.calls.map(([file, args]) => [file, args])).toStrictEqual([
        [executable, ["--version", "--json"]],
        [executable, ["--version", "--json"]],
      ]);
    },
  );

  test.each([
    ["short corrupt program", "pi-gateway", "corrupt", "does not match the release checksum"],
    ["same-size changed program", "pi-gateway", 104, "does not match the release checksum"],
    ["oversize marker", "installed.json", 16_385, "not a private regular file"],
    ["oversize manifest", "manifest.json", 65_537, "not a private regular file"],
    ["oversize program", "pi-gateway", maximumProgram + 1, "not a private regular file"],
    [
      "changed manifest",
      "manifest.json",
      "not the manifest",
      "does not match the trusted checksum",
    ],
    [
      "wrong executable record",
      "installed.json",
      "alias",
      "The recorded gateway path does not match; it was not run",
    ],
  ] as const)(
    "refuses a saved installation with %s without deleting or repairing it",
    async (_name, name, damage, reason) => {
      const f = await fixture();
      const { executable } = await f.run();
      const file = join(dirname(executable), name);
      await chmod(file, 0o600);
      await damageSaved(file, damage, f.destination);
      const before = await lstat(file);
      f.fetcher.mockClear();
      f.exec.mockClear();
      await expect(f.run()).rejects.toThrow(reason);
      expect(f.fetcher).not.toHaveBeenCalled();
      expect(f.exec).not.toHaveBeenCalled();
      await expect(lstat(file)).resolves.toMatchObject({
        ino: before.ino,
        mode: before.mode,
        size: before.size,
        mtimeMs: before.mtimeMs,
      });
      const bytes = await readDamaged(file, damage);
      expect(bytes).toBe(expectedDamage(damage, f.destination));
      await expect(readlink(f.destination)).resolves.toBe(basename(dirname(executable)));
    },
  );

  test.each([
    ["revision", { sourceRevision: "b".repeat(40) }, /does not match its record/iu],
    ["version", { version: "99.0.0" }, /does not match its record/iu],
    ["executable type", { executable: ["pi-gateway"] }, /invalid completion marker/iu],
  ] as const)("does not run an install with a wrong marker %s", async (_kind, change, message) => {
    const f = await fixture();
    const { executable } = await seedLayout(f, "legacy directory");
    const marker = join(dirname(executable), "installed.json");
    const bytes = json({ version, sourceRevision: revision, executable, ...change });
    await chmod(marker, 0o600);
    await writeFile(marker, bytes);
    await expect(f.run()).rejects.toThrow(message);
    expect(f.exec).not.toHaveBeenCalled();
    expect(f.fetcher).not.toHaveBeenCalled();
    await expect(readFile(marker)).resolves.toStrictEqual(bytes);
  });

  test.each([
    ["is not a file", { isFile: () => false }, /not a private regular file/iu],
    ["belongs to another user", { uid: -1 }, /not a private regular file/iu],
    ["grew during read", { size: undefined }, /changed while it was checked/iu],
  ] as const)("keeps and closes a saved marker that %s", async (_kind, fields, message) => {
    const f = await fixture();
    const { executable } = await seedLayout(f, "legacy directory");
    const marker = join(dirname(executable), "installed.json");
    const original = await readFile(marker);
    const closed = vi.fn<() => void>();
    f.seams.fs.open = openObserved((file, _flags, handle) => {
      expect(file).toBe(marker);
      observeClose(handle, closed);
      overrideHandleStat(handle, fields);
    });
    await expect(f.run()).rejects.toThrow(message);
    expect(closed).toHaveBeenCalledOnce();
    expect(f.exec).not.toHaveBeenCalled();
    expect(f.fetcher).not.toHaveBeenCalled();
    await expect(readFile(marker)).resolves.toStrictEqual(original);
  });

  test("closes all files checked while reusing a saved installation", async () => {
    const f = await fixture();
    await seedLayout(f, "legacy directory");
    const closed = vi.fn<(file: string) => void>();
    f.seams.fs.open = openObserved((file, _flags, handle) => {
      observeClose(handle, () => {
        closed(basename(file));
      });
    });
    await f.run();
    expect(closed.mock.calls.flat()).toStrictEqual([
      "installed.json",
      "manifest.json",
      "pi-gateway",
    ]);
  });

  test("requires the recorded program length even when the bytes match the pinned digest", async () => {
    const f = await fixture({ record: { binarySize: 105 } });
    const { executable } = await seedLayout(f, "legacy directory");
    await expect(f.run()).rejects.toThrow(/does not match the release checksum/iu);
    expect(f.exec).not.toHaveBeenCalled();
    expect(f.fetcher).not.toHaveBeenCalled();
    await expect(readFile(executable)).resolves.toStrictEqual(f.data.binary);
  });

  test("cancellation during reauthentication prevents running saved bytes", async () => {
    const f = await fixture();
    const { executable } = await seedLayout(f, "legacy directory");
    const abort = new AbortController();
    const reason = new Error("stopped during reauthentication");
    f.seams.fs.open = openObserved((file) => {
      abortBeforeRunningSavedProgram(file, executable, abort, reason);
    });
    await expect(f.run({}, abort.signal)).rejects.toBe(reason);
    expect(f.exec).not.toHaveBeenCalled();
    expect(f.fetcher).not.toHaveBeenCalled();
    await expect(readFile(executable)).resolves.toStrictEqual(f.data.binary);
  });

  test.each(["!aaaaaa", "aaaaaa!", "zzzzz", "zzzzz_"])(
    "rejects a saved publication with a noncanonical attempt suffix %s",
    async (suffix) => {
      const f = await fixture();
      await mkdir(f.installRoot, { recursive: true, mode: 0o700 });
      const target = `${f.payloadPrefix}${suffix}`;
      await mkdir(join(f.installRoot, target), { mode: 0o700 });
      await symlink(target, f.destination);
      await expect(f.run()).rejects.toThrow(/points somewhere unexpected/iu);
      await expect(readlink(f.destination)).resolves.toBe(target);
      expect(f.fetcher).not.toHaveBeenCalled();
      expect(f.exec).not.toHaveBeenCalled();
    },
  );

  test("preserves the missing-payload diagnostic", async () => {
    const f = await fixture();
    await mkdir(f.installRoot, { recursive: true, mode: 0o700 });
    const target = `${f.payloadPrefix}zzzzzz`;
    await symlink(target, f.destination);
    await expect(f.run()).rejects.toMatchObject({
      message: expect.stringMatching(/lost its gateway files/iu) as unknown,
      cause: expect.objectContaining({
        code: "ENOENT",
        path: join(f.installRoot, target),
      }) as unknown,
    });
    await expect(readlink(f.destination)).resolves.toBe(target);
  });

  test("refuses a regular file at the legacy install location before opening a marker", async () => {
    const f = await fixture();
    await mkdir(f.installRoot, { recursive: true, mode: 0o700 });
    await writeFile(f.destination, "not an install", { mode: 0o600 });
    await expect(f.run()).rejects.toThrow(/not a private folder you own/iu);
    await expect(readFile(f.destination, "utf8")).resolves.toBe("not an install");
    expect(f.exec).not.toHaveBeenCalled();
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  test("refuses an otherwise complete saved directory owned by another user", async () => {
    const f = await fixture();
    await seedLayout(f, "legacy directory");
    setForeignDestinationOwner(f);
    await expect(f.run()).rejects.toThrow(/not a private folder you own/iu);
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.exec).not.toHaveBeenCalled();
  });

  test("refuses saved bytes that no longer provide the reviewed capabilities", async () => {
    const f = await fixture();
    const publication = await f.run();
    f.exec.mockClear().mockResolvedValueOnce(JSON.stringify({ ...probe, capabilities: [caps[0]] }));
    f.fetcher.mockClear();
    await expect(f.run()).rejects.toThrow("capability mismatch");
    expect(f.exec).toHaveBeenCalledExactlyOnceWith(
      publication.executable,
      ["--version", "--json"],
      expect.any(AbortSignal),
    );
    expect(f.fetcher).not.toHaveBeenCalled();
    await expect(readFile(publication.executable)).resolves.toStrictEqual(f.data.binary);
    await expect(readlink(f.destination)).resolves.toBe(basename(dirname(publication.executable)));
  });

  test.each([
    "arbitrary link",
    "traversing link",
    "valid-name dangling link",
    "linked payload",
    "group-readable payload",
  ])("leaves a saved %s unchanged and does not probe it", async (kind) => {
    const f = await fixture();
    await mkdir(f.installRoot, { recursive: true, mode: 0o700 });
    const { survivor, target } = await seedBadLayout(f, kind);
    const before = await lstat(f.destination);
    const contents = await readdir(f.installRoot);
    const modes = await Promise.all(
      contents.map(async (entry) => lstat(join(f.installRoot, entry))),
    );
    await expect(f.run()).rejects.toThrow("The existing gateway install");
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.exec).not.toHaveBeenCalled();
    await expect(readlink(f.destination)).resolves.toBe(target);
    await expect(lstat(f.destination)).resolves.toMatchObject({
      ino: before.ino,
      mode: before.mode,
    });
    await expect(readdir(f.installRoot)).resolves.toStrictEqual(contents);
    await Promise.all(
      contents.map(async (entry, index) => {
        const previous = modes[index];
        assert(previous);
        await expect(lstat(join(f.installRoot, entry))).resolves.toMatchObject({
          ino: previous.ino,
          mode: previous.mode,
        });
      }),
    );
    await expect(readFile(join(survivor, "untouched"), "utf8")).resolves.toBe("kept");
  });

  test.each(["symlink", "regular file"] as const)(
    "preserves a competing %s and cleans only its own attempt",
    async (kind) => {
      const f = await fixture();
      const before = Promise.withResolvers<Awaited<ReturnType<typeof lstat>>>();
      f.seams.fs.symlink = async (name, destination) => {
        await publishForeignEntry(kind, destination);
        before.resolve(await lstat(destination));
        await symlink(name, destination);
      };
      await expect(f.run()).rejects.toMatchObject({
        message: expect.stringContaining("Another gateway install has the same name") as unknown,
        cause: expect.objectContaining({
          message: expect.stringContaining("The existing gateway install") as unknown,
        }) as unknown,
      });
      await expect(f.run()).rejects.toThrow("The existing gateway install");
      const stat = await before.promise;
      await expect(lstat(f.destination)).resolves.toMatchObject({
        ino: stat.ino,
        mode: stat.mode,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      });
      await expect(readForeignEntry(kind, f.destination)).resolves.toBe(foreignContents[kind]);
      await expect(readdir(f.installRoot)).resolves.toStrictEqual([basename(f.destination)]);
      expect(f.fetcher).toHaveBeenCalledTimes(2);
      expect(f.exec).toHaveBeenCalledTimes(1);
      expect(f.seams.fs.rename).not.toHaveBeenCalled();
    },
  );

  test.each([false, true])(
    "two concurrent writers only adopt an authenticated winner (tampered=%s)",
    async (tampered) => {
      const f = await fixture();
      const first = arrangePublicationRace(f, tampered);
      const winner = f.run();
      await first.promise;
      const loser = f.run();
      const settled = await Promise.allSettled([winner, loser]);
      const [won, lost] = settled;
      assert(won.status === "fulfilled");
      expect(raceOutcome(lost, tampered)).toStrictEqual(racingResult(won.value, tampered));
      await expect(readFile(won.value.executable)).resolves.toStrictEqual(
        raceBytes(f.data.binary, tampered),
      );
      await expect(readdir(f.installRoot)).resolves.toStrictEqual(
        won.value.ownedPaths.map((file) => basename(file)).toSorted(),
      );
      expect(f.fetcher).toHaveBeenCalledTimes(4);
      expect(f.exec).toHaveBeenCalledTimes(raceProbeCount(tampered));
      expect(f.seams.fs.rename).not.toHaveBeenCalled();
    },
  );

  test("adopts the authenticated winner even if the losing attempt disappeared", async () => {
    const f = await fixture();
    const first = arrangePublicationRace(f, false, true);
    const winner = f.run();
    await first.promise;
    const loser = f.run();
    const [installed, adopted] = await Promise.all([winner, loser]);
    expect(adopted).toStrictEqual(installed);
    expect(f.exec).toHaveBeenCalledTimes(3);
    await expect(readFile(installed.executable)).resolves.toStrictEqual(f.data.binary);
    await expect(readdir(f.installRoot)).resolves.toStrictEqual(
      installed.ownedPaths.map((file) => basename(file)).toSorted(),
    );
  });

  test("does not publish a staging directory whose name cannot be reauthenticated", async () => {
    const f = await fixture();
    f.seams.fs.mkdtemp = new Proxy(f.seams.fs.mkdtemp, {
      apply: async () => {
        const name = join(f.installRoot, "invalid-stage");
        await mkdir(name, { mode: 0o700 });
        return name;
      },
    });
    const link = vi.fn<typeof symlink>(symlink);
    f.seams.fs.symlink = link;
    await expect(f.run()).rejects.toThrow(/staging folder has an unexpected name/iu);
    expect(link).not.toHaveBeenCalled();
    await f.rejectedAttempt(2, 1);
  });

  test.each([
    ["not a directory", { isDirectory: () => false }],
    ["group readable", { mode: constants.S_IFDIR | 0o750 }],
    ["wrong owner", { uid: -1 }],
  ] as const)("does not publish when the staging directory is %s", async (_kind, fields) => {
    const f = await fixture();
    const link = vi.fn<typeof symlink>(symlink);
    f.seams.fs.symlink = link;
    f.seams.fs.open = openObserved((file, _flags, handle) => {
      overrideStagingStat(file, handle, f.payloadPrefix, fields);
    });
    await expect(f.run()).rejects.toThrow(/staged gateway directory has the wrong type or owner/iu);
    expect(link).not.toHaveBeenCalled();
    await f.rejectedAttempt(2, 1);
  });

  test("aborting while the staged marker is opened prevents publication", async () => {
    const f = await fixture();
    const abort = new AbortController();
    const reason = new Error("cancel before publication");
    const link = vi.fn<typeof symlink>(symlink);
    f.seams.fs.symlink = link;
    f.seams.fs.open = openObserved(abortOnMarker(abort, reason));
    await expect(f.run({}, abort.signal)).rejects.toBe(reason);
    expect(link).not.toHaveBeenCalled();
    await f.rejectedAttempt(2, 1);
  });

  test("aborting immediately after a successful link still succeeds and reuses it", async () => {
    const f = await fixture();
    const abort = new AbortController();
    f.seams.fs.symlink = async (name, path) => {
      await symlink(name, path);
      abort.abort(new Error("cancel after publication"));
    };
    const installed = await f.run({}, abort.signal);
    expect(abort.signal.aborted).toBe(true);
    await expect(readlink(f.destination)).resolves.toBe(basename(dirname(installed.executable)));
    await expect(f.run()).resolves.toStrictEqual(installed);
    expect(f.fetcher).toHaveBeenCalledTimes(2);
    expect(f.exec).toHaveBeenCalledTimes(2);
  });

  test("cleans up after link permission failure when the destination is demonstrably absent", async () => {
    const f = await fixture();
    const denied = errno("EACCES");
    f.seams.fs.symlink = async () => {
      throw denied;
    };
    await expect(f.run()).rejects.toBe(denied);
    await f.rejectedAttempt(2, 1);
  });

  test.each(["symlink reported failure", "root open failed", "root sync failed"])(
    "retains a committed installation after %s and reuses it without downloading",
    async (kind) => {
      const f = await fixture();
      const message = failAfterPublication(f, kind);
      await expect(f.run()).rejects.toMatchObject({
        message: expect.stringContaining(message) as unknown,
        cause: expect.objectContaining({ code: "EIO" }) as unknown,
      });
      const target = await readlink(f.destination);
      const payload = join(f.installRoot, target);
      await expect(readdir(f.installRoot)).resolves.toStrictEqual(
        [target, basename(f.destination)].toSorted(),
      );
      await expect(readFile(join(payload, "pi-gateway"))).resolves.toStrictEqual(f.data.binary);
      await expect(f.run()).resolves.toMatchObject({
        ownedPaths: [f.destination, payload],
        executable: join(payload, "pi-gateway"),
      });
      expect(f.fetcher).toHaveBeenCalledTimes(2);
      expect(f.exec).toHaveBeenCalledTimes(2);
    },
  );

  test("keeps an unconfirmed attempt if its root was moved and replaced by a regular file", async () => {
    const f = await fixture();
    const moved = `${f.installRoot}-moved`;
    f.seams.fs.symlink = async () => {
      await rename(f.installRoot, moved);
      await writeFile(f.installRoot, "owned sentinel", { flag: "wx", mode: 0o600 });
      throw errno("EIO");
    };
    await expect(f.run()).rejects.toMatchObject({
      message: expect.stringContaining("could not be confirmed; it was kept") as unknown,
      cause: expect.objectContaining({ code: "ENOTDIR" }) as unknown,
      errors: [
        expect.objectContaining({ code: "EIO" }),
        expect.objectContaining({ code: "ENOTDIR" }),
      ],
    });
    await expect(readFile(f.installRoot, "utf8")).resolves.toBe("owned sentinel");
    const [payload] = await readdir(moved);
    assert(payload !== undefined);
    const retained = join(moved, payload);
    await expect(readdir(moved)).resolves.toStrictEqual([payload]);
    await expect(readdir(retained)).resolves.toStrictEqual([
      "installed.json",
      "manifest.json",
      "pi-gateway",
    ]);
    await expect(readFile(join(retained, "pi-gateway"))).resolves.toStrictEqual(f.data.binary);
    await expect(readFile(join(retained, "manifest.json"))).resolves.toStrictEqual(f.data.bytes);
    expect(JSON.parse(await readFile(join(retained, "installed.json"), "utf8"))).toStrictEqual({
      executable: join(f.installRoot, payload, "pi-gateway"),
      version,
      sourceRevision: revision,
    });
    expect(f.fetcher).toHaveBeenCalledTimes(2);
    expect(f.exec).toHaveBeenCalledTimes(1);
  });
});

const errno = (code: string) => Object.assign(new Error(code), { code });

const openObserved =
  (
    observe: (filename: string, flags: number, handle: FileHandle) => void,
  ): AcquisitionSeams["fs"]["open"] =>
  async (filename, flags, mode) => {
    assert(typeof filename === "string" && typeof flags === "number");
    const handle = await open(filename, flags, mode);
    observe(filename, flags, handle);
    return handle;
  };

async function fileMode(path: string): Promise<number> {
  const entry = await lstat(path);
  return entry.mode & 0o777;
}

async function seedLayout(f: Fixture, layout: string) {
  if (layout === "legacy directory") {
    await mkdir(f.destination, { recursive: true, mode: 0o700 });
    const executable = join(f.destination, "pi-gateway");
    const marker = json({ version, sourceRevision: revision, executable });
    await Promise.all([
      writeFile(executable, f.data.binary, { mode: 0o500 }),
      writeFile(join(f.destination, "manifest.json"), f.data.bytes, { mode: 0o400 }),
      writeFile(
        join(f.destination, "installed.json"),
        Buffer.concat([marker, Buffer.alloc(16_384 - marker.length, 32)]),
        { mode: 0o400 },
      ),
    ]);
    return { executable, ownedPaths: [f.destination] };
  }
  const { executable, ownedPaths } = await f.run();
  f.fetcher.mockClear();
  f.exec.mockClear();
  return { executable, ownedPaths };
}

function expectedDamage(damage: string | number, destination: string): string | number {
  return damage === "alias"
    ? JSON.stringify({
        version,
        sourceRevision: revision,
        executable: join(destination, "pi-gateway"),
      })
    : damage;
}

async function damageSaved(
  file: string,
  damage: string | number,
  destination: string,
): Promise<void> {
  const change = expectedDamage(damage, destination);
  if (typeof change === "number") {
    await truncate(file, 0);
    await truncate(file, change);
  } else {
    await writeFile(file, change);
  }
}

async function readDamaged(file: string, damage: string | number): Promise<string | number> {
  if (typeof damage === "string") {
    return readFile(file, "utf8");
  }
  const entry = await lstat(file);
  return entry.size;
}

async function seedBadLayout(f: Fixture, kind: string) {
  const name = `${f.payloadPrefix}zzzzzz`;
  const payload = join(f.installRoot, name);
  const survivor = join(f.box.home, "survivor");
  await mkdir(survivor, { mode: 0o700 });
  await writeFile(join(survivor, "untouched"), "kept");
  if (kind === "linked payload") {
    await symlink(survivor, payload);
  } else if (kind === "group-readable payload" || kind === "traversing link") {
    await mkdir(payload, { mode: 0o700 });
    await chmod(payload, kind === "group-readable payload" ? 0o750 : 0o700);
  }
  const links = new Map([
    ["arbitrary link", "arbitrary"],
    ["traversing link", `../${basename(f.installRoot)}/${name}`],
  ]);
  const target = links.get(kind) ?? name;
  await symlink(target, f.destination);
  return { survivor, target };
}

const foreignContents = { symlink: "foreign-target", "regular file": "Other saved bytes" };
type ForeignEntry = keyof typeof foreignContents;

async function publishForeignEntry(
  kind: ForeignEntry,
  destination: Parameters<typeof symlink>[1],
): Promise<void> {
  if (kind === "symlink") {
    await symlink(foreignContents[kind], destination);
  } else {
    await writeFile(destination, foreignContents[kind], { mode: 0o640, flag: "wx" });
  }
}

async function readForeignEntry(kind: ForeignEntry, destination: string): Promise<string> {
  return kind === "symlink" ? readlink(destination) : readFile(destination, "utf8");
}

function arrangePublicationRace(f: Fixture, tampered: boolean, removeLoser = false) {
  const arrived = Promise.withResolvers<undefined>();
  const linked = Promise.withResolvers<undefined>();
  const first = Promise.withResolvers<undefined>();
  let publishing = false;
  f.seams.fs.symlink = async (name, destination) => {
    assert(typeof name === "string");
    if (publishing) {
      arrived.resolve(undefined);
      await linked.promise;
      if (removeLoser) {
        await f.seams.fs.rm(join(f.installRoot, name), { recursive: true });
      }
      await symlink(name, destination);
      return;
    }
    publishing = true;
    first.resolve(undefined);
    await arrived.promise;
    await symlink(name, destination);
    if (tampered) {
      const programPath = join(f.installRoot, name, "pi-gateway");
      await chmod(programPath, 0o700);
      await writeFile(programPath, "tampered");
    }
    linked.resolve(undefined);
  };
  return first;
}

type Result = Awaited<ReturnType<typeof acquireGateway>>;
function raceOutcome(loser: PromiseSettledResult<Result>, tampered: boolean) {
  if (tampered && loser.status === "rejected") {
    const reason: unknown = loser.reason;
    assert(reason instanceof Error);
    return { status: loser.status, message: reason.message };
  }
  return loser;
}

function racingResult(winner: Result, tampered: boolean) {
  return tampered
    ? {
        status: "rejected",
        message: "Another gateway install has the same name; nothing was replaced",
      }
    : { status: "fulfilled", value: winner };
}

const raceBytes = (binary: Buffer, tampered: boolean) =>
  tampered ? Buffer.from("tampered") : binary;
const raceProbeCount = (tampered: boolean) => (tampered ? 2 : 3);

function abortOnMarker(abort: AbortController, reason: Error) {
  return (file: string) => {
    if (basename(file) === "installed.json") {
      abort.abort(reason);
    }
  };
}

function failAfterPublication(f: Fixture, kind: string): string {
  const error = errno("EIO");
  if (kind === "symlink reported failure") {
    f.seams.fs.symlink = async (name, path) => {
      await symlink(name, path);
      throw error;
    };
    return "could not be confirmed; it was kept for reuse";
  }
  if (kind === "root open failed") {
    f.seams.fs.open = async (path, flags, mode) => {
      if (path === f.installRoot) {
        throw error;
      }
      return open(path, flags, mode);
    };
  } else {
    f.seams.fs.open = openObserved((file, _flags, handle) => {
      if (file === f.installRoot) {
        handle.sync = async () => {
          throw error;
        };
      }
    });
  }
  return "not confirmed on disk; it was kept for reuse";
}

async function buildWithStoreLink(f: Fixture, installRoot: string, store: string): Promise<void> {
  f.seams.fs.realpath = async () => join(store, "bin/pi-gateway");
  f.exec
    .mockImplementationOnce(async (_file, args) => {
      const link = args[5];
      assert(link !== undefined);
      await symlink(store, link);
      return "";
    })
    .mockResolvedValueOnce(JSON.stringify({ ...probe, version: nix.version }));
  await f.build({ installRoot, nixExecutable: "/usr/bin/nix" });
}

function observeClose(handle: FileHandle, closed: () => void) {
  const close = handle.close.bind(handle);
  onTestFinished(close);
  handle.close = async () => {
    await close();
    closed();
  };
}

function overrideHandleStat(
  handle: FileHandle,
  fields: {
    uid?: number;
    mode?: number;
    size?: undefined;
    isFile?: () => boolean;
    isDirectory?: () => boolean;
  },
) {
  handle.stat = new Proxy(handle.stat.bind(handle), {
    apply: async (inspect, _this, args: Parameters<FileHandle["stat"]>) => {
      const entry = await inspect(...args);
      return Object.assign(entry, "size" in fields ? { size: Number(entry.size) - 1 } : fields);
    },
  });
}

function overrideStagingStat(
  file: string,
  handle: FileHandle,
  prefix: string,
  fields: Parameters<typeof overrideHandleStat>[1],
) {
  if (basename(file).startsWith(prefix)) {
    overrideHandleStat(handle, fields);
  }
}

function abortBeforeRunningSavedProgram(
  file: string,
  executable: string,
  abort: AbortController,
  reason: Error,
) {
  if (file === executable) {
    abort.abort(reason);
  }
}

function setForeignDestinationOwner(f: Fixture) {
  f.seams.fs.lstat = new Proxy(lstat, {
    apply: async (inspect, _this, args: Parameters<typeof lstat>) => {
      const stat = await inspect(...args);
      return args[0] === f.destination ? Object.assign(stat, { uid: -1 }) : stat;
    },
  });
}
