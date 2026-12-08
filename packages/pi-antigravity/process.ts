import { spawn } from "node:child_process";
import { once } from "node:events";
import { Readable, Writable } from "node:stream";
import { ndJsonStream, RequestError } from "@agentclientprotocol/sdk";
import { errnoCode } from "../shared/errno.ts";
import { runTask } from "./task.ts";
import type { TaskOptions, TaskOutcome } from "./task.ts";

const STDERR_TAIL_CHARS = 2000;
const KILL_GRACE_MS = 3000;
const AUTH_REQUIRED = -32_000;

export type AgyCommand = {
  readonly file: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: NodeJS.ProcessEnv;
};

export type Runner = (options: TaskOptions) => Promise<TaskOutcome>;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function startFailure(file: string, error: unknown): Error {
  return new Error(
    errnoCode(error) === "ENOENT"
      ? `Antigravity CLI not found at "${file}". Install it, or set PI_ANTIGRAVITY_PATH to agy.`
      : `Antigravity CLI could not start: ${messageOf(error)}`,
    { cause: error },
  );
}

function runFailure(error: unknown, stderr: string): Error {
  if (error instanceof RequestError && error.code === AUTH_REQUIRED) {
    return new Error(
      `Antigravity is not signed in (${error.message}). Run agy in a terminal, sign in, then retry.`,
      { cause: error },
    );
  }

  const tail = stderr.trim();

  return new Error(
    tail === ""
      ? `Antigravity failed: ${messageOf(error)}`
      : `Antigravity failed: ${messageOf(error)}\n\nagy stderr:\n${tail}`,
    { cause: error },
  );
}

export function agyRunner(command: AgyCommand): Runner {
  return async (options) => {
    const child = spawn(command.file, [...command.args], {
      cwd: options.cwd,
      env: command.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    const keepStderr = (text: string) => {
      stderr = (stderr + text).slice(-STDERR_TAIL_CHARS);
    };

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", keepStderr);
    child.stdin.on("error", (error) => {
      keepStderr(`\nstdin: ${error.message}`);
    });

    try {
      await once(child, "spawn");
    } catch (error) {
      throw startFailure(command.file, error);
    }

    child.on("error", (error) => {
      keepStderr(`\n${error.message}`);
    });

    const stop = () => {
      child.stdin.end();
      child.kill("SIGTERM");
    };
    let killTimer: NodeJS.Timeout | undefined;
    const killAfterGrace = () => {
      killTimer = setTimeout(stop, KILL_GRACE_MS).unref();
    };

    options.signal?.addEventListener("abort", killAfterGrace, { once: true });

    try {
      return await runTask(
        ndJsonStream(
          Writable.toWeb(child.stdin),
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stdout has no encoding set, so Node yields Uint8Array chunks
          Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
        ),
        options,
      );
    } catch (error) {
      throw runFailure(error, stderr);
    } finally {
      options.signal?.removeEventListener("abort", killAfterGrace);
      clearTimeout(killTimer);
      stop();
    }
  };
}
