import { setTimeout as delay } from "node:timers/promises";
import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { BridgeEvent } from "../bridge";
import { subscriptionEnvironment } from "../sdk/subscription-environment";
import { attemptSchema, offlineApiKey } from "./offline-sdk-transport";

const CLEANUP_LIMIT_MS = 2000;

export const ledgerSchema = z.object({ count: z.number(), attempts: z.array(attemptSchema) });

export const resultSchema = z.object({
  numTurns: z.number(),
  isError: z.boolean(),
  terminal: z.enum(["tool_deferred", "hook_stopped", "completed", "other"]),
  stop: z.enum([
    "tool_deferred",
    "tool_use",
    "end_turn",
    "max_tokens",
    "model_context_window_exceeded",
    "other",
  ]),
  models: z.number(),
  mainPrompt: z.number(),
  modelPrompt: z.number(),
});

export function summarizeResult(message: SDKResultMessage) {
  const { usage, modelUsage } = message;
  const modelEntries = Object.values(modelUsage);

  return resultSchema.parse({
    numTurns: message.num_turns,
    isError: message.is_error,
    terminal: resultSchema.shape.terminal.safeParse(message.terminal_reason).data ?? "other",
    stop: resultSchema.shape.stop.safeParse(message.stop_reason).data ?? "other",
    models: modelEntries.length,
    mainPrompt:
      usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens,
    modelPrompt: modelEntries.reduce(
      (sum, item) =>
        sum + item.inputTokens + item.cacheCreationInputTokens + item.cacheReadInputTokens,
      0,
    ),
  });
}

export async function eventsThroughTerminal(
  events: AsyncIterable<BridgeEvent>,
  cleanups: Array<Promise<void>>,
): Promise<Array<BridgeEvent>> {
  const seen: Array<BridgeEvent> = [];
  const terminal = Promise.withResolvers<undefined>();
  const consume = async () => {
    for await (const event of events) {
      seen.push(event);

      if (event.type === "done" || event.type === "tool_calls" || event.type === "failed") {
        terminal.resolve(undefined);
        return;
      }
    }
  };

  const consumed = consume();
  cleanups.push(consumed);
  await Promise.race([terminal.promise, consumed]);

  return seen;
}

export async function joinCleanups(cleanups: ReadonlyArray<Promise<void>>): Promise<void> {
  await Promise.race([Promise.allSettled(cleanups), delay(CLEANUP_LIMIT_MS)]);
}

export function offlineEnvironment(baseUrl: string) {
  return {
    ...subscriptionEnvironment(),
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_API_KEY: offlineApiKey,
  };
}
