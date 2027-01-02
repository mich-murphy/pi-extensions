import assert from "node:assert/strict";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  stat as followStat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { acquireGateway } from "../../onboarding/acquire.js";
import {
  alternateRevision,
  clock,
  fixture,
  host,
  json,
  manifestUrl,
  maximumArchive,
  nix,
  probe,
} from "./install-support.js";
import type { Fixture, NativeOverrides } from "./install-support.js";

describe.runIf(host !== undefined)("pinned acquisition", () => {
  test.each([
    ["unapproved", { approved: false }],
    ["other target", { target: "unknown" }],
    ["other version", { version: "0.1.1" }],
    ["other revision", { sourceRevision: alternateRevision }],
    ["other digest", { manifestSha256: "b".repeat(64) }],
  ] satisfies Array<[string, NativeOverrides]>)(
    "rejects a plan with %s before touching the filesystem",
    async (_name, update) => {
      const f = await fixture();
      const inspect = vi.fn<(path: string) => void>();
      f.seams.fs.lstat = tracedStat(inspect);
      await expect(f.run(update)).rejects.toThrow(
        "The gateway install plan does not match the trusted release for this computer",
      );
      expect(inspect).not.toHaveBeenCalled();
      await f.unchanged();
    },
  );

  test("trusts neither an absent route nor a different canonical NAR pin", async () => {
    const f = await fixture();
    const mismatch =
      "The gateway install plan does not match the trusted release for this computer";
    const inspect = vi.fn<(path: string) => void>();
    f.seams.fs.lstat = tracedStat(inspect);
    await expect(f.run({}, undefined, { nix, native: null })).rejects.toThrow(mismatch);
    await expect(f.build({}, { nix: null, native: f.data.pin })).rejects.toThrow(mismatch);
    await expect(
      f.build({ narHash: `sha256-${Buffer.alloc(32).toString("base64")}` }),
    ).rejects.toThrow(mismatch);
    expect(inspect).not.toHaveBeenCalled();
    await f.unchanged();
  });

  test("requires a NAR pin even when the supplied catalog also omits it", async () => {
    const f = await fixture();
    const missingPin = { ...nix };
    Reflect.deleteProperty(missingPin, "narHash");
    const plan = { ...f.plan, ...missingPin, method: "nix" as const };
    await expect(
      acquireGateway(plan, { seams: f.seams, catalog: { ...f.catalog, nix: missingPin } }),
    ).rejects.toThrow(/does not match the trusted release/iu);
    await f.unchanged();
  });

  test("rejects invalid deadlines and pre-aborted callers without effects", async () => {
    const f = await fixture();
    await Promise.all(
      [-1, 0, 1.5, 3_600_001].map(async (delta) => {
        await expect(f.run({ deadlineMs: clock + delta })).rejects.toThrow(
          "The gateway install deadline has passed or is invalid",
        );
      }),
    );
    const reason = new Error("caller already cancelled");
    await expect(f.run({}, AbortSignal.abort(reason))).rejects.toBe(reason);
    await f.unchanged();
  });

  test.each([1, 3_600_000])(
    "accepts a deadline %i ms ahead and passes combined cancellation to fetch and probe",
    async (delta) => {
      const f = await fixture();
      const deadline = vi
        .spyOn(AbortSignal, "timeout")
        .mockImplementation(() => new AbortController().signal);
      onTestFinished(() => {
        deadline.mockRestore();
      });
      const entered = Promise.withResolvers<AbortSignal>();
      const cancellation = new AbortController();
      const reason = new Error("caller stopped during probe");
      f.exec.mockImplementationOnce(async (_file, _args, signal) => {
        entered.resolve(signal);
        return new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              assert(signal.reason instanceof Error);
              reject(signal.reason);
            },
            { once: true },
          );
        });
      });
      const pending = f.run({ deadlineMs: clock + delta }, cancellation.signal);
      const result = pending.catch((error: unknown) => error);
      const signal = await entered.promise;
      expect(deadline).toHaveBeenCalledWith(delta);
      expect(f.fetcher.mock.calls.map(([, init]) => init.signal)).toStrictEqual([signal, signal]);
      expect(signal).not.toBe(cancellation.signal);
      cancellation.abort(reason);
      await expect(result).resolves.toBe(reason);
      expect(signal.reason).toBe(reason);
      await f.rejectedAttempt(2, 1);
    },
  );

  test("deadline cancellation reaches the pending manifest request", async () => {
    const f = await fixture();
    const timeout = new AbortController();
    const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    onTestFinished(() => {
      deadline.mockRestore();
    });
    const entered = Promise.withResolvers<AbortSignal>();
    f.fetcher.mockImplementationOnce(async (_url, init) => {
      const signal = requestSignal(init);
      entered.resolve(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            assert(signal.reason instanceof Error);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    });
    const reason = new Error("install deadline reached");
    const pending = f.run().catch((error: unknown) => error);
    const signal = await entered.promise;
    timeout.abort(reason);
    await expect(pending).resolves.toBe(reason);
    expect(signal.reason).toBe(reason);
    await f.rejectedAttempt(1, 0);
  });

  test.each([
    ["relative", () => "private/install"],
    ["non-normalized", (home: string) => `${home}/../h/install`],
    ["filesystem root", () => "/"],
  ] as const)("rejects a %s installation path", async (_kind, path) => {
    const f = await fixture();
    const folder = path(f.box.home);
    await expect(f.run({ installRoot: folder })).rejects.toThrow("must be a private absolute path");
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.exec).not.toHaveBeenCalled();
    await expect(readdir(f.box.home)).resolves.toStrictEqual([]);
  });

  test.each([
    [
      "group-writable ancestor",
      true,
      false,
      0o775,
      false,
      "is writable by other users",
      (folder: string) => `Run chmod go-w ${folder}, then try again`,
    ],
    [
      "group-readable root",
      false,
      false,
      0o750,
      false,
      "is readable by other users",
      (folder: string) => `Run chmod 700 ${folder}, then try again`,
    ],
    [
      "linked root",
      false,
      true,
      0o700,
      false,
      "is a link, not a folder",
      () => "Use a Pi agent folder whose path has no links",
    ],
    [
      "foreign ancestor",
      true,
      false,
      0o700,
      true,
      "belongs to another user",
      () => "Use a Pi agent folder inside your own home",
    ],
    [
      "foreign root",
      false,
      false,
      0o700,
      true,
      "belongs to another user",
      () => "Use a Pi agent folder inside your own home",
    ],
  ] as const)(
    "refuses a %s without adopting or modifying it",
    async (_kind, ancestor, linked, mode, foreign, problem, fix) => {
      const f = await fixture();
      const { folder, stored, installRoot } = await unsafeRoot(f, {
        ancestor,
        linked,
        mode,
        foreign,
      });
      const existing = join(stored, "pre-existing");
      await writeFile(existing, "kept");
      const before = await lstat(folder);
      await expect(f.run({ installRoot })).rejects.toMatchObject({
        folder,
        message: `${folder} ${problem}`,
        fix: fix(folder),
      });
      expect(f.fetcher).not.toHaveBeenCalled();
      expect(f.exec).not.toHaveBeenCalled();
      await expect(lstat(folder)).resolves.toMatchObject({ ino: before.ino, mode: before.mode });
      await expect(readdir(stored)).resolves.toStrictEqual(["pre-existing"]);
      await expect(readFile(existing, "utf8")).resolves.toBe("kept");
    },
  );

  test.runIf(process.getuid?.() !== 0)(
    "refuses a root-owned install folder even though root-owned ancestors are allowed",
    async () => {
      const f = await fixture();
      await mkdir(f.installRoot, { recursive: true, mode: 0o700 });
      fakeAncestorOwnership(f, f.installRoot, 0);
      await expect(f.run()).rejects.toMatchObject({
        folder: f.installRoot,
        message: `${f.installRoot} belongs to another user`,
      });
      await f.rejectedAttempt(0, 0);
    },
  );

  test.runIf(process.getuid?.() !== 0).each([
    [0, 0o777],
    [process.getuid?.(), 0o1777],
  ])(
    "does not trust a shared ancestor with uid %i and mode %i without both root ownership and the sticky bit",
    async (uid, mode) => {
      const f = await fixture();
      const shared = join(f.box.home, "shared");
      await mkdir(shared, { mode: 0o700 });
      await chmod(shared, mode);
      assert(uid !== undefined);
      fakeAncestorOwnership(f, shared, uid);
      await expect(f.run({ installRoot: join(shared, "install") })).rejects.toMatchObject({
        folder: shared,
        message: `${shared} is writable by other users`,
      });
      expect(f.fetcher).not.toHaveBeenCalled();
      expect(f.exec).not.toHaveBeenCalled();
      await expect(readdir(shared)).resolves.toStrictEqual([]);
    },
  );

  test("allows a root-owned sticky shared ancestor", async () => {
    const f = await fixture();
    const shared = join(f.box.home, "shared");
    await mkdir(shared, { mode: 0o700 });
    await chmod(shared, 0o1777);
    fakeAncestorOwnership(f, shared, 0);
    const installRoot = join(shared, "install");
    const installed = await f.run({ installRoot });
    expect(dirname(dirname(installed.executable))).toBe(installRoot);
  });

  test("does not create install folders below a regular file", async () => {
    const f = await fixture();
    const ancestor = join(f.box.home, "not-a-directory");
    await writeFile(ancestor, "kept");
    await expect(f.run({ installRoot: join(ancestor, "install") })).rejects.toMatchObject({
      folder: ancestor,
      message: `${ancestor} is a link, not a folder`,
    });
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.exec).not.toHaveBeenCalled();
    await expect(readFile(ancestor, "utf8")).resolves.toBe("kept");
  });

  test("checks pin syntax even when a supplied catalog agrees", async () => {
    const f = await fixture();
    const sourceRevision = "not-a-revision";
    await expect(
      f.run({ sourceRevision }, undefined, {
        ...f.catalog,
        native: { ...f.data.pin, sourceRevision },
      }),
    ).rejects.toThrow(/pin.*invalid/iu);
    await f.unchanged();
  });

  test("cancellation while creating the staging directory prevents any download", async () => {
    const f = await fixture();
    const abort = new AbortController();
    const reason = new Error("stopped after staging was created");
    const create = f.seams.fs.mkdtemp;
    f.seams.fs.mkdtemp = new Proxy(create, {
      apply: async (original, _this, args: Parameters<typeof create>) => {
        const folder = await original(...args);
        abort.abort(reason);
        return folder;
      },
    });
    await expect(f.run({}, abort.signal)).rejects.toBe(reason);
    await f.rejectedAttempt(0, 0);
  });

  test("cancellation after staging the authenticated bytes prevents probing", async () => {
    const f = await fixture();
    const abort = new AbortController();
    const reason = new Error("stopped before probing");
    f.seams.fs.writeFile = async (path, data, options) => {
      await writeFile(path, data, options);
      abortAfterManifest(path, abort, reason);
    };
    await expect(f.run({}, abort.signal)).rejects.toBe(reason);
    await f.rejectedAttempt(2, 0);
  });

  test("cleanup tolerates a missing attempt and preserves the original failure", async () => {
    const f = await fixture();
    const reason = new Error("probe failed after staging disappeared");
    f.exec.mockImplementationOnce(async (file) => {
      await f.seams.fs.rm(dirname(file), { recursive: true });
      throw reason;
    });
    await expect(f.run()).rejects.toBe(reason);
    await f.rejectedAttempt(2, 1);
  });

  test.each([
    ["(absent)", {}],
    ...["", "nix", "/home/dev/bin/nix", "/nix/store/../usr/bin/nix"].map(
      (nixExecutable) => [nixExecutable, { nixExecutable }] as const,
    ),
  ] as const)("will not build through an untrusted Nix path %s", async (_label, overrides) => {
    const f = await fixture();
    await expect(f.build(overrides)).rejects.toThrow("Nix is not installed in a trusted location");
    await f.rejectedAttempt(0, 0);
  });

  test.each([
    "/nix/var/nix/profiles/default/bin/nix",
    "/run/current-system/sw/bin/nix",
    "/usr/bin/nix",
    "/usr/local/bin/nix",
    "/nix/store/trusted/bin/nix",
  ])(
    "builds only the pinned flake through %s and retains only its attempt",
    async (nixExecutable) => {
      const f = await fixture();
      await mkdir(f.installRoot, { recursive: true, mode: 0o700 });
      const interrupted = join(f.installRoot, `${nix.version}-${nix.sourceRevision}-nix-old000`);
      await mkdir(interrupted, { mode: 0o700 });
      await writeFile(join(interrupted, "unfinished"), "kept");
      const executable = "/nix/store/staged-gateway/bin/pi-gateway";
      const resolve = vi.fn<(path: string) => Promise<string>>(async () => executable);
      f.seams.fs.realpath = resolve;
      const writes = vi.fn<typeof writeFile>(writeFile);
      f.seams.fs.writeFile = writes;
      f.exec
        .mockImplementationOnce(async (path, args) => {
          const link = args[5];
          assert(link !== undefined);
          const intent = join(dirname(link), "acquisition-intent.json");
          expect(path).toBe(nixExecutable);
          expect(args).toStrictEqual([
            "build",
            "--extra-experimental-features",
            "nix-command flakes",
            "--no-write-lock-file",
            "--out-link",
            link,
            `github:mich-murphy/pi-extensions/${nix.sourceRevision}?narHash=${encodeURIComponent(nix.narHash)}#pi-gateway`,
          ]);
          expect(JSON.parse(await readFile(intent, "utf8"))).toStrictEqual({
            ...nix,
            method: "nix",
          });
          const intentStat = await followStat(intent);
          expect(intentStat.mode & 0o777).toBe(0o400);
          await symlink("/nix/store/staged-gateway", link);
          return "";
        })
        .mockImplementationOnce(async (path, args) => {
          expect(path).toBe(executable);
          expect(args).toStrictEqual(["--version", "--json"]);
          const attempts = await readdir(f.installRoot);
          const attempt = attempts.find((name) => name !== basename(interrupted));
          assert(attempt !== undefined);
          await expect(readdir(join(f.installRoot, attempt))).resolves.toStrictEqual([
            "acquisition-intent.json",
            "result",
          ]);
          return JSON.stringify({ ...probe, version: nix.version });
        });
      const result = await f.build({ nixExecutable });
      const [attempt] = result.ownedPaths;
      assert(attempt !== undefined);
      expect(result).toMatchObject({
        executable,
        ownedPaths: [attempt],
        version: nix.version,
        sourceRevision: nix.sourceRevision,
      });
      expect(dirname(attempt)).toBe(f.installRoot);
      expect(attempt).not.toBe(interrupted);
      expect(resolve).toHaveBeenCalledExactlyOnceWith(join(attempt, "result/bin/pi-gateway"));
      await expect(readlink(join(attempt, "result"))).resolves.toBe("/nix/store/staged-gateway");
      expect(writes.mock.calls.map(([path, , flags]) => [path, flags])).toStrictEqual(
        ["acquisition-intent.json", "installed.json"].map((name) => [
          join(attempt, name),
          { flag: "wx", mode: 0o400 },
        ]),
      );
      expect(JSON.parse(await readFile(join(attempt, "installed.json"), "utf8"))).toStrictEqual({
        version: nix.version,
        sourceRevision: nix.sourceRevision,
        executable,
      });
      await expect(readFile(join(interrupted, "unfinished"), "utf8")).resolves.toBe("kept");
      expect(result.recoveryEffects).toHaveLength(1);
      expect(result.recoveryEffects[0]).toMatch(/gc root.*no default profile changed/iu);
      expect(f.progress.mock.calls.map(([message]) => message)).toStrictEqual([
        expect.stringMatching(/preparing.*private/iu),
        expect.stringMatching(/building.*nix/iu),
      ]);
      expect(f.fetcher).not.toHaveBeenCalled();
      expect(f.exec).toHaveBeenCalledTimes(2);
    },
  );

  test.each(["/other/store/hash/bin/pi-gateway", "/nix/store/hash/bin/other"])(
    "does not probe an unexpected Nix result %s",
    async (executable) => {
      const f = await fixture();
      f.exec.mockResolvedValueOnce("");
      f.seams.fs.realpath = async () => executable;
      await expect(f.build({ nixExecutable: "/usr/bin/nix" })).rejects.toThrow(
        "Nix built the gateway at an unexpected path",
      );
      await f.rejectedAttempt(0, 1);
      expect(f.exec.mock.calls[0]?.[1][0]).toBe("build");
    },
  );

  test("follows three allowed redirects manually with no credentials and cancels their bodies", async () => {
    const f = await fixture();
    const inspect = vi.fn<(path: string) => void>();
    f.seams.fs.lstat = tracedStat(inspect);
    const locations = [
      "https://release-assets.githubusercontent.com/first",
      "https://objects.githubusercontent.com/second",
      "https://github.com/final",
    ];
    const cancelled = vi.fn<() => void>();
    for (const [index, status] of [301, 303, 308].entries()) {
      const location = locations[index];
      assert(location !== undefined);
      f.fetcher.mockResolvedValueOnce(redirect(status, location, cancelled));
    }
    f.fetcher.mockResolvedValueOnce(new Response(Uint8Array.from(f.data.bytes)));
    await f.run();
    expect(f.fetcher.mock.calls.map(([url]) => url)).toStrictEqual([
      manifestUrl,
      ...locations,
      f.data.archiveUrl,
    ]);
    expect(inspect).not.toHaveBeenCalledWith("/");
    for (const [, init] of f.fetcher.mock.calls) {
      expect(init).toMatchObject({ redirect: "manual", credentials: "omit" });
    }
    expect(cancelled).toHaveBeenCalledTimes(3);
    expect(f.exec).toHaveBeenCalledTimes(1);
  });

  test.each([
    "https://evil.invalid/archive",
    "http://github.com/archive",
    "https://github.com:444/archive",
    "https://user:pass@github.com/archive",
  ])("never contacts an untrusted redirect %s", async (location) => {
    const f = await fixture();
    const cancel = vi.fn<() => void>();
    f.fetcher.mockResolvedValueOnce(
      new Response(new ReadableStream<Uint8Array>({ cancel }), {
        status: 302,
        headers: { location },
      }),
    );
    await expect(f.run()).rejects.toThrow("untrusted origin");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(f.fetcher.mock.calls[0]?.[0]).toBe(manifestUrl);
    await f.rejectedAttempt(1, 0);
  });

  test.each([301, 302, 303, 307, 308])(
    "refuses redirect status %i without a Location",
    async (status) => {
      const f = await fixture();
      const cancel = vi.fn<() => void>();
      f.fetcher.mockResolvedValueOnce(
        new Response(new ReadableStream<Uint8Array>({ cancel }), { status }),
      );
      await expect(f.run()).rejects.toThrow("did not redirect to a download");
      expect(cancel).toHaveBeenCalledTimes(1);
      await f.rejectedAttempt(1, 0);
    },
  );

  test("rejects an empty redirect location instead of retrying the same URL", async () => {
    const f = await fixture();
    const cancel = vi.fn<() => void>();
    f.fetcher.mockResolvedValueOnce(redirect(302, "", cancel));
    await expect(f.run()).rejects.toThrow("did not redirect to a download");
    expect(cancel).toHaveBeenCalledOnce();
    await f.rejectedAttempt(1, 0);
  });

  test("cancels a manifest stream before requesting another chunk after abort", async () => {
    const f = await fixture();
    const abort = new AbortController();
    const reason = new Error("stopped while receiving the manifest");
    const cancel = vi.fn<() => void>();
    const pull = vi.fn<(controller: ReadableStreamDefaultController<Uint8Array>) => void>();
    pull.mockImplementationOnce((controller) => {
      controller.enqueue(Uint8Array.of(123));
      abort.abort(reason);
    });
    pull.mockImplementationOnce((controller) => {
      controller.close();
    });
    f.fetcher.mockResolvedValueOnce(
      new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 })),
    );
    await expect(f.run({}, abort.signal)).rejects.toBe(reason);
    expect(pull).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    await f.rejectedAttempt(1, 0);
  });

  test("cancels the fourth redirect without following it", async () => {
    const f = await fixture();
    const cancel = vi.fn<() => void>();
    const locations = [1, 2, 3, 4].map((index) => `https://github.com/${index}`);
    for (const location of locations) {
      f.fetcher.mockResolvedValueOnce(redirect(307, location, cancel));
    }
    await expect(f.run()).rejects.toThrow("redirected too many times");
    expect(f.fetcher.mock.calls.map(([url]) => url)).toStrictEqual([
      manifestUrl,
      ...locations.slice(0, 3),
    ]);
    expect(cancel).toHaveBeenCalledTimes(4);
    await f.rejectedAttempt(4, 0);
  });

  test.each([
    "transport error",
    "non-OK status",
    "missing body",
    "oversize manifest header",
    "oversize archive header",
  ])("reports an actionable download failure for %s", async (kind) => {
    const f = await fixture();
    const cancel = vi.fn<() => void>();
    const { cancelCount, requests } = prepareDownloadFailure(f, kind, cancel);
    await expect(f.run()).rejects.toMatchObject({
      reason: "the gateway download failed",
      fix: "Check your internet connection, then try again",
    });
    expect(cancel).toHaveBeenCalledTimes(cancelCount);
    await f.rejectedAttempt(requests, 0);
  });

  test("accepts an exact-size manifest and the archive Content-Length ceiling", async () => {
    const f = await fixture({
      manifest: (value) => {
        const bytes = json(value);
        return Buffer.concat([bytes, Buffer.alloc(65_536 - bytes.length, 32)]);
      },
    });
    const manifest = async () =>
      new Response(Uint8Array.from(f.data.bytes), { headers: { "content-length": "65536" } });
    const archive = async () =>
      new Response(Uint8Array.from(f.data.archive), {
        headers: { "content-length": String(maximumArchive) },
      });
    f.fetcher
      .mockImplementationOnce(manifest)
      .mockImplementationOnce(archive)
      .mockImplementationOnce(manifest)
      .mockImplementationOnce(archive);
    const first = await f.run();
    expect(f.exec).toHaveBeenCalledExactlyOnceWith(
      first.executable,
      ["--version", "--json"],
      expect.any(AbortSignal),
    );
    const second = await f.run();
    expect(second.executable).not.toBe(first.executable);
    expect(f.exec).toHaveBeenNthCalledWith(
      2,
      second.executable,
      ["--version", "--json"],
      expect.any(AbortSignal),
    );
    for (const { executable } of [first, second]) {
      await expect(readFile(join(dirname(executable), "manifest.json"))).resolves.toStrictEqual(
        f.data.bytes,
      );
      await expect(readFile(executable)).resolves.toStrictEqual(f.data.binary);
    }
    expect(f.fetcher.mock.calls.map(([url]) => url)).toStrictEqual([
      manifestUrl,
      f.data.archiveUrl,
      manifestUrl,
      f.data.archiveUrl,
    ]);
    expect(f.exec).toHaveBeenCalledTimes(2);
  });

  test.each([
    ["manifest", 65_536, 1],
    ["archive", maximumArchive, 2],
  ] as const satisfies ReadonlyArray<readonly [string, number, number]>)(
    "cancels a streamed %s one byte over the limit without Content-Length",
    async (_kind, limit, calls) => {
      const f = await fixture();
      const cancel = vi.fn<() => void>();
      const crossed = prepareOverflow(f, limit, cancel);
      await expect(f.run()).rejects.toThrow("The gateway download is larger than expected");
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(crossed).toHaveBeenCalledOnce();
      await f.rejectedAttempt(calls, 0);
    },
  );
});

function tracedStat(recordPath: (path: string) => void): typeof lstat {
  return new Proxy(lstat, {
    apply: async (inspect, _this, args: Parameters<typeof lstat>) => {
      assert(typeof args[0] === "string");
      recordPath(args[0]);
      return inspect(...args);
    },
  });
}

async function unsafeRoot(
  f: Fixture,
  options: { ancestor: boolean; linked: boolean; foreign: boolean; mode: number },
) {
  const folder = options.ancestor ? join(f.box.home, "shared") : f.installRoot;
  const stored = options.linked ? join(f.box.home, "real") : folder;
  await mkdir(dirname(folder), { recursive: true, mode: 0o700 });
  await mkdir(stored, { mode: 0o700 });
  await chmod(stored, options.mode);
  if (options.linked) {
    await symlink(stored, folder);
  }
  if (options.foreign) {
    f.seams.fs.lstat = new Proxy(lstat, {
      apply: async (inspect, _this, args: Parameters<typeof lstat>) => {
        const entry = await inspect(...args);
        if (args[0] === folder) {
          return Object.assign(entry, { uid: (process.getuid?.() ?? 0) + 1 });
        }
        return entry;
      },
    });
  }
  return {
    folder,
    stored,
    installRoot: options.ancestor ? join(folder, "not-created", "install") : folder,
  };
}

function redirect(status: number, location: string, cancel: () => void): Response {
  return new Response(new ReadableStream<Uint8Array>({ cancel }), {
    status,
    headers: { location },
  });
}

function prepareDownloadFailure(f: Fixture, kind: string, cancel: () => void) {
  const archive = kind === "oversize archive header";
  if (archive) {
    f.fetcher.mockResolvedValueOnce(new Response(Uint8Array.from(f.data.bytes)));
  }
  if (kind === "transport error") {
    f.fetcher.mockRejectedValueOnce(new Error("offline"));
    return { requests: 1, cancelCount: 0 };
  }
  if (kind === "missing body") {
    f.fetcher.mockResolvedValueOnce(new Response(null));
    return { requests: 1, cancelCount: 0 };
  }
  const headers = kind.startsWith("oversize")
    ? { "content-length": String((archive ? maximumArchive : 65_536) + 1) }
    : undefined;
  f.fetcher.mockResolvedValueOnce(
    new Response(new ReadableStream<Uint8Array>({ cancel }), {
      status: kind === "non-OK status" ? 503 : 200,
      ...(headers === undefined ? null : { headers }),
    }),
  );
  return { requests: archive ? 2 : 1, cancelCount: 1 };
}

function prepareOverflow(f: Fixture, limit: number, cancel: () => void) {
  if (limit === maximumArchive) {
    f.fetcher.mockResolvedValueOnce(new Response(Uint8Array.from(f.data.bytes)));
  }
  const chunk = new Uint8Array(Math.min(limit, 1_048_576));
  let remaining = limit;
  const crossed = vi.fn<() => void>();
  f.fetcher.mockResolvedValueOnce(
    new Response(
      new ReadableStream<Uint8Array>(
        {
          pull: (controller) => {
            if (remaining > 0) {
              controller.enqueue(chunk);
              remaining -= chunk.length;
            } else {
              crossed();
              controller.enqueue(new Uint8Array(1));
            }
          },
          cancel,
        },
        { highWaterMark: 0 },
      ),
    ),
  );
  return crossed;
}

function requestSignal(init: RequestInit): AbortSignal {
  assert(init.signal !== undefined && init.signal !== null);
  return init.signal;
}

function fakeAncestorOwnership(f: Fixture, folder: string, uid: number) {
  f.seams.fs.lstat = new Proxy(lstat, {
    apply: async (inspect, _this, args: Parameters<typeof lstat>) => {
      const stat = await inspect(...args);
      return args[0] === folder ? Object.assign(stat, { uid }) : stat;
    },
  });
}

function abortAfterManifest(
  path: Parameters<typeof writeFile>[0],
  abort: AbortController,
  reason: Error,
) {
  if (typeof path === "string" && basename(path) === "manifest.json") {
    abort.abort(reason);
  }
}
