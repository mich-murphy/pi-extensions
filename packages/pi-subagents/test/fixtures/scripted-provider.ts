import { appendFileSync } from "node:fs";
import { createAssistantMessageEventStream, getCurrentTools } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  SimpleStreamOptions,
  ToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { Type } from "typebox";
import { CODEMODE_TOOL, REPLY_TOOL, TEXT } from "../../contract.ts";

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const testTask = Schema.Struct({ mode: Schema.String, code: Schema.optionalKey(Schema.String) });

function log(line: string) {
  const path = process.env.SUBAGENTS_B_LOG;
  if (path !== undefined) {
    appendFileSync(path, `${line}\n`);
  }
}

const call = (name: string, args: ToolCall["arguments"]): ToolCall => ({
  type: "toolCall",
  id: `${name}-${Date.now()}`,
  name,
  arguments: args,
});

function messagesAsText(content: Context["messages"][number]["content"] | undefined) {
  if (typeof content === "string") {
    return content;
  }
  return content?.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("") ?? "";
}

const extractTask = (text: string) => text.slice(text.indexOf("\n") + 1);
const decodeTask = Schema.decodeUnknownOption(Schema.fromJsonString(testTask));

function codemodeCall(code: string | undefined, available: ReadonlyArray<string>) {
  return code !== undefined && available.includes(CODEMODE_TOOL)
    ? [call(CODEMODE_TOOL, { code })]
    : [];
}

function scriptedTools(taskText: string, available: ReadonlyArray<string>) {
  const task = decodeTask(taskText);
  if (task._tag === "None") {
    return [];
  }
  if (task.value.mode === "reply") {
    return [call(REPLY_TOOL, { value: 42 }), call("step", {})];
  }
  return codemodeCall(task.value.code, available);
}

function retryReply(messages: Context["messages"], taskText: string) {
  return taskText === TEXT.askReply &&
    messages.some(
      (msg) => msg.role === "user" && messagesAsText(msg.content).includes("retry-reply"),
    )
    ? [call(REPLY_TOOL, { value: 84 })]
    : [];
}

function toolResults(messages: Context["messages"], after: number) {
  return messages
    .slice(after + 1)
    .flatMap((message) => (message.role === "toolResult" ? [messagesAsText(message.content)] : []));
}

function closingContent(calls: ReadonlyArray<ToolCall>): AssistantMessage["content"] {
  return calls.some(({ name }) => name === "step")
    ? [{ type: "text", text: "closing words" }, ...calls]
    : [...calls];
}

let requests = 0;

function scripted(model: Model<Api>, context: Context, options?: SimpleStreamOptions) {
  log(`provider:${process.pid}`);
  log(`choice:${model.id}:${options?.reasoning ?? "off"}`);
  const lastUser = context.messages.findLastIndex(({ role }) => role === "user");
  const taskText = extractTask(messagesAsText(context.messages[lastUser]?.content));
  const transformed = taskText.endsWith(" ");
  if (transformed) {
    log("transformed task reached provider");
  }
  const failure = ++requests === 1 && taskText.includes('"transient-failure"');
  const results = toolResults(context.messages, lastUser);
  const userMessages = context.messages.filter(({ role }) => role === "user").length;
  const tools = getCurrentTools(context.messages)
    .map(({ name }) => name)
    .toSorted();
  const calls =
    results.length === 0
      ? [...scriptedTools(taskText, tools), ...retryReply(context.messages, taskText)]
      : [];
  const stream = createAssistantMessageEventStream();
  const reply: Pick<AssistantMessage, "content" | "errorMessage"> & {
    stopReason: "aborted" | "error" | "stop" | "toolUse";
  } = {
    stopReason: "stop",
    content: [{ type: "text", text: JSON.stringify({ tools, results, userMessages }) }],
  };
  if (taskText.includes('"provider-abort"')) {
    reply.stopReason = "aborted";
    reply.content = [];
  } else if (failure) {
    reply.stopReason = "error";
    reply.content = [];
    reply.errorMessage = "HTTP 503 Service Unavailable";
  } else if (calls.length > 0) {
    reply.stopReason = "toolUse";
    reply.content = closingContent(calls);
  }
  const { stopReason } = reply;
  const message: AssistantMessage = {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    ...reply,
    timestamp: Date.now(),
    usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
  };
  queueMicrotask(() => {
    stream.push({ type: "start", partial: { ...message, content: [] } });
    stream.push(
      stopReason === "error" || stopReason === "aborted"
        ? { type: "error", reason: stopReason, error: message }
        : { type: "done", reason: stopReason, message },
    );
    stream.end(message);
  });
  return stream;
}

export default function scriptedProvider(pi: ExtensionAPI) {
  pi.registerProvider("fixture", {
    api: "subagents-fixture",
    apiKey: "not-a-real-key",
    baseUrl: "offline://subagents-fixture",
    models: [
      {
        id: "one",
        name: "Fixture",
        reasoning: false,
        input: ["text"],
        cost,
        contextWindow: 40_000,
        maxTokens: 8096,
      },
      {
        id: "two",
        name: "Fixture with thinking",
        reasoning: true,
        input: ["text"],
        cost,
        contextWindow: 40_000,
        maxTokens: 8096,
      },
    ],
    streamSimple: scripted,
  });
  if (process.env.SUBAGENTS_B_TRANSFORM === "1") {
    pi.on("input", ({ text }) => ({ action: "transform", text: `${text} ` }));
  }
  pi.registerTool({
    name: "step",
    label: "step",
    description: "Record that another tool ran in this step.",
    parameters: Type.Object({}),
    async execute() {
      log("same-step");
      return { content: [{ type: "text", text: "same step finished" }], details: {} };
    },
  });
}
