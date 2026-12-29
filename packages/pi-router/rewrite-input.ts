import { getCurrentSystemPrompt, getCurrentTools, toToolDeclaration } from "@earendil-works/pi-ai";
import type { Message, ModelThinkingLevel, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { Result, Schema } from "effect";
import type { RewriteInput, VirtualModel } from "./contract.ts";
import {
  AssistantContent,
  assistantMetadata,
  StopReason,
  TextOrImages,
  toolMetadata,
  Usage,
} from "./message-shape.ts";

type ConversationMessage = RewriteInput["request"]["context"]["messages"][number];

const readArguments = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

function normalizeMessage(message: ConversationMessage): ConversationMessage {
  if (message.role !== "assistant") {
    return message;
  }
  return {
    ...message,
    content: message.content.map((block) =>
      block.type === "toolCall"
        ? { ...block, arguments: readArguments(JSON.stringify(block.arguments)) }
        : block,
    ),
  };
}

export function buildRewriteInput(job: {
  model: string;
  messages: ReadonlyArray<Message>;
  reasoning: ModelThinkingLevel;
  options?: SimpleStreamOptions | undefined;
  profile: Pick<VirtualModel, "id" | "max_thinking_level" | "rewrite_rules">;
}): RewriteInput & { profile: NonNullable<RewriteInput["profile"]> } {
  const { model, reasoning, options, profile } = job;
  const { messages } = job;
  const sessionId = options?.sessionId;
  const systemPrompt = getCurrentSystemPrompt(messages);
  const tools = getCurrentTools(messages).map((tool) => toToolDeclaration(tool));
  return structuredClone({
    request: {
      model,
      context: {
        messages: messages.flatMap((message) =>
          message.role === "system" ? [] : [normalizeMessage(message)],
        ),
        ...(systemPrompt === "" ? null : { systemPrompt }),
        ...(tools.length === 0 ? null : { tools }),
      },
      options: {
        ...(reasoning === "off" ? null : { reasoning }),
        ...(sessionId === undefined || sessionId === "" ? null : { sessionId }),
        ...(options?.maxTokens === undefined ? null : { maxTokens: options.maxTokens }),
        ...(options?.cacheRetention === undefined
          ? null
          : { cacheRetention: options.cacheRetention }),
      },
    },
    profile: {
      id: profile.id,
      maxThinkingLevel: profile.max_thinking_level,
      contextRewritingComponents: profile.rewrite_rules,
    },
  });
}

export function rebuildMessages(context: RewriteInput["request"]["context"]): Array<Message> {
  return [
    {
      role: "system",
      content: context.systemPrompt ?? "",
      toolsAdded: [...(context.tools ?? [])],
      timestamp: 0,
    },
    ...context.messages,
  ];
}

const Conversation = Schema.Union([
  Schema.Struct({
    role: Schema.Literal("user"),
    content: Schema.Union([Schema.String, TextOrImages]),
    timestamp: Schema.Finite,
  }),
  Schema.Struct({
    role: Schema.Literal("assistant"),
    content: AssistantContent,
    timestamp: Schema.Finite,
    api: Schema.String,
    provider: Schema.String,
    model: Schema.String,
    usage: Usage,
    stopReason: StopReason,
    ...assistantMetadata(Schema.Unknown),
  }),
  Schema.Struct({
    role: Schema.Literal("toolResult"),
    content: TextOrImages,
    timestamp: Schema.Finite,
    toolCallId: Schema.String,
    toolName: Schema.String,
    isError: Schema.Boolean,
    ...toolMetadata(Schema.Unknown, Schema.Unknown),
  }),
]);

const hasConversationShape = Schema.is(Schema.toEncoded(Conversation));

function isConversationMessage(value: unknown): value is ConversationMessage {
  return hasConversationShape(value);
}

function orphanKey(message: Extract<ConversationMessage, { role: "toolResult" }>): string {
  return JSON.stringify([message.toolCallId, message.toolName, message.timestamp]);
}

function pendingCalls(message: Exclude<ConversationMessage, { role: "toolResult" }>) {
  if (message.role !== "assistant" || ["aborted", "error"].includes(message.stopReason)) {
    return new Map<string, string>();
  }
  return new Map(
    message.content.flatMap((block) => (block.type === "toolCall" ? [[block.id, block.name]] : [])),
  );
}

function orphaned(messages: ReadonlyArray<ConversationMessage>): Array<string> {
  let outstanding = new Map<string, string>();
  const orphans: Array<string> = [];
  for (const message of messages) {
    if (message.role !== "toolResult") {
      outstanding = pendingCalls(message);
    } else if (outstanding.get(message.toolCallId) === message.toolName) {
      outstanding.delete(message.toolCallId);
    } else {
      orphans.push(orphanKey(message));
    }
  }
  return orphans;
}

function containsNewOrphan(
  original: ReadonlyArray<ConversationMessage>,
  replacement: ReadonlyArray<ConversationMessage>,
): boolean {
  const available = new Map<string, number>();
  for (const key of orphaned(original)) {
    available.set(key, (available.get(key) ?? 0) + 1);
  }
  for (const key of orphaned(replacement)) {
    const count = available.get(key) ?? 0;
    if (count === 0) {
      return true;
    }
    available.set(key, count - 1);
  }
  return false;
}

const isObject = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

export function readRewriteOutput(
  original: RewriteInput["request"]["context"],
  value: unknown,
): Result.Result<RewriteInput["request"]["context"], string> {
  if (!isObject(value)) {
    return Result.fail("Return messages or systemPrompt.");
  }
  const { messages: replacement, systemPrompt: prompt } = value;
  if (replacement === undefined && prompt === undefined) {
    return Result.fail("Return messages or systemPrompt.");
  }
  const messages = replacement === undefined ? original.messages : replacement;
  const systemPrompt = prompt === undefined ? original.systemPrompt : prompt;
  if (systemPrompt !== undefined && typeof systemPrompt !== "string") {
    return Result.fail("systemPrompt must be a string.");
  }
  if (
    !Array.isArray(messages) ||
    messages.length === 0 ||
    !messages.every((message) => isConversationMessage(message))
  ) {
    return Result.fail("messages must be a non-empty Pi conversation.");
  }
  if (containsNewOrphan(original.messages, messages)) {
    return Result.fail("Every tool result must follow its tool call.");
  }
  return Result.succeed({
    messages,
    ...(original.tools === undefined ? null : { tools: original.tools }),
    ...(systemPrompt === undefined ? null : { systemPrompt }),
  });
}

function withoutLocalCopies(message: ConversationMessage): ConversationMessage {
  if (message.role === "toolResult") {
    const { details: _details, nestedCalls: _nestedCalls, ...sent } = message;
    return sent;
  }
  if (message.role === "assistant") {
    const {
      errorMessage: _error,
      diagnostics: _diagnostics,
      rawStopReason: _raw,
      ...sent
    } = message;
    return {
      ...sent,
      content: sent.content.map((block) => {
        if (block.type !== "toolCall") {
          return block;
        }
        const { argumentsError: _argumentsError, ...call } = block;
        return call;
      }),
    };
  }
  return message;
}

export function outgoingMessages(
  context: RewriteInput["request"]["context"],
  original?: ReadonlyArray<Message>,
): Array<Message> {
  if (original?.some(({ role }) => role === "system") !== true) {
    return rebuildMessages({ ...context, messages: context.messages.map(withoutLocalCopies) });
  }
  return original.map((message) =>
    message.role === "system"
      ? {
          ...message,
          ...(message.toolsAdded === undefined
            ? null
            : { toolsAdded: message.toolsAdded.map((tool) => toToolDeclaration(tool)) }),
        }
      : withoutLocalCopies(message),
  );
}
