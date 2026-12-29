import assert from "node:assert/strict";
import childProcess from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { fstatSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import type { Sandbox } from "./support.js";

export const gatewayBinary =
  process.env.PI_SESSION_GATEWAY_BINARY ??
  fileURLToPath(new URL("../../gateway/target/debug/pi-gateway", import.meta.url));

export async function bounded<T>(operation: Promise<T>, label: string, ms = 10_000): Promise<T> {
  const deadline = AbortSignal.timeout(ms);
  const expired = Promise.withResolvers<never>();
  const expire = (): void => {
    expired.reject(new Error(`Timed out waiting for ${label}`));
  };
  deadline.addEventListener("abort", expire, { once: true });
  try {
    return await Promise.race([operation, expired.promise]);
  } finally {
    deadline.removeEventListener("abort", expire);
  }
}

export function trackChildren(box: Sandbox) {
  const original = childProcess.spawn;
  const starts: Array<{
    file: string;
    args: ReadonlyArray<string>;
    options: SpawnOptions | undefined;
    child: ChildProcess;
    logInode: number | undefined;
    exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  }> = [];
  const spawn = (
    file: string,
    args: ReadonlyArray<string>,
    options: SpawnOptions = {},
  ): ChildProcess => {
    const child = original(file, args, options);
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => {
          resolve({ code, signal });
        });
      },
    );
    void exited.catch(() => undefined);
    const log = Array.isArray(options?.stdio) ? options.stdio[1] : undefined;
    const logInode = typeof log === "number" ? fstatSync(log).ino : undefined;
    starts.push({ file, args, options, child, exited, logInode });
    return child;
  };
  childProcess.spawn = new Proxy(original, {
    apply(
      _target,
      _this,
      [file, args, options]: [
        string,
        ReadonlyArray<string> | SpawnOptions | undefined,
        SpawnOptions | undefined,
      ],
    ) {
      return Array.isArray(args) ? spawn(file, args, options) : original(file, [], options ?? {});
    },
  });
  syncBuiltinESMExports();
  box.cleanup(async () => {
    childProcess.spawn = original;
    syncBuiltinESMExports();
    await Promise.all(
      starts.map(async ({ child, exited }) => {
        const pid = child.pid;
        if (pid !== undefined && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        await bounded(
          exited.catch(() => undefined),
          `child ${String(pid)} to exit`,
        );
        if (pid !== undefined) {
          assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
        }
      }),
    );
  });
  return { starts, spawn };
}

export async function output(child: ChildProcess): Promise<string> {
  assert(child.stdout && child.stderr);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    stdout += text;
  });
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr += text;
  });
  const done = new Promise<string>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(`Child exited ${String(code)}: ${stderr}`));
      }
    });
  });
  return bounded(done, "program output");
}
