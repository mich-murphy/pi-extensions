import { appendFileSync } from "node:fs";
import { env } from "node:process";
import { createAssistantMessageEventStream, getCurrentTools } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Message,
  Model,
  ToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const SEARCH_PREFIX = "SEARCH ";
const CODEMODE_PREFIX = "CODEMODE ";
const REPLY = "Noted.";

function lastUserText(messages: ReadonlyArray<Message>): string {
  const last = messages.at(-1);

  if (last?.role !== "user") {
    return "";
  }

  return typeof last.content === "string"
    ? last.content
    : last.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

function toolCallsFor(messages: ReadonlyArray<Message>): Array<ToolCall> {
  const text = lastUserText(messages);

  if (text.startsWith(SEARCH_PREFIX)) {
    return [
      {
        type: "toolCall",
        id: `call-${messages.length}`,
        name: "search_history",
        arguments: { query: text.slice(SEARCH_PREFIX.length) },
      },
    ];
  }

  if (text.startsWith(CODEMODE_PREFIX)) {
    return [
      {
        type: "toolCall",
        id: `call-${messages.length}`,
        name: "codemode",
        arguments: { code: text.slice(CODEMODE_PREFIX.length) },
      },
    ];
  }

  return [];
}

function codemodeSection(messages: ReadonlyArray<Message>): string | null {
  return (
    messages
      .flatMap((message) =>
        message.role === "system" &&
        message.sections !== undefined &&
        "codemode" in message.sections
          ? [message.sections.codemode ?? null]
          : [],
      )
      .at(-1) ?? null
  );
}

function recordTools(messages: ReadonlyArray<Message>): void {
  const record = env.SEARCH_RPC_RECORD;

  if (record !== undefined && record !== "") {
    const current = getCurrentTools(messages);
    appendFileSync(
      record,
      `${JSON.stringify({
        tools: current.map(({ name }) => name),
        descriptions: Object.fromEntries(
          current.map(({ name, description }) => [name, description]),
        ),
        codemode: codemodeSection(messages),
      })}\n`,
    );
  }
}

function pushToolCalls(
  stream: AssistantMessageEventStream,
  toolCalls: ReadonlyArray<ToolCall>,
  message: AssistantMessage,
): void {
  for (const [contentIndex, toolCall] of toolCalls.entries()) {
    stream.push({ type: "toolcall_start", contentIndex, partial: message });
    stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
  }
}

function pushText(stream: AssistantMessageEventStream, message: AssistantMessage): void {
  stream.push({ type: "text_start", contentIndex: 0, partial: message });
  stream.push({ type: "text_delta", contentIndex: 0, delta: REPLY, partial: message });
  stream.push({ type: "text_end", contentIndex: 0, content: REPLY, partial: message });
}

function reply(model: Model<Api>, messages: ReadonlyArray<Message>): AssistantMessageEventStream {
  recordTools(messages);
  const toolCalls = toolCallsFor(messages);
  const calling = toolCalls.length > 0;
  const message: AssistantMessage = {
    role: "assistant",
    content: calling ? toolCalls : [{ type: "text", text: REPLY }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { ...COST, totalTokens: 0, cost: { ...COST, total: 0 } },
    stopReason: calling ? "toolUse" : "stop",
    timestamp: Date.now(),
  };
  const stream = createAssistantMessageEventStream();

  queueMicrotask(() => {
    stream.push({ type: "start", partial: { ...message, content: [] } });

    if (calling) {
      pushToolCalls(stream, toolCalls, message);
    } else {
      pushText(stream, message);
    }

    stream.push({ type: "done", reason: calling ? "toolUse" : "stop", message });
    stream.end(message);
  });

  return stream;
}

export default function scriptedModel(pi: ExtensionAPI): void {
  pi.registerProvider("search-offline", {
    name: "Offline scripted model",
    baseUrl: "scripted://offline",
    apiKey: "scripted-offline",
    api: "history-scripted",
    models: [
      {
        id: "scripted",
        name: "Scripted",
        reasoning: false,
        input: ["text"],
        cost: COST,
        contextWindow: 200_000,
        maxTokens: 8192,
      },
    ],
    streamSimple: (model, context) => reply(model, context.messages),
  });
}
