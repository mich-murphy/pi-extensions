import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { onTestFinished } from "vitest";

type Exit = [number | null, NodeJS.Signals | null];

const deadline = 5000;

export async function bounded<T>(
  work: Promise<T>,
  description: string,
  limit = deadline,
): Promise<T> {
  const timeout = AbortSignal.timeout(limit);
  const remove = new AbortController();
  try {
    return await Promise.race([
      work,
      once(timeout, "abort", { signal: remove.signal }).then(() => {
        throw new Error(`Timed out waiting for ${description}`);
      }),
    ]);
  } finally {
    remove.abort();
  }
}

export function monitor(child: ChildProcess) {
  const closed = Promise.withResolvers<Exit>();
  child.once("close", (code, signal) => {
    closed.resolve([code, signal]);
  });
  child.once("error", closed.reject);
  void closed.promise.catch(() => undefined);
  return {
    exit: async () => bounded(closed.promise, "child close"),
    stop: async () => {
      child.kill("SIGKILL");
      await closed.promise.catch(() => undefined);
    },
  };
}

export async function sandbox() {
  const root = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "pi-feedback-native-"));
  const cleanup: Array<() => Promise<void>> = [];
  onTestFinished(async () => {
    try {
      await Promise.allSettled(cleanup.map(async (stop) => stop()));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  const directory = async (name: string) => {
    const dir = join(root, name);
    await mkdir(dir, { recursive: true });
    return dir;
  };
  const agent = await directory("agent data");
  const processOptions = async (name: string, agentDir?: string) => {
    const [cwd, HOME, TMPDIR, privateAgent] = await Promise.all([
      directory(`${name}/work`),
      directory(`${name}/home`),
      directory(`${name}/tmp`),
      agentDir ?? directory(`${name}/agent`),
    ]);
    return {
      cwd,
      env: { PATH: process.env.PATH ?? "", HOME, TMPDIR, PI_CODING_AGENT_DIR: privateAgent },
    };
  };
  const run = async (
    name: string,
    program: string,
    args: ReadonlyArray<string>,
    options: { agent?: string; ipc?: boolean; stdout?: number } = {},
  ) => {
    const child = spawn(program, args, {
      ...(await processOptions(name, options.agent)),
      stdio: ["ignore", options.stdout ?? "pipe", "pipe", options.ipc === true ? "ipc" : "ignore"],
    });
    const running = monitor(child);
    cleanup.push(running.stop);
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const messages = new Map<unknown, ReturnType<typeof Promise.withResolvers<undefined>>>();
    const marker = (message: unknown) => {
      const seen = messages.get(message) ?? Promise.withResolvers<undefined>();
      messages.set(message, seen);
      return seen;
    };
    child.on("message", (message) => {
      marker(message).resolve(undefined);
    });
    return {
      child,
      wait: async (message: string) =>
        bounded(
          Promise.race([
            marker(message).promise,
            running.exit().then(([code, signal]) => {
              throw new Error(`Child exited (${code}, ${signal}) before ${message}: ${stderr}`);
            }),
          ]),
          message,
        ),
      result: async () => ({ exit: await running.exit(), stdout, stderr }),
    };
  };
  return { root, agent, cleanup, directory, processOptions, run };
}

export type Sandbox = Awaited<ReturnType<typeof sandbox>>;
