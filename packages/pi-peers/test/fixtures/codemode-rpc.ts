import { appendFileSync, readFileSync } from "node:fs";
import { env } from "node:process";
import {
  getCurrentSystemMessage,
  getCurrentSystemPrompt,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import type { ToolCall, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { scriptedTurn } from "../../../../test-support/scripted-turn.ts";
import { registerTools } from "../../adapter/tools.js";
import { toolSession } from "../tool-session-fixture.js";

const API = "peers-codemode-scripted";
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const Script = Schema.Array(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      arguments: Schema.Record(Schema.String, Schema.Json),
    }),
  ),
);

function requireEnv(name: string): string {
  const value = env[name];

  if (value === undefined || value === "") {
    throw new Error(`${name} is required`);
  }

  return value;
}

function stepCalls(index: number): ReadonlyArray<ToolCall> {
  const steps = Schema.decodeUnknownSync(Schema.fromJsonString(Script))(
    readFileSync(requireEnv("PI_PEERS_RPC_SCRIPT"), "utf8"),
  );

  return (steps[index] ?? []).map((call, position) => ({
    type: "toolCall",
    id: `call-${index}-${position}`,
    name: call.name,
    arguments: { ...call.arguments },
  }));
}

function snapshotSections(context: TranscriptContext) {
  const system = getCurrentSystemMessage(context.messages);

  return system?.sections ?? {};
}

function recordSnapshot(context: TranscriptContext): void {
  const entry = {
    systemPrompt: getCurrentSystemPrompt(context.messages),
    sections: snapshotSections(context),
    tools: getCurrentTools(context.messages).map(({ name, description }) => ({
      name,
      description,
    })),
  };

  appendFileSync(requireEnv("PI_PEERS_RPC_SNAPSHOT"), `${JSON.stringify(entry)}\n`);
}

function fakeSession() {
  return toolSession({
    discover: async () => ({
      v: 2,
      op: "result",
      rid: "0".repeat(32),
      forOp: "discover",
      outcome: {
        tag: "ok",
        value: {
          peers: [
            {
              peer: { machineId: "alpha", sessionId: "me", runtimeNonce: "a".repeat(32) },
              scopeIds: ["team"],
              label: "Pi",
            },
            {
              peer: { machineId: "beta", sessionId: "worker", runtimeNonce: "b".repeat(32) },
              scopeIds: ["team"],
              label: "Builder",
            },
          ],
          watching: false,
        },
      },
    }),
  });
}

export default function peersCodemodeFixture(pi: ExtensionAPI): void {
  const session = fakeSession();
  registerTools(pi, () => session);

  pi.registerProvider("peers-e2e", {
    name: "Offline scripted peers model",
    baseUrl: "scripted://offline",
    apiKey: "scripted-offline",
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
      recordSnapshot(context);
      const index = context.messages.filter(({ role }) => role === "assistant").length;

      return scriptedTurn(model, stepCalls(index), `Step ${index} done.`);
    },
  });
}
