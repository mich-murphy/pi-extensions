import type { Message, ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { scriptedTurn } from "../../../../test-support/scripted-turn.ts";
import { FAIL_ERROR, FAIL_TOOL, MODEL, planFor, PROVIDER, REPORT } from "./feedback-prompts.ts";

const FEEDBACK_TOOL = "harness_feedback";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function promptText(message: Message | undefined): string {
  if (message?.role !== "user") {
    return "";
  }

  return typeof message.content === "string"
    ? message.content
    : message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function nextCall(messages: ReadonlyArray<Message>): ToolCall | undefined {
  const start = messages.findLastIndex((message) => message.role === "user");
  const plan = planFor(promptText(messages[start]).trim());
  const step = messages.slice(start + 1).filter((message) => message.role === "assistant").length;
  const chosen = plan[step];

  if (chosen === undefined) {
    return undefined;
  }

  return {
    type: "toolCall",
    id: `call-${messages.length}-${step}`,
    name: chosen === "fail" ? FAIL_TOOL : FEEDBACK_TOOL,
    arguments: chosen === "fail" ? {} : { ...REPORT },
  };
}

export default function feedbackModel(pi: ExtensionAPI): void {
  pi.registerTool({
    name: FAIL_TOOL,
    label: "Feedback Bombadil failure",
    description: "Always fails, so pi-feedback records a signal.",
    parameters: Type.Object({}),
    execute: async () => ({
      content: [{ type: "text", text: FAIL_ERROR }],
      details: {},
      isError: true,
    }),
  });

  pi.registerProvider(PROVIDER, {
    name: "Offline scripted feedback model",
    baseUrl: "scripted://offline",
    apiKey: "scripted-offline",
    api: "feedback-bombadil",
    models: [
      {
        id: MODEL,
        name: "Scripted",
        reasoning: false,
        input: ["text"],
        cost: ZERO_COST,
        contextWindow: 200_000,
        maxTokens: 8192,
      },
    ],
    streamSimple: (model, context) => {
      const call = nextCall(context.messages);

      return scriptedTurn(model, call === undefined ? [] : [call], "Done.");
    },
  });
}
