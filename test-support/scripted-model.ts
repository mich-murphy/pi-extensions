import { appendFileSync, readFileSync } from "node:fs";
import { env } from "node:process";
import { getCurrentTools } from "@earendil-works/pi-ai";
import type { ToolCall, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { scriptedTurn } from "./scripted-turn.ts";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const ScriptSchema = Schema.Array(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      arguments: Schema.Record(Schema.String, Schema.Json),
    }),
  ),
);

const decodeScript = Schema.decodeUnknownSync(Schema.fromJsonString(ScriptSchema));

function readStepCalls(scriptEnv: string, index: number): ReadonlyArray<ToolCall> {
  const file = env[scriptEnv];

  if (file === undefined || file === "") {
    throw new Error(`${scriptEnv} is required`);
  }

  return (decodeScript(readFileSync(file, "utf8"))[index] ?? []).map((call, position) => ({
    type: "toolCall",
    id: `call-${index}-${position}`,
    name: call.name,
    arguments: { ...call.arguments },
  }));
}

function writeSnapshot(snapshotEnv: string, context: TranscriptContext): void {
  const file = env[snapshotEnv];

  if (file !== undefined && file !== "") {
    const tools = getCurrentTools(context.messages).map(({ name }) => name);
    appendFileSync(file, `${JSON.stringify({ messages: context.messages, tools })}\n`);
  }
}

export function registerScriptedProvider(
  pi: ExtensionAPI,
  options: {
    readonly provider: string;
    readonly api: string;
    readonly scriptEnv: string;
    readonly snapshotEnv: string;
  },
): void {
  pi.registerProvider(options.provider, {
    name: "Offline scripted model",
    baseUrl: "scripted://offline",
    apiKey: "scripted-offline",
    api: options.api,
    models: [
      {
        id: "scripted",
        name: "Scripted",
        reasoning: false,
        input: ["text"],
        cost: ZERO_COST,
        contextWindow: 200_000,
        maxTokens: 8192,
      },
    ],
    streamSimple: (model, context) => {
      writeSnapshot(options.snapshotEnv, context);
      const index = context.messages.filter(({ role }) => role === "assistant").length;

      return scriptedTurn(model, readStepCalls(options.scriptEnv, index), `Step ${index} done.`);
    },
  });
}
