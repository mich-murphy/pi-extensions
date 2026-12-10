import { appendFileSync, readFileSync } from "node:fs";
import { env } from "node:process";
import {
  createAssistantMessageEventStream,
  getCurrentTools,
  getSystemMessageText,
} from "@earendil-works/pi-ai";
import type { AssistantMessage, Model, ToolCall, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";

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
    systemPatchCount: Math.max(0, systemMessages.length - 1),
    tools: getCurrentTools(context.messages).map(({ name }) => name),
    messages: context.messages,
  };

  appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
}

function emitTurnStream(model: Model<string>, toolCalls: ReadonlyArray<ToolCall>, text: string) {
  const stream = createAssistantMessageEventStream();
  const stopReason = toolCalls.length > 0 ? "toolUse" : "stop";

  const message: AssistantMessage = {
    role: "assistant",
    content: toolCalls.length > 0 ? [...toolCalls] : [{ type: "text", text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { ...ZERO_COST, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };

  queueMicrotask(() => {
    stream.push({ type: "start", partial: { ...message, content: [] } });

    for (const [contentIndex, toolCall] of toolCalls.entries()) {
      const partial = { ...message, content: toolCalls.slice(0, contentIndex + 1) };
      stream.push({ type: "toolcall_start", contentIndex, partial });
      stream.push({ type: "toolcall_end", contentIndex, toolCall, partial });
    }

    if (toolCalls.length === 0) {
      stream.push({ type: "text_start", contentIndex: 0, partial: message });
      stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
      stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
    }

    stream.push({ type: "done", reason: stopReason, message });
    stream.end(message);
  });

  return stream;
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
    ],
    streamSimple: (model, context) => {
      logRequest(context);
      const turn = context.messages.filter(({ role }) => role === "assistant").length;

      return emitTurnStream(model, callsForTurn(turn), `Turn ${turn} complete.`);
    },
  });
}
