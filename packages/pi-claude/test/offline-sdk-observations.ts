import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { subscriptionEnvironment } from "../sdk/subscription-environment";
import { attemptSchema, offlineApiKey } from "./offline-sdk-transport";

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

export function offlineEnvironment(baseUrl: string) {
  return {
    ...subscriptionEnvironment(),
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_API_KEY: offlineApiKey,
  };
}
