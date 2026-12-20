import { env } from "node:process";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { scriptedTurn } from "../../../../test-support/scripted-turn";

export default function scriptedProvider(pi: ExtensionAPI): void {
  let requests = 0;
  const body = env.DIAGRAMS_RPC_REPLY;
  pi.registerProvider("diagrams-offline", {
    api: "diagrams-offline",
    apiKey: "offline-test-key",
    baseUrl: "scripted://offline",
    models: [
      {
        id: "scripted",
        name: "Diagrams RPC fixture",
        input: ["text"],
        reasoning: false,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 1024,
      },
    ],
    streamSimple: (model, context) => {
      requests += 1;
      const prompt = getCurrentSystemPrompt(context.messages) ?? "";
      const guidance =
        /<pi-diagrams>[\s\S]*?56[\s\S]*?flowchart TD[\s\S]*?accTitle[\s\S]*?accDescr[\s\S]*?gantt[\s\S]*?quadrantChart[\s\S]*?list or table[\s\S]*?<\/pi-diagrams>/u.test(
          prompt,
        );
      const last = context.messages.at(-1);
      const nudge =
        last?.role === "user" &&
        typeof last.content !== "string" &&
        last.content.some(
          (part) =>
            part.type === "text" &&
            part.text.includes("Diagram 1 (flowchart TB): needs 74 columns"),
        );
      const text =
        requests <= 2
          ? `${body}\n\nRequest ${requests}: guidance=${guidance}; nudge=${nudge}`
          : "Unexpected third request";

      return scriptedTurn(model, [], text);
    },
  });
}
