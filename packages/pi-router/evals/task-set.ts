import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";
import { Schema } from "effect";
import { git, hasCode } from "./subprocess.ts";
import { EvalTask } from "./task.ts";
import type { Task } from "./task.ts";

const publicRepo = "mich-murphy/pi-extensions";
const evalDir = import.meta.dirname;
export const checkout = path.resolve(evalDir, "../../..");
const configuredAgent = process.env.PI_CODING_AGENT_DIR;
const agentConfig =
  configuredAgent === undefined || configuredAgent === ""
    ? path.join(homedir(), ".pi/agent")
    : configuredAgent;
export const agentDir = path.resolve(agentConfig.replace(/^~(?=\/|$)/u, homedir()));
const decodeTask = Schema.decodeUnknownSync(Schema.fromJsonString(EvalTask));
const decodeRepos = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

export type ResolvedTask = Task & { source: string };

export function describe(error: unknown): string {
  return error instanceof Error ? error.message.trim().replaceAll(/\s+/gu, " ") : String(error);
}

export async function readOptional(file: string): Promise<Buffer | undefined> {
  try {
    return await readFile(file);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) {
      throw error;
    }
    return undefined;
  }
}

async function taskFile(directory: string, privateFile: boolean) {
  const file = path.join(directory, "tasks.jsonl");
  const bytes = privateFile ? await readOptional(file) : await readFile(file);
  if (bytes === undefined) {
    return undefined;
  }
  const text = bytes.toString("utf8").trimEnd();
  const tasks = (text === "" ? [] : text.split("\n")).map((line, index) => {
    try {
      return decodeTask(line);
    } catch (error) {
      throw new Error(`${file}:${index + 1}: ${describe(error)}`, { cause: error });
    }
  });
  return { tasks, privateFile, directory, hash: createHash("sha256").update(bytes).digest("hex") };
}

async function repoRoot(candidate: string | undefined): Promise<string | undefined> {
  if (candidate === undefined || !path.isAbsolute(candidate)) {
    return undefined;
  }
  try {
    const root = await realpath(candidate);
    const top = await git(root, ["rev-parse", "--show-toplevel"]);
    return top.trim() === root ? root : undefined;
  } catch {
    return undefined;
  }
}

async function repoMappings(agent: string): Promise<Readonly<Record<string, string>>> {
  const config = path.join(agent, "pi-router/repos.json");
  try {
    const bytes = await readOptional(config);
    return bytes === undefined ? {} : decodeRepos(bytes.toString("utf8"));
  } catch (error) {
    process.stderr.write(`Cannot read repository mappings: ${describe(error)}\n`);
    return {};
  }
}

async function resolver(tasks: ReadonlyArray<Task>, agent: string) {
  const slugs = [...new Set(tasks.map(({ repo }) => repo))];
  if (slugs.every((slug) => slug === publicRepo)) {
    return new Map([[publicRepo, await realpath(checkout)]]);
  }
  const repos = await repoMappings(agent);
  const entries = await Promise.all(
    slugs.map(async (slug) => {
      const candidate = Object.hasOwn(repos, slug) ? repos[slug] : undefined;
      return [slug, await repoRoot(slug === publicRepo ? checkout : candidate)] as const;
    }),
  );
  return new Map(entries);
}

function checkSelection(tasks: ReadonlyArray<Task>, ids: ReadonlyArray<string>): void {
  const known = new Set(tasks.map(({ id }) => id));
  if (known.size !== tasks.length) {
    throw new Error("Duplicate task ID across the public and private task files");
  }
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw new Error(`Unknown task: ${unknown.join(", ")}`);
  }
}

export async function loadTaskSets(ids: ReadonlyArray<string>, agent = agentDir) {
  const privateDir = path.join(agent, "pi-router/evals");
  const sources = await Promise.all([taskFile(evalDir, false), taskFile(privateDir, true)]);
  const files = sources.filter((file) => file !== undefined);
  checkSelection(
    files.flatMap(({ tasks }) => tasks),
    ids,
  );
  const selected = files.map((file) => ({
    ...file,
    tasks: file.tasks.filter(({ id }) => ids.length === 0 || ids.includes(id)),
  }));
  const roots = await resolver(
    selected.flatMap(({ tasks }) => tasks),
    agent,
  );
  return selected
    .map((file) => ({
      ...file,
      tasks: file.tasks.flatMap((task): Array<ResolvedTask> => {
        const source = roots.get(task.repo);
        if (source === undefined) {
          process.stderr.write(
            `SKIP ${task.id}: cannot resolve ${task.repo}; check pi-router/repos.json in the Pi agent directory\n`,
          );
          return [];
        }
        return [{ ...task, source }];
      }),
    }))
    .filter(({ tasks }) => tasks.length > 0);
}
