import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { Schema } from "effect";
import { collectAgyEvents } from "./agy-events.ts";
import type { RunnerOptions } from "./arguments.ts";
import { collectEvents } from "./events.ts";
import { modelFailure } from "./reasons.ts";
import { checked, gitEnv, invoke } from "./subprocess.ts";
import { agentDir, checkout } from "./task-set.ts";
import type { ResolvedTask } from "./task-set.ts";
import type { Trace } from "./trace.ts";
import { taskArgv } from "./trial.ts";
import type { TrialDirectory } from "./trial.ts";

const piPackage = path.join(checkout, "node_modules/@earendil-works/pi-coding-agent");
const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.NonEmptyString,
      bin: Schema.Struct({ pi: Schema.NonEmptyString }),
    }),
  ),
);

async function pinnedPi() {
  const manifest = decodeManifest(await readFile(path.join(piPackage, "package.json"), "utf8"));
  const entry = await realpath(path.resolve(piPackage, manifest.bin.pi));
  const info = await stat(entry);
  if (!info.isFile()) {
    throw new Error("Pinned Pi CLI not found; install the checkout's dependencies");
  }
  return { entry, version: manifest.version };
}

function piArgs(options: RunnerOptions, prompt: string): Array<string> {
  return [
    "--mode",
    "json",
    "--no-session",
    "--model",
    options.model,
    ...(options.thinking === null ? [] : ["--thinking", options.thinking]),
    ...options.extensions.flatMap((extension) => ["-e", extension]),
    "--",
    prompt.startsWith("@") ? `\n${prompt}` : prompt,
  ];
}

const agySettings = JSON.stringify({
  permissions: { deny: ["read_url(*)", "execute_url(*)", "mcp(*)"] },
});

function agyArgs(options: RunnerOptions, prompt: string): Array<string> {
  return [
    "-p",
    prompt,
    "--output-format",
    "stream-json",
    "--dangerously-skip-permissions",
    "--model",
    options.model,
    "--new-project",
    "--sandbox",
    "--disable-slash-commands",
    "--settings",
    agySettings,
  ];
}

async function piBackend(options: RunnerOptions) {
  const { entry, version } = await pinnedPi();
  return {
    model: options.model,
    versions: { piVersion: version },
    name: "Pi",
    collect: collectEvents,
    argv: (prompt: string) => [process.execPath, entry, ...piArgs(options, prompt)] as const,
    env: {
      PI_PACKAGE_DIR: piPackage,
      PI_CODING_AGENT_DIR: agentDir,
      PI_SKIP_VERSION_CHECK: "1",
      PI_TELEMETRY: "0",
    },
  };
}

async function agyBackend(options: RunnerOptions, signal: AbortSignal) {
  const version = await checked(["agy", "--version"], { cwd: checkout, env: gitEnv, signal });
  return {
    model: `agy/${options.model}`,
    versions: { agyVersion: version.trim() },
    name: "agy",
    collect: () => collectAgyEvents(options.model),
    argv: (prompt: string) => ["agy", ...agyArgs(options, prompt)] as const,
    env: {},
  };
}

export async function agentBackend(options: RunnerOptions, signal: AbortSignal) {
  return options.agent === "agy" ? agyBackend(options, signal) : piBackend(options);
}

export type Backend = Awaited<ReturnType<typeof agentBackend>>;
export type Events = ReturnType<Backend["collect"]>;

export async function invokeAgent(
  trial: TrialDirectory,
  task: ResolvedTask,
  backend: Backend,
  events: Events,
  trace: Trace,
) {
  const argv = taskArgv(task, backend.argv(task.prompt));
  const exit = await invoke(argv, {
    cwd: trial.root,
    env: { ...gitEnv, ...backend.env, TMPDIR: trial.env.TMPDIR },
    signal: trial.signal,
    output: events.consume,
    log: trace.events,
  });
  return modelFailure(exit, events.report(), backend.name);
}
