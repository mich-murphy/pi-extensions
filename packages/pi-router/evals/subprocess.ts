import { execFileSync, spawn } from "node:child_process";
import process from "node:process";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

export const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function kill(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (!hasCode(error, "ESRCH")) {
      throw error;
    }
  }
}

function descendants(pid: number): Array<number> {
  const rows = execFileSync("ps", ["-ax", "-o", "pid=,ppid="], {
    encoding: "utf8",
    timeout: 2000,
  });
  const children = new Map<number, Array<number>>();
  for (const line of rows.trimEnd().split("\n")) {
    const [child = 0, parent = 0] = line.trim().split(/\s+/u).map(Number);
    children.set(parent, [...(children.get(parent) ?? []), child]);
  }
  const tree = [pid];
  for (const parent of tree) {
    tree.push(...(children.get(parent) ?? []));
  }
  return tree.slice(1).toReversed();
}

function killIncludingDetachedDescendants(pid: number): void {
  kill(-pid, "SIGSTOP");
  try {
    for (const child of descendants(pid)) {
      kill(child, "SIGKILL");
    }
  } finally {
    kill(-pid, "SIGKILL");
  }
}

export type OutputLog = (chunk: Buffer, stream: "stdout" | "stderr") => void;

export type InvocationOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  output?: number | ((chunk: string) => void);
  log?: OutputLog | undefined;
};

function monitor(
  pipe: Readable | null,
  limit: number,
  log: (chunk: Buffer) => void,
  output?: (chunk: string) => void,
): () => string {
  const decoder = new StringDecoder("utf8");
  let tail = "";
  function accept(text: string) {
    if (output === undefined) {
      tail = (tail + text).slice(-limit);
    } else if (text !== "") {
      output(text);
    }
  }
  pipe?.on("data", (chunk: Buffer) => {
    log(chunk);
    accept(decoder.write(chunk));
  });
  pipe?.on("end", () => {
    accept(decoder.end());
  });
  return () => tail;
}

export async function invoke(
  argv: readonly [string, ...Array<string>],
  options: InvocationOptions,
) {
  const { cwd, env, signal, output, log } = options;
  signal.throwIfAborted();
  const [file, ...args] = argv;
  const child = spawn(file, args, {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", typeof output === "number" ? output : "pipe", "pipe"],
  });
  const pid = child.pid;
  const stdout = monitor(
    child.stdout,
    131_072,
    (chunk) => log?.(chunk, "stdout"),
    typeof output === "function" ? output : undefined,
  );
  const stderr = monitor(child.stderr, 8192, (chunk) => log?.(chunk, "stderr"));
  let abortError: unknown;
  const abort = () => {
    try {
      if (pid !== undefined) {
        killIncludingDetachedDescendants(pid);
      }
    } catch (error) {
      abortError = error;
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
  };
  child.once("exit", () => {
    if (pid !== undefined) {
      kill(-pid, "SIGKILL");
    }
  });
  signal.addEventListener("abort", abort, { once: true });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    if (abortError !== undefined) {
      throw new Error("Could not stop all trial subprocesses", { cause: abortError });
    }
    signal.throwIfAborted();
    return { code, stdout: stdout(), stderr: stderr() };
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function checked(
  argv: readonly [string, ...Array<string>],
  options: InvocationOptions,
) {
  const result = await invoke(argv, options);
  if (result.code !== 0) {
    throw new Error(`${argv[0]} failed (${result.code ?? "signal"}): ${result.stderr.trim()}`);
  }
  return result.stdout;
}

export async function git(
  cwd: string,
  args: ReadonlyArray<string>,
  signal = AbortSignal.timeout(20_000),
) {
  return checked(["git", "-C", cwd, ...args], { cwd, env: gitEnv, signal });
}
