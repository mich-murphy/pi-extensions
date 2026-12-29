import assert from "node:assert/strict";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { withSetupLock } from "../../onboarding/files.js";
import { validateExecutable } from "../../onboarding/managed.js";
import { sandbox } from "./support.js";
import { bounded, gatewayBinary, trackChildren } from "./support.native.js";

async function protectedWork(): Promise<never> {
  throw new Error("Busy contender entered protected work");
}

describe("Native setup lock", () => {
  test(
    "Setup helpers exclude contenders, release on EOF and report loss without undoing a save",
    { timeout: 60_000 },
    async () => {
      const box = await sandbox();
      const children = trackChildren(box);
      const path = join(box.root, "maintenance", "apply.lock");
      const settings = join(box.root, "settings");
      await validateExecutable(gatewayBinary);
      const ready = Promise.withResolvers<undefined>();
      const finish = Promise.withResolvers<undefined>();
      box.cleanup(async () => {
        finish.resolve(undefined);
      });
      const owner = withSetupLock(path, gatewayBinary, async (signal) => {
        expect(signal.aborted).toBe(false);
        ready.resolve(undefined);
        await finish.promise;
      });
      void owner.catch(ready.reject);
      await bounded(ready.promise, "setup lock readiness");
      const [first] = children.starts;
      assert(first);
      expect(first.file).toBe(gatewayBinary);
      expect(first.args).toStrictEqual(["--setup-lock", path]);
      expect(first.options).toStrictEqual({
        cwd: "/",
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      expect(first.child.stdin?.writableEnded).toBe(false);
      const before = await lstat(path);
      expect(before.isFile()).toBe(true);
      expect(before.mode & 0o777).toBe(0o600);
      const directory = await lstat(join(path, ".."));
      expect(directory.mode & 0o777).toBe(0o700);

      await expect(withSetupLock(path, gatewayBinary, protectedWork)).rejects.toThrow(
        "another Pi is changing the setup",
      );
      finish.resolve(undefined);
      await owner;
      await expect(bounded(first.exited, "setup lock EOF exit")).resolves.toStrictEqual({
        code: 0,
        signal: null,
      });

      await expect(
        withSetupLock(path, gatewayBinary, async (signal) => {
          const helper = children.starts.at(-1);
          assert(helper);
          await writeFile(settings, "new settings");
          const cancelled = Promise.withResolvers<undefined>();
          signal.addEventListener(
            "abort",
            () => {
              cancelled.resolve(undefined);
            },
            { once: true },
          );
          expect(helper.child.stdin?.writableEnded).toBe(false);
          expect(helper.child.kill("SIGKILL")).toBe(true);
          await bounded(cancelled.promise, "lock-loss signal");
          expect(() => {
            signal.throwIfAborted();
          }).toThrow("the setup lock was lost");
          return "saved";
        }),
      ).resolves.toBe("saved");
      await expect(readFile(settings, "utf8")).resolves.toBe("new settings");
      const crashed = children.starts.at(-1);
      assert(crashed);
      await expect(bounded(crashed.exited, "crashed lock helper exit")).resolves.toStrictEqual({
        code: null,
        signal: "SIGKILL",
      });
      await expect(
        withSetupLock(path, gatewayBinary, async (signal) => signal.aborted),
      ).resolves.toBe(false);
      await expect(lstat(path)).resolves.toMatchObject({ ino: before.ino, mode: before.mode });
    },
  );
});
