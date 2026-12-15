import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

type Reply = Pick<AssistantMessage, "content" | "errorMessage"> & {
  stopReason: "toolUse" | "stop" | "error";
};

const writeMarker: ToolCall = {
  type: "toolCall",
  id: "write-marker",
  name: "write",
  arguments: { path: "offline-eval.txt", content: "The scripted model wrote this file.\n" },
};

const findBun: ToolCall = {
  type: "toolCall",
  id: "find-bun",
  name: "bash",
  arguments: { command: "command -v bun" },
};

function reply(tool: ToolCall, result: ToolResultMessage | undefined): Reply {
  if (result?.isError === true) {
    return {
      stopReason: "error",
      errorMessage: `The fixture ${tool.name} call failed`,
      content: [],
    };
  }
  if (result !== undefined) {
    return { stopReason: "stop", content: [{ type: "text", text: "The fixture tool ran." }] };
  }
  return { stopReason: "toolUse", content: [tool] };
}

export default function registerScript(pi: ExtensionAPI): void {
  pi.registerProvider("eval-offline", {
    name: "Offline eval fixture",
    baseUrl: "fixture://offline",
    apiKey: "offline",
    api: "eval-offline",
    models: ["script", "bash-bun"].map((id) => ({
      id,
      name: `Scripted model (${id})`,
      reasoning: false,
      input: ["text"],
      cost,
      contextWindow: 32_000,
      maxTokens: 4096,
    })),
    streamSimple(model, context) {
      const tool = model.id === "bash-bun" ? findBun : writeMarker;
      const result = context.messages.find((message) => message.role === "toolResult");
      const response = reply(tool, result);
      const message: AssistantMessage = {
        ...response,
        role: "assistant",
        provider: model.provider,
        model: model.id,
        api: model.api,
        usage: {
          input: 10,
          output: 2,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 12,
          cost: { ...cost, total: 0 },
        },
        timestamp: Date.now(),
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: { ...message, content: [], stopReason: "pending" } });
      if (response.stopReason === "error") {
        stream.push({ type: "error", reason: "error", error: message });
      } else {
        stream.push({ type: "done", reason: response.stopReason, message });
      }
      stream.end(message);
      return stream;
    },
  });
}
