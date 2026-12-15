import { mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Schema } from "effect";
import { EvalResult, summarize } from "./result.ts";
import type { Result, TrialResult } from "./result.ts";
import { hasCode } from "./subprocess.ts";
import { checkout, readOptional } from "./task-set.ts";
import { within } from "./trial.ts";

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(EvalResult));
type Identity = Pick<Result, "agent" | "model" | "thinking" | "taskSetHash" | "piVersion">;

function piVersion(identity: Identity) {
  return identity.agent === "agy" ? undefined : identity.piVersion;
}

export async function canonical(file: string): Promise<string> {
  try {
    return await realpath(file);
  } catch (error) {
    const parent = path.dirname(file);
    if (!hasCode(error, "ENOENT") || parent === file) {
      throw error;
    }
    return path.join(await canonical(parent), path.basename(file));
  }
}

async function resultDirectory(root: string) {
  const directory = await canonical(path.join(root, "results"));
  if (within(await realpath(checkout), directory)) {
    throw new Error("Results must stay outside this checkout");
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return directory;
}

function compatible(old: Result, current: Identity): boolean {
  return (
    (old.agent ?? "pi") === (current.agent ?? "pi") &&
    piVersion(old) === piVersion(current) &&
    old.model === current.model &&
    old.thinking === current.thinking &&
    old.taskSetHash === current.taskSetHash
  );
}

async function existing(
  directory: string,
  today: string,
  suffixes: Set<string>,
  identity: Identity,
) {
  const entries = await readdir(directory);
  const files = entries
    .filter((file) => /^\d{4}-\d{2}-\d{2}-/u.test(file) && suffixes.has(file.slice(10)))
    .toSorted((left, right) => right.localeCompare(left));
  for (const file of files) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Read newest first and stop at the first compatible checkpoint.
    const bytes = await readOptional(path.join(directory, file));
    if (bytes === undefined) {
      continue;
    }
    const result = decode(bytes.toString("utf8"));
    if (compatible(result, identity)) {
      return { file, result };
    }
    if (file === today) {
      throw new Error(
        `Result ${today} has different settings or task bytes; move it aside to start a new run`,
      );
    }
  }
  return undefined;
}

async function atomicWrite(directory: string, file: string, result: Result) {
  const scratch = await mkdtemp(path.join(directory, ".checkpoint-"));
  try {
    const temporary = path.join(scratch, "result.json");
    await writeFile(temporary, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function openResult(
  root: string,
  metadata: Pick<
    Result,
    | "agent"
    | "model"
    | "thinking"
    | "taskSetHash"
    | "piVersion"
    | "agyVersion"
    | "runnerCommit"
    | "runs"
  >,
) {
  const directory = await resultDirectory(root);
  const createdAt = new Date().toISOString();
  const stem = `-${metadata.model.replaceAll("/", "-")}`;
  const version = piVersion(metadata);
  const suffix = `${stem}${version === undefined ? "" : `-pi@${encodeURIComponent(version)}`}.json`;
  const today = `${createdAt.slice(0, 10)}${suffix}`;
  const previous = await existing(directory, today, new Set([suffix, `${stem}.json`]), metadata);
  const original: Result = previous?.result ?? {
    ...metadata,
    version: 1,
    createdAt,
    trials: [],
    summary: summarize([]),
  };
  const file = path.join(directory, previous?.file ?? today);
  let writes = Promise.resolve();
  const trials = [...original.trials];
  return {
    file,
    trials,
    async save(trial: TrialResult): Promise<void> {
      const index = trials.findIndex(({ task, run }) => task === trial.task && run === trial.run);
      trials.splice(index < 0 ? trials.length : index, index < 0 ? 0 : 1, trial);
      const result = {
        ...original,
        runs: Math.max(original.runs, metadata.runs),
        trials: [...trials],
        summary: summarize(trials),
      };
      writes = writes.then(async () => atomicWrite(directory, file, result));
      return writes;
    },
  };
}
