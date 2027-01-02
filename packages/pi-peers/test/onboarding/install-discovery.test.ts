import { constants } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import type { acquireGateway, discoverNixExecutable } from "../../onboarding/acquire.js";
import { fixture, host } from "./install-support.js";

const candidates = [
  "/nix/var/nix/profiles/default/bin/nix",
  "/run/current-system/sw/bin/nix",
  "/usr/bin/nix",
  "/usr/local/bin/nix",
];
const resolved = "/nix/store/reviewed-nix/bin/nix";
const execute =
  vi.fn<
    (
      file: string,
      args: Array<string>,
      options: object,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => void
  >();
const access = vi.fn<typeof fs.access>();
const realpath = vi.fn<typeof fs.realpath>();
const actualRealpath = fs.realpath;
let acquisition: {
  acquireGateway: typeof acquireGateway;
  discoverNixExecutable: typeof discoverNixExecutable;
};

function installFakeSubprocess() {
  const childProcess = process.getBuiltinModule("node:child_process");
  return vi.spyOn(childProcess, "execFile").mockImplementation(
    new Proxy(childProcess.execFile, {
      apply: (_target, _this, args: Parameters<typeof execute>) => {
        execute(...args);
        return new childProcess.ChildProcess();
      },
    }),
  );
}

function allowExecutable(available: string) {
  access.mockImplementation(async (file, mode) => {
    if (file !== available || mode !== constants.X_OK) {
      throw new Error("not executable");
    }
  });
}

async function discover() {
  const pending = Symbol("probe never settled");
  const nextTurn = new Promise<symbol>((resolve) => {
    setImmediate(resolve, pending);
  });
  const result = await Promise.race([acquisition.discoverNixExecutable(), nextTurn]);
  expect(result).not.toBe(pending);
  return result;
}

describe("Nix executable discovery", () => {
  beforeEach(async () => {
    execute.mockReset().mockImplementation((_file, _args, _options, callback) => {
      callback(null, "nix (Nix) 2.34.0\n", "");
    });
    access.mockReset().mockResolvedValue(undefined);
    realpath.mockReset().mockResolvedValue(resolved);
    const spies = [
      installFakeSubprocess(),
      vi.spyOn(fs, "access").mockImplementation(access),
      vi.spyOn(fs, "realpath").mockImplementation(realpath),
    ];
    syncBuiltinESMExports();
    vi.resetModules();
    onTestFinished(() => {
      for (const spy of spies) {
        spy.mockRestore();
      }
      syncBuiltinESMExports();
      vi.resetModules();
    });
    acquisition = await import("../../onboarding/acquire.js");
  });

  test.each(candidates)("finds Nix when only %s is executable", async (available) => {
    allowExecutable(available);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      await expect(discover()).resolves.toBe(resolved);
      expect(realpath).toHaveBeenCalledExactlyOnceWith(available);
      expect(timeout).toHaveBeenCalledWith(3000);
      expect(execute).toHaveBeenCalledExactlyOnceWith(
        resolved,
        ["--version"],
        {
          signal: expect.any(AbortSignal) as unknown,
          maxBuffer: 65_536,
          timeout: 600_000,
          windowsHide: true,
          env: {
            HOME: os.homedir(),
            PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
            TMPDIR: os.tmpdir(),
            LANG: "C.UTF-8",
          },
        },
        expect.any(Function),
      );
    } finally {
      timeout.mockRestore();
    }
  });

  test("prefers the default Nix profile when several commands identify as Nix", async () => {
    realpath.mockImplementation(async (file) => `${String(file)}-resolved`);
    await expect(discover()).resolves.toBe(`${candidates[0]}-resolved`);
  });

  test.each(["wrapper: nix (Nix) 2.34.0", "nix () 2.34.0", "nix (Nix) unknown"])(
    "does not accept a version banner of %s",
    async (banner) => {
      execute.mockImplementation((_file, _args, _options, callback) => {
        callback(null, banner, "");
      });
      await expect(discover()).resolves.toBeUndefined();
    },
  );

  test("ignores a failed command even if its output looks like a Nix banner", async () => {
    execute.mockImplementation((_file, _args, _options, callback) => {
      callback(new Error("command failed"), "nix (Nix) 2.34.0", "");
    });
    await expect(discover()).resolves.toBeUndefined();
  });

  test.runIf(host !== undefined)(
    "keeps the subprocess failure as the cause of a setup error",
    async () => {
      realpath.mockImplementation(actualRealpath);
      const f = await fixture();
      const failure = new Error("spawn denied");
      execute.mockImplementation((_file, _args, _options, callback) => {
        callback(failure, "", "");
      });
      const result: unknown = await acquisition
        .acquireGateway(f.plan, {
          catalog: f.catalog,
          seams: { fs: f.seams.fs, fetch: f.fetcher },
        })
        .catch((error: unknown) => error);
      expect(result).toBeInstanceOf(Error);
      expect(result).toHaveProperty("cause", failure);
      expect(result).toHaveProperty("message", "A command run during gateway setup failed");
      await f.rejectedAttempt(2, 0);
    },
  );
});
