import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function parentModel(pi: ExtensionAPI) {
  pi.registerProvider("parent-only", {
    baseUrl: "offline://parent-only",
    apiKey: "test",
    api: "openai-completions",
    models: [
      {
        id: "missing",
        name: "Parent only",
        reasoning: false,
        input: ["text"],
        contextWindow: 2048,
        maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  });
}
