import { appendFileSync } from "node:fs";
import { env } from "node:process";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { USAGE_LIMIT_CHANNEL } from "../../../shared/usage-limit";
import { registerRetry } from "../../retry";

const PROVIDER = "retry-offline";
const COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function reply(model: Model<Api>, failed: boolean) {
  const message: AssistantMessage = {
    api: model.api,
    provider: model.provider,
    model: model.id,
    role: "assistant",
    content: [{ type: "text", text: failed ? "FAILED_OFFLINE_ATTEMPT" : "Recovered offline" }],
    timestamp: Date.now(),
    usage: { ...COST, totalTokens: 0, cost: { ...COST, total: 0 } },
    stopReason: failed ? "error" : "stop",
  };
  if (failed) {
    message.errorMessage = "Connection error.";
  }
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "start", partial: { ...message, stopReason: "pending", content: [] } });
  stream.push(
    failed
      ? { type: "error", reason: "error", error: message }
      : { type: "done", reason: "stop", message },
  );
  stream.end();
  return stream;
}

function syntheticProvider(pi: ExtensionAPI): void {
  const record = env.RETRY_RPC_RECORD;
  if (record === undefined) {
    throw new Error("Missing synthetic request record path");
  }
  let requests = 0;
  pi.registerProvider(PROVIDER, {
    api: PROVIDER,
    apiKey: "synthetic-only",
    baseUrl: "offline://retry-test",
    models: [
      {
        id: "scripted",
        name: "Retry RPC fixture",
        input: ["text"],
        reasoning: false,
        cost: COST,
        contextWindow: 200_000,
        maxTokens: 1024,
      },
    ],
    streamSimple: (model, context) => {
      const index = ++requests;
      appendFileSync(record, `${JSON.stringify(context.messages)}\n`);
      if (index === 1 && env.RETRY_RPC_CASE === "abort") {
        pi.events.emit(USAGE_LIMIT_CHANNEL, { provider: PROVIDER, resetsAt: 1 });
      }
      return reply(model, index <= (env.RETRY_RPC_CASE === "core" ? 2 : 1));
    },
  });
}

function controlledRetry(pi: ExtensionAPI) {
  const timers = new Set<() => void>();
  let now = 0;
  registerRetry(pi, {
    now: () => now,
    monotonicNow: () => now,
    every: (_interval, tick) => {
      timers.add(tick);
      return () => {
        timers.delete(tick);
      };
    },
    after: (_delay, fire) => {
      const once = () => {
        timers.delete(once);
        fire();
      };
      timers.add(once);
      return () => {
        timers.delete(once);
      };
    },
    random: () => 0,
    formatTime: String,
    writeStderr: (line) => {
      process.stderr.write(line);
    },
  });
  return async (ctx: ExtensionContext) => {
    if (
      await ctx.ui.confirm("Advance synthetic retry clock", String(timers.size), { timeout: 4000 })
    ) {
      now = 1000;
      for (const tick of timers) {
        tick();
      }
      ctx.ui.notify("Synthetic tick completed");
    }
  };
}

export default function fixture(pi: ExtensionAPI): void {
  syntheticProvider(pi);
  const tick = controlledRetry(pi);
  if (env.RETRY_RPC_CASE === "abort") {
    pi.on("agent_before_settle", async (event, ctx) => {
      if (event.outcome === "error") {
        await ctx.ui.confirm("Release settlement barrier", "Abort while the boundary is open", {
          timeout: 4000,
        });
      }
    });
  }
  let settled = false;
  pi.on("agent_settled", (_event, ctx) => {
    if (settled) {
      return;
    }
    settled = true;
    void tick(ctx);
  });
}
