import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

export type Ran = { readonly code: number; readonly stdout: string; readonly stderr: string };

export type RunOptions = {
  readonly cwd?: string;
  readonly timeout?: number;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
  readonly onStdout?: (chunk: string) => void;
};

const FORCE_KILL_AFTER = 2000;

function stopper(child: ChildProcess) {
  let forceKill: NodeJS.Timeout | undefined;
  const running = (): boolean => child.exitCode === null && child.signalCode === null;
  const stop = (): void => {
    if (!running() || forceKill !== undefined) {
      return;
    }

    child.kill("SIGTERM");
    forceKill = setTimeout(() => {
      if (running()) {
        child.kill("SIGKILL");
      }
    }, FORCE_KILL_AFTER);
  };

  return {
    stop,
    done: () => {
      clearTimeout(forceKill);
    },
  };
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
  });
  const { stop, done } = stopper(child);
  const timer = options.timeout === undefined ? undefined : setTimeout(stop, options.timeout);
  options.signal?.addEventListener("abort", stop, { once: true });

  if (options.signal?.aborted === true) {
    stop();
  }

  let stdout = "";
  let stderr = "";

  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
    options.onStdout?.(chunk);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });

  try {
    const code = await new Promise<number>((resolve, reject) => {
      child.once("close", (status: number | null) => {
        resolve(status ?? 1);
      });
      child.once("error", reject);
    });

    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
    done();
    options.signal?.removeEventListener("abort", stop);
  }
}

export async function git(cwd: string, args: ReadonlyArray<string>): Promise<string> {
  const ran = await run("git", args, { cwd });

  if (ran.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${ran.stderr.trim()}`);
  }

  return ran.stdout;
}
