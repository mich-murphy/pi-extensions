import { getCurrentTools } from "@earendil-works/pi-ai";
import type { Message, ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { scriptedTurn } from "../../../../test-support/scripted-turn.ts";

export const scriptedProviderId = "skills-e2e";
export const scriptedModelId = "scripted";

export type ProviderRequest = {
  model: { provider: string; id: string; name: string };
  messages: Array<Message>;
  tools: Array<string>;
};

export type ScriptedStep = ReadonlyArray<Pick<ToolCall, "name" | "arguments">>;
export type Script = (request: ProviderRequest, index: number) => ScriptedStep;

export function registerSkillsProvider(pi: ExtensionAPI, script: Script): void {
  let requestIndex = 0;
  pi.registerProvider(scriptedProviderId, {
    name: "Skills test provider",
    baseUrl: "scripted://offline",
    apiKey: "scripted-offline",
    api: "pi-skills-scripted",
    models: [
      { id: scriptedModelId, name: "Scripted" },
      { id: "scripted-v2", name: "Scripted V2" },
    ].map((model) => ({
      ...model,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 8192,
    })),
    streamSimple: (model, { messages }) => {
      const request = {
        model: { provider: model.provider, id: model.id, name: model.name },
        messages: structuredClone(messages),
        tools: getCurrentTools(messages).map(({ name }) => name),
      };
      const index = requestIndex++;
      const calls = script(request, index).map((call, i): ToolCall => ({
        ...call,
        type: "toolCall",
        id: `call-${index}-${i}`,
      }));
      return scriptedTurn(model, calls, `Step ${index} done.`);
    },
  });
}
