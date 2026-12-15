import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { checked, gitEnv, hasCode, invoke } from "./subprocess.ts";
import type { InvocationOptions, OutputLog } from "./subprocess.ts";
import { checkout } from "./task-set.ts";
import type { Task } from "./task.ts";

export type TrialDirectory = { root: string; env: NodeJS.ProcessEnv; signal: AbortSignal };

export function within(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function exportRevision(source: string, revision: string, trial: TrialDirectory) {
  const { root, signal } = trial;
  const archive = path.join(root, "../base.tar");
  const tar = await open(archive, "wx");
  try {
    await checked(["git", "-C", source, "archive", revision], {
      cwd: source,
      env: gitEnv,
      signal,
      output: tar.fd,
    });
  } finally {
    await tar.close();
  }
  await checked(["tar", "-xf", archive], { cwd: root, env: trial.env, signal });
  await rm(archive);
}

async function initialize(trial: TrialDirectory, reference: string): Promise<void> {
  const options = { ...trial, cwd: trial.root, env: trial.env };
  await checked(["git", "init", "--quiet", "--template="], options);
  await checked(["git", "add", "--force", "--all"], options);
  await checked(
    [
      "git",
      "-c",
      "user.name=Router Eval",
      "-c",
      "user.email=router-eval@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "base",
    ],
    options,
  );
  const result = await invoke(["git", "cat-file", "-e", reference], options);
  if (result.code !== 1) {
    throw new Error("Expected reference commit to be unreachable in the trial repository");
  }
}

async function removeExternalLinks(root: string, directory: string): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  await Promise.all(
    entries.map(async (entry) => {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await removeExternalLinks(root, file);
      } else if (entry.isSymbolicLink()) {
        const target = await readlink(file);
        if (path.isAbsolute(target) || !within(root, path.resolve(directory, target))) {
          await rm(file);
        }
      }
    }),
  );
}

async function copyDependencies(source: string, trial: TrialDirectory): Promise<void> {
  const from = await realpath(path.join(source, "node_modules"));
  const to = path.join(trial.root, "node_modules");
  const options: InvocationOptions = { cwd: trial.root, env: trial.env, signal: trial.signal };
  await rm(to, { recursive: true, force: true });
  const cp = process.platform === "darwin" ? "/bin/cp" : "cp";
  const cloned = await invoke([cp, "-cR", from, to], options);
  if (cloned.code !== 0) {
    await rm(to, { recursive: true, force: true });
    await checked([cp, "-R", from, to], options);
  }
  await removeExternalLinks(trial.root, to);
}

export function taskArgv(task: Task, argv: Task["command"]): Task["command"] {
  return task.shell === undefined ? argv : [...task.shell, ...argv];
}

export async function setup(task: Task, trial: TrialDirectory, log?: OutputLog): Promise<void> {
  for (const argv of task.setup ?? []) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Setup commands depend on earlier commands' output files.
    await checked(taskArgv(task, argv), { ...trial, cwd: trial.root, log });
  }
}

export async function prepare(source: string, revision: string, task: Task, trial: TrialDirectory) {
  await exportRevision(source, revision, trial);
  await initialize(trial, task.reference);
  if (task.setup === undefined) {
    await copyDependencies(source, trial);
  }
}

export async function inTrial<T>(
  source: string,
  signal: AbortSignal,
  run: (trial: TrialDirectory) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const temp = await realpath(tmpdir());
  if (within(source, temp) || within(await realpath(checkout), temp)) {
    throw new Error("The OS temp directory must be outside both checkouts");
  }
  const parent = await mkdtemp(path.join(temp, "re-"));
  const root = path.join(parent, "checkout");
  const env = {
    PATH: process.env.PATH,
    HOME: path.join(parent, "home"),
    TMPDIR: path.join(parent, "tmp"),
    LANG: "en_US.UTF-8",
    TZ: "UTC",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  try {
    await Promise.all([mkdir(root), mkdir(env.HOME), mkdir(env.TMPDIR)]);
    return await run({ root, env, signal });
  } finally {
    await rm(parent, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function requireDirectory(directory: string): Promise<void> {
  await mkdir(directory).catch((error: unknown) => {
    if (!hasCode(error, "EEXIST")) {
      throw error;
    }
  });
  const info = await lstat(directory);
  if (!info.isDirectory()) {
    throw new Error("Grader path has a non-directory or symlink ancestor");
  }
}

async function safeParent(root: string, file: string): Promise<string> {
  await requireDirectory(root);
  const parts = path
    .dirname(file)
    .split("/")
    .filter((part) => part !== ".");
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Check each ancestor before creating its child.
    await requireDirectory(current);
  }
  return current;
}

async function restoreTest(source: string, reference: string, trial: TrialDirectory, test: string) {
  const directory = await safeParent(trial.root, test);
  const temporary = await mkdtemp(path.join(directory, ".grader-"));
  const file = path.join(temporary, "test");
  try {
    const handle = await open(file, "wx");
    try {
      await checked(["git", "-C", source, "show", `${reference}:${test}`], {
        cwd: source,
        env: gitEnv,
        signal: trial.signal,
        output: handle.fd,
      });
    } finally {
      await handle.close();
    }
    await rename(file, path.join(trial.root, test));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function grade(
  source: string,
  task: Task,
  trial: TrialDirectory,
  restore: boolean,
  log?: OutputLog,
) {
  if (restore) {
    for (const test of task.tests) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Leave no pending writes when a failed grader overlay triggers cleanup.
      await restoreTest(source, task.reference, trial, test);
    }
  }
  return invoke(taskArgv(task, task.command), { ...trial, cwd: trial.root, log });
}
