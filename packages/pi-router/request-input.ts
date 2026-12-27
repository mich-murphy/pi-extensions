import { contentText, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import type {
  ImageContent,
  Message,
  TextContent,
  ThinkingContent,
  ToolCall,
} from "@earendil-works/pi-ai";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { CONTENT_LIMIT } from "./contract.ts";
import type { ContentBlock, RuleMessage, RuleRequest } from "./contract.ts";

const ELLIPSIS = "…";

type ConversationMessage = Exclude<Message, { role: "system" }>;

export type RequestInputOptions = {
  readonly virtualModelId: string;
  readonly messages: ReadonlyArray<Message>;
  readonly reasoningRequested: boolean;
  readonly maxOutputTokens?: number;
  readonly hasSessionId: boolean;
};

function cut(text: string): string {
  return text.length > CONTENT_LIMIT
    ? `${text.slice(0, CONTENT_LIMIT - ELLIPSIS.length)}${ELLIPSIS}`
    : text;
}

function ruleBlock(block: TextContent | ThinkingContent | ImageContent | ToolCall): ContentBlock {
  if (block.type === "text") {
    return { type: "text", text: cut(block.text) };
  }

  if (block.type === "image") {
    return { type: "image", mimeType: block.mimeType, omittedData: true };
  }

  if (block.type === "toolCall") {
    return { type: "toolCall", name: block.name, id: block.id };
  }

  return {
    type: "thinking",
    text: cut(block.thinking),
    ...(block.redacted === undefined ? null : { redacted: block.redacted }),
  };
}

function ruleMessage(message: ConversationMessage): RuleMessage {
  const { timestamp } = message;

  if (message.role === "user") {
    return {
      role: "user",
      content:
        typeof message.content === "string"
          ? cut(message.content)
          : message.content.map((block) => ruleBlock(block)),
      timestamp,
    };
  }

  const content = message.content.map((block) => ruleBlock(block));

  if (message.role === "assistant") {
    return { role: "assistant", content, model: `${message.provider}/${message.model}`, timestamp };
  }

  return {
    role: "toolResult",
    content,
    toolCallId: message.toolCallId,
    toolName: message.toolName,
    isError: message.isError,
    timestamp,
  };
}

function lastUserText(conversation: ReadonlyArray<ConversationMessage>): string | undefined {
  for (let index = conversation.length - 1; index >= 0; index -= 1) {
    const message = conversation[index];

    if (message?.role === "user") {
      const text = contentText(message.content).trim();

      if (text !== "") {
        return cut(text);
      }
    }
  }

  return undefined;
}

function hasImage(message: ConversationMessage): boolean {
  return (
    typeof message.content !== "string" && message.content.some((block) => block.type === "image")
  );
}

function sumTokens(messages: ReadonlyArray<Message>): number {
  let tokens = 0;

  for (const message of messages) {
    tokens += estimateTokens(message);
  }

  return tokens;
}

export function buildRuleRequest(options: RequestInputOptions): RuleRequest {
  const messages = [...options.messages];
  const systemPrompt = getCurrentSystemPrompt(messages);
  const tools = getCurrentTools(messages);
  const system: Message = {
    role: "system",
    content: systemPrompt,
    ...(tools.length === 0 ? null : { toolsAdded: tools }),
    timestamp: 0,
  };
  const conversation = messages.filter((message) => message.role !== "system");
  const userText = lastUserText(conversation);

  return {
    model: options.virtualModelId,
    estimatedInputTokens: sumTokens([system, ...conversation]),
    messageCount: conversation.length,
    hasImages: conversation.some((message) => hasImage(message)),
    hasTools: tools.length > 0,
    toolNames: tools.map(({ name }) => name),
    reasoningRequested: options.reasoningRequested,
    ...(options.maxOutputTokens === undefined
      ? null
      : { maxOutputTokens: options.maxOutputTokens }),
    hasSessionId: options.hasSessionId,
    ...(userText === undefined ? null : { lastUserText: userText }),
    context: {
      ...(systemPrompt === "" ? null : { systemPrompt: cut(systemPrompt) }),
      messages: conversation.map((message) => ruleMessage(message)),
      ...(tools.length === 0
        ? null
        : { tools: tools.map(({ name, description }) => ({ name, description })) }),
    },
  };
}
