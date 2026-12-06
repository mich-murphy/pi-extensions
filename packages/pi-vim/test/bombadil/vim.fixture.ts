import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ACCEPTED, SENTINEL } from "./vim-submit.ts";

const COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function acceptedSentinel(context: Context): boolean {
  const last = context.messages.at(-1);

  if (last?.role !== "user") {
    return false;
  }

  if (typeof last.content === "string") {
    return last.content === SENTINEL;
  }

  const first = last.content[0];

  return last.content.length === 1 && first?.type === "text" && first.text === SENTINEL;
}

function scriptedReply(model: Model<Api>, context: Context) {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    content: [{ type: "text", text: acceptedSentinel(context) ? ACCEPTED : "Offline reply." }],
    stopReason: "stop",
    usage: { ...COST, totalTokens: 0, cost: { ...COST, total: 0 } },
  };

  queueMicrotask(() => {
    stream.push({ type: "start", partial: { ...message, content: [] } });
    stream.push({ type: "done", reason: "stop", message });
    stream.end(message);
  });

  return stream;
}

export default function vimFixture(pi: ExtensionAPI): void {
  pi.registerProvider("vim-scripted", {
    baseUrl: "offline://vim-scripted",
    apiKey: "offline-not-a-credential",
    api: "offline-vim",
    models: [
      {
        id: "vim",
        name: "Scripted Vim acceptance",
        reasoning: false,
        input: ["text"],
        contextWindow: 200_000,
        maxTokens: 1024,
        cost: COST,
      },
    ],
    streamSimple: scriptedReply,
  });
  pi.on("session_start", async (_event, ctx) => {
    const model = ctx.modelRegistry.find("vim-scripted", "vim");

    if (model === undefined || !(await pi.setModel(model))) {
      throw new Error("Offline Vim model not selected");
    }
  });
}
