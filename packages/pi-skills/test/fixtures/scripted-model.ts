import { appendFileSync, readFileSync } from "node:fs";
import { env } from "node:process";
import {
  getCurrentSystemPrompt,
  getCurrentTools,
  getSystemMessageText,
} from "@earendil-works/pi-ai";
import type { ToolCall, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { scriptedTurn } from "../../../../test-support/scripted-turn.ts";

const API = "skills-codemode-scripted";
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const TurnScript = Schema.Array(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      arguments: Schema.Record(Schema.String, Schema.Json),
    }),
  ),
);

function callsForTurn(turn: number): ReadonlyArray<ToolCall> {
  const path = env.PI_SKILLS_RPC_SCRIPT;

  if (path === undefined || path === "") {
    return [];
  }

  const turns = Schema.decodeUnknownSync(Schema.fromJsonString(TurnScript))(
    readFileSync(path, "utf8"),
  );

  return (turns[turn] ?? []).map((call, index) => ({
    type: "toolCall",
    id: `skills-call-${turn}-${index}`,
    name: call.name,
    arguments: { ...call.arguments },
  }));
}

function logRequest(context: TranscriptContext): void {
  const logPath = env.PI_SKILLS_RPC_LOG;

  if (logPath === undefined || logPath === "") {
    return;
  }

  const systemMessages = context.messages.filter((message) => message.role === "system");
  const head = systemMessages[0];

  const entry = {
    systemPrompt: head === undefined ? "" : getSystemMessageText(head),
    currentSystemPrompt: getCurrentSystemPrompt(context.messages),
    systemPatchCount: Math.max(0, systemMessages.length - 1),
    tools: getCurrentTools(context.messages).map(({ name }) => name),
    messages: context.messages,
  };

  appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
}

export default function skillsScriptedModel(pi: ExtensionAPI): void {
  pi.registerProvider("skills-e2e", {
    name: "Offline scripted model for pi-skills",
    baseUrl: "scripted://pi-skills",
    apiKey: "skills-e2e-offline",
    api: API,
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
      {
        id: "scripted-v2",
        name: "Scripted V2",
        reasoning: false,
        input: ["text"],
        cost: ZERO_COST,
        contextWindow: 200_000,
        maxTokens: 8192,
      },
    ],
    streamSimple: (model, context) => {
      logRequest(context);
      const turn = context.messages.filter(({ role }) => role === "assistant").length;

      return scriptedTurn(model, callsForTurn(turn), `Turn ${turn} complete.`);
    },
  });
}
