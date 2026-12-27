import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AssistantMessage, Model, ToolCall } from "@earendil-works/pi-ai";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

export function scriptedTurn(
  model: Pick<Model<string>, "api" | "provider" | "id">,
  toolCalls: ReadonlyArray<ToolCall>,
  text: string,
  inputTokens = 1,
) {
  const stream = createAssistantMessageEventStream();
  const stopReason = toolCalls.length > 0 ? "toolUse" : "stop";

  const message: AssistantMessage = {
    role: "assistant",
    content: toolCalls.length > 0 ? [...toolCalls] : [{ type: "text", text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: inputTokens,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: inputTokens + 1,
      cost: ZERO_COST,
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
