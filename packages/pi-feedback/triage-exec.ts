import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { errnoCode } from "../shared/errno.ts";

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

function signalChild(child: ChildProcess, signal: NodeJS.Signals): void {
  if (PROCESS_GROUPS && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (errnoCode(error) !== "ESRCH") {
        throw error;
      }
    }
  } else {
    child.kill(signal);
  }
}

async function waitForChild(
  child: ChildProcess,
  options: RunOptions,
): Promise<{ code: number; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    let forceKill: NodeJS.Timeout | undefined;
    const stop = (): void => {
      if (forceKill !== undefined) {
        return;
      }

      signalChild(child, "SIGTERM");
      forceKill = setTimeout(() => {
        child.unref();
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(1);
      }, FORCE_KILL_AFTER);
    };
    const timer =
      options.timeout === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            stop();
          }, options.timeout);
    const dispose = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", stop);

      if (forceKill !== undefined) {
        clearTimeout(forceKill);
        forceKill = undefined;
        signalChild(child, "SIGKILL");
      }
    };
    const finish = (status: number | null): void => {
      dispose();
      resolve({ code: status ?? 1, timedOut });
    };
    child.once("close", finish);
    child.once("error", (error) => {
      dispose();
      reject(error);
    });
    options.signal?.addEventListener("abort", stop, { once: true });

    if (options.signal?.aborted === true) {
      stop();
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
  const finished = waitForChild(child, options);
  let stdout = "";
  let stderr = "";

  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
    options.onStdout?.(chunk);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });

  return { ...(await finished), stdout, stderr };
}
