import { Schema } from "effect";
import { addUsage, eventStream, isWebTool, zeroUsage } from "./event-stream.ts";
import type { AgentReport, Tokens } from "./event-stream.ts";
import { isInfraFault, isNetworkFault, isUsageLimit } from "./reasons.ts";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const TokenUsage = Schema.Struct({
  input_tokens: Schema.optionalKey(Count),
  output_tokens: Schema.optionalKey(Count),
  cache_read_tokens: Schema.optionalKey(Count),
});
const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      event: Schema.String,
      step_update: Schema.optionalKey(
        Schema.Struct({
          step_index: Count,
          conversation_id: Schema.optionalKey(Schema.String),
          state: Schema.String,
          step_type: Schema.String,
          tool_name: Schema.optionalKey(Schema.String),
          usage: Schema.optionalKey(TokenUsage),
        }),
      ),
      result: Schema.optionalKey(
        Schema.Struct({
          status: Schema.String,
          error: Schema.optionalKey(Schema.String),
          usage: Schema.optionalKey(TokenUsage),
        }),
      ),
    }),
  ),
);

type Record = ReturnType<typeof decode>;

function tokens(usage: typeof TokenUsage.Type) {
  return {
    ...zeroUsage,
    input: usage.input_tokens ?? 0,
    output: usage.output_tokens ?? 0,
    cacheRead: usage.cache_read_tokens ?? 0,
  };
}

function resultIssue(result: Record["result"]): string | undefined {
  if (result === undefined) {
    return "no final result event";
  }
  if (result.status === "SUCCESS") {
    return undefined;
  }
  const detail = result.error?.trim() ?? "";
  return detail === "" ? `result status ${result.status}` : detail;
}

export function collectAgyEvents(model: string) {
  let result: Record["result"];
  const usageByStep = new Map<string, Tokens>();
  const web = new Set<string>();

  function step(update: NonNullable<Record["step_update"]>) {
    const key = `${update.conversation_id ?? ""}:${update.step_index}`;
    if (update.step_type === "tool" && isWebTool(update.tool_name ?? "")) {
      web.add(key);
    }
    if (update.state === "DONE" && update.usage !== undefined) {
      usageByStep.set(key, tokens(update.usage));
    }
  }

  const stream = eventStream((text) => {
    const record = decode(text);
    if (record.event === "step_update" && record.step_update !== undefined) {
      step(record.step_update);
    } else if (record.event === "result") {
      result = record.result;
    }
  });

  function usage(): Tokens {
    if (usageByStep.size === 0 && result?.usage !== undefined) {
      return tokens(result.usage);
    }
    let total = zeroUsage;
    for (const used of usageByStep.values()) {
      total = addUsage(total, used);
    }
    return total;
  }

  function report(): AgentReport {
    const error = resultIssue(result) ?? stream.issue();
    return {
      usage: usage(),
      models: [`agy/${model}`],
      error,
      infra: isInfraFault(error ?? ""),
      usageLimit: isUsageLimit(error ?? ""),
      networkDown: isNetworkFault(error ?? ""),
      retries: 0,
      webCalls: web.size,
    };
  }

  return { consume: stream.consume, report };
}
