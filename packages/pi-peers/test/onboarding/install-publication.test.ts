import assert from "node:assert/strict";
import { constants } from "node:fs";
import type { Stats } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  rename,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { executableDigest } from "../../onboarding/backend.js";
import { pruneSupersededInstalls } from "../../onboarding/installs.js";
import {
  checksum,
  clock,
  fixture,
  host,
  manifestUrl,
  nix,
  probe,
  revision,
  version,
} from "./install-support.js";
import type { Fixture } from "./install-support.js";

const rootInterruptions = [
  "abort during root sync",
  "root open failure",
  "root sync failure",
] as const;

describe.runIf(host !== undefined)("pinned acquisition", () => {
  test("returns only after flushing exclusive private files and their directories", async () => {
    const f = await fixture();
    const syncs: Array<string> = [];
    const closes: Array<string> = [];
    const writes = vi.fn<typeof writeFile>(writeFile);
    f.seams.fs.writeFile = writes;
    observeOpen(f, (file, handle) => {
      expect(f.exec).toHaveBeenCalledOnce();
      const sync = handle.sync.bind(handle);
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        closes.push(file);
      };
      handle.sync = async () => {
        await sync();
        syncs.push(file);
      };
    });
    const result = await f.run();
    const payload = dirname(result.executable);
    expect(dirname(payload)).toBe(f.installRoot);
    expect(basename(payload).slice(f.payloadPrefix.length)).toMatch(/^[A-Za-z0-9]{6}$/u);
    expect(basename(payload).startsWith(f.payloadPrefix)).toBe(true);
    expect(result).toStrictEqual({
      executable: join(payload, "pi-gateway"),
      ownedPaths: [payload],
      version,
      sourceRevision: revision,
      recoveryEffects: [],
    });
    expect(f.exec).toHaveBeenCalledExactlyOnceWith(
      result.executable,
      ["--version", "--json"],
      expect.any(AbortSignal),
    );
    expect(closes).toStrictEqual(syncs);
    expect(syncs.slice(0, 2).toSorted()).toStrictEqual([
      join(payload, "manifest.json"),
      result.executable,
    ]);
    expect(syncs.slice(2)).toStrictEqual([payload, f.installRoot]);
    const layout = [
      ["pi-gateway", 0o500],
      ["manifest.json", 0o400],
    ] as const;
    expect(writes.mock.calls.map(([file, , flags]) => [file, flags])).toStrictEqual(
      layout.map(([file, mode]) => [join(payload, file), { flag: "wx", mode }]),
    );
    for (const [file, mode] of layout) {
      const stat = await lstat(join(payload, file));
      expect(stat.isFile()).toBe(true);
      expect(stat.mode & 0o777).toBe(mode);
      expect(stat.uid).toBe(process.getuid?.());
    }
    for (const path of [payload, f.installRoot, dirname(f.installRoot)]) {
      const stat = await lstat(path);
      expect(stat.isDirectory()).toBe(true);
      expect(stat.mode & 0o777).toBe(0o700);
    }
    expect(f.progress.mock.calls.map(([message]) => message)).toStrictEqual([
      expect.stringMatching(/preparing.*private/iu),
      expect.stringMatching(/downloading.*authenticating/iu),
    ]);
    await expect(readdir(f.installRoot)).resolves.toStrictEqual([basename(payload)]);
    const files = await readdir(payload);
    expect(files.toSorted()).toStrictEqual(["manifest.json", "pi-gateway"]);
    await expect(readFile(join(payload, "manifest.json"))).resolves.toStrictEqual(f.data.bytes);
    await expect(executableDigest(result.executable)).resolves.toBe(checksum(f.data.binary));
    expect(f.fetcher.mock.calls.map(([url]) => url)).toStrictEqual([
      manifestUrl,
      f.data.archiveUrl,
    ]);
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

  test.each(["symlink", "regular file"] as const)(
    "leaves a legacy publication path that is a %s unread and unchanged",
    async (kind) => {
      const f = await fixture();
      const legacyPath = join(f.installRoot, `${version}-${revision}-native`);
      const target = join(f.box.home, "outside");
      await mkdir(target, { mode: 0o700 });
      await mkdir(f.installRoot, { mode: 0o700, recursive: true });
      const sentinel = join(target, "pi-gateway");
      await writeFile(sentinel, "sentinel", { mode: 0o500 });
      const { readBack, text } = await seedLegacyEntry(kind, legacyPath, target);
      const original = await lstat(legacyPath);
      const visited: Array<Parameters<typeof lstat>[0]> = [];
      f.seams.fs.lstat = new Proxy(f.seams.fs.lstat, {
        apply: async (inspect, _this, args: Parameters<typeof lstat>) => {
          visited.push(args[0]);
          return inspect(...args);
        },
      });
      const installed = await f.run();
      expect(visited).not.toContain(legacyPath);
      expect(f.exec.mock.calls.map(([file]) => file)).toStrictEqual([installed.executable]);
      await expect(readFile(installed.executable)).resolves.toStrictEqual(f.data.binary);
      await expect(lstat(legacyPath)).resolves.toMatchObject({
        ino: original.ino,
        mode: original.mode,
      });
      await expect(readBack()).resolves.toBe(text);
      await expect(readFile(sentinel, "utf8")).resolves.toBe("sentinel");
    },
  );

  test("concurrent acquisitions in an existing root return distinct verified payloads", async () => {
    const f = await fixture();
    await mkdir(f.installRoot, { mode: 0o700, recursive: true });
    waitForBothManifestRequests(f);
    const results = await Promise.all([f.run(), f.run()]);
    const programs = results.map(({ executable }) => executable);
    expect(new Set(programs).size).toBe(2);
    expect(f.exec.mock.calls.map(([file]) => file).toSorted()).toStrictEqual(programs.toSorted());
    expect(f.fetcher.mock.calls.map(([url]) => url)).toStrictEqual([
      manifestUrl,
      manifestUrl,
      f.data.archiveUrl,
      f.data.archiveUrl,
    ]);
    await expect(
      readdir(f.installRoot).then((entries) => entries.toSorted()),
    ).resolves.toStrictEqual(programs.map((file) => basename(dirname(file))).toSorted());
    for (const { executable, ownedPaths } of results) {
      expect(ownedPaths).toStrictEqual([dirname(executable)]);
      await expect(readFile(executable)).resolves.toStrictEqual(f.data.binary);
    }
  });

  test.each([
    ["not a directory", { isDirectory: () => false }],
    ["group readable", { mode: constants.S_IFDIR | 0o750 }],
    ["wrong owner", { uid: -1 }],
  ] as const)("refuses to return a staging directory that is %s", async (_kind, fields) => {
    const f = await fixture();
    observeOpen(f, (file, handle) => {
      overrideStagingStat(file, handle, f.payloadPrefix, fields);
    });
    await expect(f.run()).rejects.toThrow(/staged gateway directory has the wrong type or owner/iu);
    await f.rejectedAttempt(2, 1);
  });

  test("aborting while opening the staged manifest closes it and does not finish the attempt", async () => {
    const f = await fixture();
    const abort = new AbortController();
    const reason = new Error("cancel during native flush");
    const closed = vi.fn<() => void>();
    const opened: Array<string> = [];
    observeOpen(f, (file, handle) => {
      opened.push(basename(file));
      abortOnStagedManifest(file, handle, abort, reason, closed);
    });
    await expect(f.run({}, abort.signal)).rejects.toBe(reason);
    expect(closed).toHaveBeenCalledOnce();
    expect(opened).toStrictEqual(["pi-gateway", "manifest.json"]);
    await f.rejectedAttempt(2, 1);
  });

  test.each(rootInterruptions)(
    "%s never returns a new install or cleans a previously returned payload",
    async (kind) => {
      const f = await fixture();
      const first = await f.run();
      f.fetcher.mockClear();
      f.exec.mockClear();
      const abort = new AbortController();
      const reason = new Error(kind);
      interruptRootFlush(f, kind, abort, reason);
      await expect(f.run({}, abort.signal)).rejects.toBe(reason);
      expect(f.exec).toHaveBeenCalledTimes(1);
      expect(f.exec.mock.calls[0]?.[0]).not.toBe(first.executable);
      expect(f.fetcher).toHaveBeenCalledTimes(2);
      await expect(readdir(f.installRoot)).resolves.toStrictEqual([
        basename(dirname(first.executable)),
      ]);
      await expect(readFile(first.executable)).resolves.toStrictEqual(f.data.binary);
    },
  );

  test("refuses to return an attempt whose install root was replaced by a regular file", async () => {
    const f = await fixture();
    const moved = replaceRootDuringFlush(f);
    const unsafeRoot = expect.objectContaining({
      message: expect.stringMatching(
        /staged gateway directory has the wrong type or owner/iu,
      ) as unknown,
    }) as unknown;
    const notDirectory = expect.objectContaining({ code: "ENOTDIR" }) as unknown;
    await expect(f.run()).rejects.toMatchObject({
      cause: notDirectory,
      errors: [unsafeRoot, notDirectory],
    });
    await expect(readFile(f.installRoot, "utf8")).resolves.toBe("owned sentinel");
    const [call] = f.exec.mock.calls;
    assert(call !== undefined);
    const payload = basename(dirname(call[0]));
    await expect(readdir(moved)).resolves.toStrictEqual([payload]);
    const retained = join(moved, payload);
    const files = await readdir(retained);
    expect(files.toSorted()).toStrictEqual(["manifest.json", "pi-gateway"]);
    await expect(readFile(join(retained, "pi-gateway"))).resolves.toStrictEqual(f.data.binary);
    await expect(readFile(join(retained, "manifest.json"))).resolves.toStrictEqual(f.data.bytes);
    expect(f.fetcher).toHaveBeenCalledTimes(2);
    expect(f.exec).toHaveBeenCalledOnce();
  });
});

async function seedLegacyEntry(
  kind: "symlink" | "regular file",
  legacyPath: string,
  target: string,
) {
  if (kind === "symlink") {
    await symlink(target, legacyPath);
    return { readBack: async () => readlink(legacyPath), text: target };
  }
  const text = "not an install";
  await writeFile(legacyPath, text, { flag: "wx", mode: 0o600 });
  return { readBack: async () => readFile(legacyPath, "utf8"), text };
}

function waitForBothManifestRequests(f: Fixture) {
  const bothFetching = Promise.withResolvers<undefined>();
  const fetchRelease = f.fetcher.getMockImplementation();
  assert(fetchRelease);
  f.fetcher.mockImplementation(async (url, init) => {
    if (url === manifestUrl) {
      if (f.fetcher.mock.calls.length === 2) {
        bothFetching.resolve(undefined);
      }
      await bothFetching.promise;
    }
    return fetchRelease(url, init);
  });
}

function overrideStagingStat(
  file: string,
  handle: FileHandle,
  prefix: string,
  fields: Partial<Stats>,
) {
  if (basename(file).startsWith(prefix)) {
    handle.stat = new Proxy(handle.stat.bind(handle), {
      apply: async (inspect, _this, args: Parameters<FileHandle["stat"]>) =>
        Object.assign(await inspect(...args), fields),
    });
  }
}

function abortOnStagedManifest(
  file: string,
  handle: FileHandle,
  abort: AbortController,
  reason: Error,
  closed: () => void,
) {
  if (basename(file) === "manifest.json") {
    const close = handle.close.bind(handle);
    handle.close = async () => {
      await close();
      closed();
    };
    abort.abort(reason);
  }
}

function interruptRootFlush(
  f: Fixture,
  kind: (typeof rootInterruptions)[number],
  abort: AbortController,
  reason: Error,
) {
  if (kind === "root open failure") {
    const originalOpen = f.seams.fs.open;
    f.seams.fs.open = async (file, ...options) => {
      if (file === f.installRoot) {
        throw reason;
      }
      return originalOpen(file, ...options);
    };
    return;
  }
  observeOpen(f, (file, handle) => {
    if (file === f.installRoot) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (kind === "root sync failure") {
          throw reason;
        }
        await sync();
        abort.abort(reason);
      };
    }
  });
}

function replaceRootDuringFlush(f: Fixture): string {
  const moved = `${f.installRoot}-moved`;
  const originalOpen = f.seams.fs.open;
  f.seams.fs.open = async (file, ...options) => {
    if (file === f.installRoot) {
      await rename(f.installRoot, moved);
      await writeFile(f.installRoot, "owned sentinel", { flag: "wx", mode: 0o600 });
    }
    return originalOpen(file, ...options);
  };
  return moved;
}

function observeOpen(f: Fixture, observe: (name: string, handle: FileHandle) => void) {
  f.seams.fs.open = async (name, flags, mode) => {
    assert(typeof name === "string" && typeof flags === "number");
    expect(flags & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
    const handle = await open(name, flags, mode);
    observe(name, handle);
    return handle;
  };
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
