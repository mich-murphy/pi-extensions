import { Schema } from "effect";
import type { RewriteInput } from "./contract.ts";
import {
  AssistantContent,
  assistantMetadata,
  StopReason,
  TextOrImages,
  toolMetadata,
  Usage,
} from "./message-shape.ts";

const SampleMessage = Schema.Union([
  Schema.Struct({
    role: Schema.Literal("user"),
    content: Schema.Union([Schema.String, TextOrImages]),
    timestamp: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    role: Schema.Literal("assistant"),
    content: AssistantContent,
    api: Schema.optionalKey(Schema.String),
    usage: Schema.optionalKey(Usage),
    stopReason: Schema.optionalKey(StopReason),
    ...assistantMetadata(Schema.JsonObject),
    provider: Schema.optionalKey(Schema.String),
    model: Schema.optionalKey(Schema.String),
    timestamp: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    role: Schema.Literal("toolResult"),
    content: TextOrImages,
    toolCallId: Schema.String,
    toolName: Schema.String,
    isError: Schema.optionalKey(Schema.Boolean),
    ...toolMetadata(Schema.Json, Schema.JsonObject),
    timestamp: Schema.optionalKey(Schema.Number),
  }),
]);

type SampleMessage = typeof SampleMessage.Type;

export const SampleRequest = Schema.Struct({
  model: Schema.optionalKey(Schema.NonEmptyString),
  context: Schema.optionalKey(
    Schema.Struct({
      systemPrompt: Schema.optionalKey(Schema.String),
      messages: Schema.optionalKey(Schema.Array(SampleMessage)),
      tools: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            name: Schema.NonEmptyString,
            description: Schema.optionalKey(Schema.String),
            parameters: Schema.optionalKey(Schema.JsonObject),
          }),
        ),
      ),
    }),
  ),
  options: Schema.optionalKey(
    Schema.Struct({
      reasoning: Schema.optionalKey(
        Schema.Literals([true, "minimal", "low", "medium", "high", "xhigh", "max"]),
      ),
      maxTokens: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
      sessionId: Schema.optionalKey(Schema.String),
      cacheRetention: Schema.optionalKey(Schema.Literals(["none", "short", "long"])),
    }),
  ),
});

export type SampleRequest = typeof SampleRequest.Type;

function piMessage(message: SampleMessage): SampleContext["messages"][number] {
  const timestamp = message.timestamp ?? 0;

  if (message.role === "user") {
    return { ...message, timestamp };
  }

  if (message.role === "toolResult") {
    return { ...message, isError: message.isError ?? false, timestamp };
  }

  return sampleAssistant(message, timestamp);
}

function sampleAssistant(
  message: Extract<SampleMessage, { role: "assistant" }>,
  timestamp: number,
): Extract<SampleContext["messages"][number], { role: "assistant" }> {
  return {
    ...message,
    api: message.api ?? "sample",
    provider: message.provider ?? "sample",
    model: message.model ?? "sample",
    usage: message.usage ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: message.stopReason ?? "stop",
    timestamp,
  };
}

type SampleContext = RewriteInput["request"]["context"];

export function sampleContext(
  context: SampleRequest["context"],
  sampleText: string,
): RewriteInput["request"]["context"] {
  const tools = context?.tools?.map(
    ({ name, description = "", parameters = { type: "object", properties: {} } }) => ({
      name,
      description,
      parameters,
    }),
  );

  return {
    messages: context?.messages?.map(piMessage) ?? [
      { role: "user", content: sampleText, timestamp: 0 },
    ],
    ...(context?.systemPrompt === undefined ? null : { systemPrompt: context.systemPrompt }),
    ...(tools === undefined ? null : { tools }),
  };
}
