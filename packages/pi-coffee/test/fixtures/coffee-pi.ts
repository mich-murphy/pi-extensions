import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import coffee from "../../index";
import { trackCaffeinate } from "./track-caffeinate";

const PROVIDER = "coffee-offline";
const COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

type Reply = "seed" | "error" | "threshold" | "aborted";

const REPLIES = {
  seed: { input: 1, stopReason: "stop" },
  error: { input: 1, stopReason: "error", errorMessage: "Connection error." },
  threshold: { input: 18_000, stopReason: "stop" },
  aborted: { input: 18_000, stopReason: "aborted" },
} as const;

function finish(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  model: Model<Api>,
  reply: Reply,
): void {
  const { input, ...outcome } = REPLIES[reply];
  const message: AssistantMessage = {
    api: model.api,
    provider: model.provider,
    model: model.id,
    role: "assistant",
    content: [{ type: "text", text: "Synthetic response" }],
    timestamp: Date.now(),
    usage: { ...COST, input, totalTokens: input, cost: { ...COST, total: 0 } },
    ...outcome,
  };
  const { stopReason } = outcome;
  stream.push({ type: "start", partial: { ...message, stopReason: "pending", content: [] } });
  stream.push(
    stopReason === "stop"
      ? { type: "done", reason: stopReason, message }
      : { type: "error", reason: stopReason, error: message },
  );
  stream.end();
}

async function finishAtBarrier(
  ctx: ExtensionContext | undefined,
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  model: Model<Api>,
  title: string,
  reply: Reply,
): Promise<void> {
  const confirmed = await ctx?.ui.confirm(title, "Release synthetic response", { timeout: 3500 });
  finish(stream, model, confirmed === true ? reply : "aborted");
}

function syntheticProvider(pi: ExtensionAPI): void {
  let ctx: ExtensionContext | undefined;
  let retries = 0;
  const finishRetry = (
    stream: ReturnType<typeof createAssistantMessageEventStream>,
    model: Model<Api>,
  ): void => {
    if (++retries === 1) {
      finish(stream, model, "error");
    } else {
      void finishAtBarrier(ctx, stream, model, "Coffee core retry in progress", "threshold");
    }
  };
  pi.on("agent_start", (_event, context) => {
    ctx = context;
  });
  pi.registerProvider(PROVIDER, {
    api: PROVIDER,
    apiKey: "synthetic-only",
    baseUrl: "offline://coffee-test",
    models: [
      {
        id: "scripted",
        name: "Coffee fixture",
        input: ["text"],
        reasoning: false,
        cost: COST,
        contextWindow: 20_000,
        maxTokens: 1024,
      },
    ],
    streamSimple: (model, context) => {
      const stream = createAssistantMessageEventStream();
      const task = JSON.stringify(context.messages.findLast(({ role }) => role === "user"));
      if (task.includes("RETRY_COFFEE")) {
        finishRetry(stream, model);
      } else if (task.includes("PRELUDE_RUN_COFFEE")) {
        void finishAtBarrier(ctx, stream, model, "Coffee run after compaction", "seed");
      } else {
        finish(stream, model, task.includes("ABORTED_COFFEE") ? "aborted" : "seed");
      }
      return stream;
    },
  });
}

export default function fixture(pi: ExtensionAPI): void {
  trackCaffeinate();
  coffee(pi);
  syntheticProvider(pi);
  pi.on("before_agent_start", (event) => {
    if (event.messageType === "user" && event.prompt.startsWith("FAILED_PREPARATION_COFFEE:")) {
      Object.assign(event.systemPromptOptions, { selectedTools: null });
    }
  });
  pi.on("session_before_compact", async ({ preparation, reason }, ctx) => {
    const complete = await ctx.ui.confirm(
      `Coffee ${reason} compaction in progress`,
      "Release synthetic summary",
      { timeout: 3500 },
    );
    if (!complete) {
      return { cancel: true };
    }
    return {
      compaction: {
        summary: "Synthetic summary",
        firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore,
      },
    };
  });
}
