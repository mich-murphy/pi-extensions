import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

export type Ran = {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
};

export type RunOptions = {
  readonly cwd?: string;
  readonly timeout?: number;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
  readonly onStdout?: (chunk: string) => void;
};

export const TRIAGE_TIMEOUT = 90 * 60_000;

const FORCE_KILL_AFTER = 2000;
const PROCESS_GROUPS = process.platform !== "win32";

function signalChild(child: ChildProcess, signal: NodeJS.Signals): boolean {
  try {
    return PROCESS_GROUPS && child.pid !== undefined
      ? process.kill(-child.pid, signal)
      : child.kill(signal);
  } catch {
    return false;
  }
}

function detachChild(child: ChildProcess): void {
  child.unref();
  child.stdout?.destroy();
  child.stderr?.destroy();
}

async function waitForChild(child: ChildProcess, options: RunOptions): Promise<Ran> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let forceKill: NodeJS.Timeout | undefined;
    let stdout = "";
    let stderr = "";
    const stop = (): void => {
      if (forceKill !== undefined) {
        return;
      }

      forceKill = setTimeout(() => {
        detachChild(child);
        finish(1);
      }, FORCE_KILL_AFTER);
      signalChild(child, "SIGTERM");
    };
    const timer =
      options.timeout === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            stop();
          }, options.timeout);
    const dispose = (): void => {
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceKill);
      options.signal?.removeEventListener("abort", stop);
    };
    const finish = (status: number | null): void => {
      if (settled) {
        return;
      }

      dispose();

      if (forceKill !== undefined) {
        signalChild(child, "SIGKILL");
      }

      resolve({ code: status ?? 1, timedOut, stdout, stderr });
    };
    const fail = (error: unknown): void => {
      if (settled) {
        return;
      }

      dispose();
      signalChild(child, "SIGKILL");
      detachChild(child);
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    child.once("close", finish);
    child.on("error", fail);

    try {
      child.stdout?.on("error", fail);
      child.stderr?.on("error", fail);
      child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;

        try {
          options.onStdout?.(chunk);
        } catch (error) {
          fail(error);
        }
      });
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      options.signal?.addEventListener("abort", stop, { once: true });

      if (options.signal?.aborted === true) {
        stop();
      }
    } catch (error) {
      fail(error);
    }
  });
}

export async function run(
  command: string,
  args: ReadonlyArray<string>,
  options: RunOptions = {},
): Promise<Ran> {
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: PROCESS_GROUPS,
  });

  return waitForChild(child, options);
}
