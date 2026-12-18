import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { env } from "node:process";
import { createAssistantMessageEventStream, getCurrentTools } from "@earendil-works/pi-ai";
import type { ToolCall, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { Type } from "typebox";
import { scriptedTurn } from "../../../../test-support/scripted-turn.ts";

const API = "feedback-scripted";
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const Script = Schema.Array(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      arguments: Schema.Record(Schema.String, Schema.Json),
    }),
  ),
);

function stepCalls(index: number): ReadonlyArray<ToolCall> {
  const file = env.PI_FEEDBACK_SCRIPT;

  if (file === undefined || file === "") {
    throw new Error("PI_FEEDBACK_SCRIPT is required");
  }

  const steps = Schema.decodeUnknownSync(Schema.fromJsonString(Script))(readFileSync(file, "utf8"));

  return (steps[index] ?? []).map((call, position) => ({
    type: "toolCall",
    id: `call-${index}-${position}`,
    name: call.name,
    arguments: { ...call.arguments },
  }));
}

function recordSnapshot(context: TranscriptContext): void {
  const snapshot = env.PI_FEEDBACK_SNAPSHOT;
  if (snapshot !== undefined && snapshot !== "") {
    appendFileSync(
      snapshot,
      `${JSON.stringify({ messages: context.messages, tools: getCurrentTools(context.messages).map(({ name }) => name) })}\n`,
    );
  }
}

function waitToBeKilled(marker: string) {
  writeFileSync(marker, String(process.pid));
  setTimeout(() => {
    process.kill(process.pid, "SIGKILL");
  }, 120_000);

  return createAssistantMessageEventStream();
}

export default function scriptedModel(pi: ExtensionAPI): void {
  if (env.PI_FEEDBACK_FAILING_TOOL === "1") {
    pi.registerTool({
      name: "feedback_fixture_fail",
      label: "Feedback fixture fail",
      description: "Synthetic failing tool for nested attribution tests.",
      parameters: Type.Object({}),
      execute: async () => ({
        content: [{ type: "text", text: "Synthetic extension failure" }],
        details: {},
        isError: true,
      }),
    });
  }

  const useDefault = env.PI_FEEDBACK_SCRIPT_DEFAULT === "1";
  const provider: Parameters<ExtensionAPI["registerProvider"]>[1] = {
    name: "Offline scripted model",
    baseUrl: "scripted://offline",
    apiKey: "scripted-offline",
    api: API,
    models: [
      {
        id: useDefault ? "gpt-9999-sol" : "scripted",
        name: "Scripted",
        reasoning: false,
        input: ["text"],
        cost: ZERO_COST,
        contextWindow: 200_000,
        maxTokens: 8192,
      },
    ],
    streamSimple: (model, context) => {
      recordSnapshot(context);
      const index = context.messages.filter(({ role }) => role === "assistant").length;
      const marker = env.PI_FEEDBACK_WAIT;

      if (marker !== undefined && marker !== "") {
        return waitToBeKilled(marker);
      }

      return scriptedTurn(model, stepCalls(index), `Step ${index} done.`);
    },
  };

  if (useDefault) {
    pi.registerProvider("openai", provider);
  } else {
    pi.registerProvider("feedback-e2e", provider);
  }
}
