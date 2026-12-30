import { ChildProcess } from "node:child_process";
import { readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { JsonObject } from "@earendil-works/pi-ai";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { bounded, monitor } from "./process.native.ts";
import type { Sandbox } from "./process.native.ts";

const cliPath = fileURLToPath(
  new URL(
    "../../../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
    import.meta.url,
  ),
);
const feedback = fileURLToPath(new URL("../../index.ts", import.meta.url));
const fixture = fileURLToPath(new URL("../fixtures/native-model.ts", import.meta.url));

export type Call = { name: string; arguments: JsonObject };
const isSnapshot = Schema.is(
  Schema.Struct({
    messages: Schema.Array(Schema.Struct({ role: Schema.String })),
    tools: Schema.Array(Schema.String),
  }),
);
const isRegistry = Schema.is(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      sourceInfo: Schema.Struct({ source: Schema.String, path: Schema.String }),
      outputSchema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
    }),
  ),
);
const isCustom = Schema.is(
  Schema.Struct({
    type: Schema.Literal("custom"),
    customType: Schema.String,
    data: Schema.optionalKey(Schema.Json),
  }),
);

function isChild(value: unknown): value is ChildProcess {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.prototype.isPrototypeOf.call(ChildProcess.prototype, value)
  );
}

async function startIsolated(client: RpcClient, env: NodeJS.ProcessEnv) {
  const current = process.env;
  let starting;
  try {
    process.env = env;
    starting = client.start();
  } finally {
    process.env = current;
  }
  await starting;
}

async function readLines(path: string): Promise<Array<Schema.Json>> {
  const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
  const data = await readFile(path, "utf8");
  return data
    .trimEnd()
    .split("\n")
    .map((line) => decode(line));
}

function checked<T>(value: Schema.Json, matches: (value: unknown) => value is T, label: string): T {
  if (!matches(value)) {
    throw new Error(`Invalid ${label} in Pi snapshot`);
  }
  return value;
}

export async function launchPi(
  box: Sandbox,
  name: string,
  mode: "on" | "only",
  sharedLedgerDir: string,
  resume?: string,
) {
  const { cwd, env } = await box.processOptions(name);
  const agentDir = env.PI_CODING_AGENT_DIR;
  await symlink(sharedLedgerDir, join(agentDir, "harness-feedback"), "junction");
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      codemode: { mode },
      defaultProvider: "feedback-test",
      defaultModel: "scripted",
    }),
  );
  const client = new RpcClient({
    cliPath,
    cwd,
    env,
    provider: "feedback-test",
    model: "scripted",
    args: [
      "--offline",
      "--no-mcp",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--tools",
      "+codemode",
      "-e",
      fixture,
      "-e",
      feedback,
      ...(resume === undefined ? [] : ["--session", resume]),
    ],
  });
  const starting = startIsolated(client, env);
  const child: unknown = Object.getOwnPropertyDescriptor(client, "process")?.value;
  if (!isChild(child)) {
    await starting;
    await client.stop();
    throw new Error("RpcClient no longer exposes its owned child for close tracking");
  }
  const lifecycle = monitor(child);
  const close = async () => {
    child.stdin?.end();
    try {
      return await lifecycle.exit();
    } finally {
      await lifecycle.stop();
    }
  };
  let closing: ReturnType<typeof close> | undefined;
  const finish = async () => (closing ??= close());
  box.cleanup.push(async () => {
    await finish();
  });
  const startupFailure = Promise.withResolvers<never>();
  void starting.catch(startupFailure.reject);
  await bounded(Promise.race([client.getState(), startupFailure.promise]), "RPC readiness");

  const state = async () => bounded(client.getState(), "session state");
  const turn = async (
    prompt: string,
    steps: ReadonlyArray<ReadonlyArray<Call>> = [],
    options: { observe?: (event: JsonAgentSessionEvent) => void; settleWithin?: number } = {},
  ) => {
    const { model } = await state();
    if (model?.provider !== "feedback-test" || model.id !== "scripted") {
      throw new Error("Refusing to prompt a model other than the offline fixture");
    }
    const history = await bounded(client.getMessages(), "model history");
    const prior = history.filter(({ role }) => role === "assistant").length;
    const script = [...Array.from({ length: prior }, () => []), ...steps];
    await writeFile(join(agentDir, "steps.json"), JSON.stringify(script));
    const events: Array<JsonAgentSessionEvent> = [];
    const settled = Promise.withResolvers<undefined>();
    const unsubscribe = client.onEvent((event) => {
      events.push(event);
      if (event.type === "agent_settled") {
        settled.resolve(undefined);
      }
      try {
        options.observe?.(event);
      } catch (error) {
        settled.reject(error);
      }
    });
    void settled.promise.catch(() => undefined);
    try {
      const disposition = await bounded(client.prompt(prompt), "prompt acceptance");
      if (disposition !== "started") {
        throw new Error(`Prompt did not start: ${JSON.stringify(disposition)}`);
      }
      await bounded(settled.promise, `settlement of ${prompt}`, options.settleWithin);
      const last = events.findLast(
        (event) => event.type === "message_end" && event.message.role === "assistant",
      );
      if (
        last?.type !== "message_end" ||
        last.message.role !== "assistant" ||
        last.message.stopReason !== "stop"
      ) {
        throw new Error(`The scripted turn did not finish: ${JSON.stringify(last)}`);
      }
      return events;
    } finally {
      unsubscribe();
    }
  };
  const identity = async () => {
    const { sessionFile, sessionId } = await state();
    if (sessionFile === undefined) {
      throw new Error("Pi did not provide a persistent session path");
    }
    return { file: sessionFile, id: sessionId };
  };
  return {
    agentDir,
    cwd,
    state,
    identity,
    turn,
    finish,
    command: async (text: string) => bounded(client.prompt(text), text),
    fresh: async () => bounded(client.newSession(), "new session"),
    snapshots: async () => {
      const snapshots = await readLines(join(agentDir, "snapshots.jsonl"));
      return snapshots.map((snapshot) => checked(snapshot, isSnapshot, "provider transcript"));
    },
    registry: async () => {
      const registry = await readLines(join(agentDir, "registry.jsonl"));
      return registry.map((tools) => checked(tools, isRegistry, "tool registry"));
    },
  };
}

export async function customEntries(file: string, customType: string) {
  const entries = await readLines(file);
  return entries
    .filter((entry) => isCustom(entry))
    .filter((entry) => entry.customType === customType);
}

export type NativePi = Awaited<ReturnType<typeof launchPi>>;
