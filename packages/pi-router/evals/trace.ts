import { appendFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { canonical } from "./result-file.ts";
import { checked, hasCode } from "./subprocess.ts";
import type { OutputLog } from "./subprocess.ts";
import type { TrialDirectory } from "./trial.ts";

async function outsideWorktree(directory: string): Promise<boolean> {
  const marker = await lstat(path.join(directory, ".git")).catch((error: unknown) => {
    if (!hasCode(error, "ENOENT")) {
      throw error;
    }
    return undefined;
  });
  const parent = path.dirname(directory);
  return marker === undefined && (parent === directory || (await outsideWorktree(parent)));
}

async function traceDirectory(agent: string, resultFile: string, taskRun: string) {
  const stem = path.basename(resultFile, ".json");
  const parent = await canonical(path.join(agent, "pi-router/evals/traces", stem));
  if (!(await outsideWorktree(parent))) {
    throw new Error("Trial traces must stay outside Git worktrees");
  }
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const directory = path.join(parent, taskRun);
  try {
    await mkdir(directory, { mode: 0o700 });
    return directory;
  } catch (error) {
    if (!hasCode(error, "EEXIST")) {
      throw error;
    }
    return mkdtemp(`${directory}-`);
  }
}

function stream(file: FileHandle | undefined, stdoutOnly = false): OutputLog {
  let writable = file;
  return (chunk, source) => {
    if (writable !== undefined && (!stdoutOnly || source === "stdout")) {
      try {
        appendFileSync(writable.fd, chunk);
      } catch {
        writable = undefined;
      }
    }
  };
}

export async function openTrace(agent: string, resultFile: string, taskRun: string) {
  const directory = await traceDirectory(agent, resultFile, taskRun).catch(() => undefined);
  async function artifact(name: string) {
    return directory === undefined
      ? undefined
      : open(path.join(directory, name), "wx", 0o600).catch(() => undefined);
  }
  const [events, patch, grader, setup] = await Promise.all([
    artifact("events.jsonl"),
    artifact("patch.diff"),
    artifact("grader.log"),
    artifact("setup.log"),
  ]);
  return {
    events: stream(events, true),
    patch: patch?.fd,
    grader: stream(grader),
    setup: stream(setup),
    close: async () =>
      Promise.allSettled([events?.close(), patch?.close(), grader?.close(), setup?.close()]),
  };
}

export type Trace = Awaited<ReturnType<typeof openTrace>>;

async function diffAgainstBase(trial: TrialDirectory, base: string, output: number) {
  const options = {
    cwd: trial.root,
    env: { ...trial.env, GIT_INDEX_FILE: path.join(trial.root, "../patch-index") },
    signal: AbortSignal.timeout(20_000),
  };
  await checked(["git", "read-tree", base], options);
  await checked(["git", "add", "-A"], options);
  await checked(
    ["git", "diff", "--cached", "--no-ext-diff", "--no-textconv", "--binary", base, "--"],
    { ...options, output },
  );
}

export async function capturePatch(
  trial: TrialDirectory,
  base: string,
  output: number | undefined,
) {
  if (output !== undefined) {
    await diffAgainstBase(trial, base, output).catch(() => undefined);
  }
}
