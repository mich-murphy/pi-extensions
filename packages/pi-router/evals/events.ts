import { Schema } from "effect";
import { addUsage, eventStream, isWebTool, zeroUsage } from "./event-stream.ts";
import type { AgentReport } from "./event-stream.ts";
import { isInfraFault, isNetworkFault, isUsageLimit } from "./reasons.ts";
import { Usage } from "./result.ts";

const event = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.String,
    message: Schema.optionalKey(Schema.Unknown),
    success: Schema.optionalKey(Schema.Boolean),
    errorMessage: Schema.optionalKey(Schema.String),
    finalError: Schema.optionalKey(Schema.String),
    aborted: Schema.optionalKey(Schema.Boolean),
    toolName: Schema.optionalKey(Schema.String),
  }),
);
const assistant = Schema.Struct({
  role: Schema.Literal("assistant"),
  provider: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  usage: Usage,
  stopReason: Schema.String,
  errorMessage: Schema.optionalKey(Schema.String),
});
const decodeEvent = Schema.decodeUnknownSync(event);
const decodeAssistant = Schema.decodeUnknownResult(assistant);
const infrastructureEvents = new Set([
  "network_error",
  "provider_error",
  "auth_error",
  "usage_limit",
]);

function failedEvent(record: typeof event.Type): boolean {
  return (
    infrastructureEvents.has(record.type) ||
    record.type === "error" ||
    (record.type === "auto_retry_end" && record.success === false) ||
    (record.type === "compaction_end" && Boolean(record.errorMessage)) ||
    (record.type === "agent_settled" && record.aborted === true)
  );
}

function eventDetail(record: typeof event.Type): string {
  const text = typeof record.message === "string" ? record.message : "";
  return (record.finalError ?? record.errorMessage ?? text).trim();
}

type Failure = { reason: string; infra: boolean; usageLimit: boolean };

function failureReason(previous: Failure | undefined, type: string, detail: string): string {
  return detail === "" ? (previous?.reason ?? type) : detail;
}

function infraFailure(previous: Failure | undefined, reason: string, infra: boolean): boolean {
  return infra || isInfraFault(reason) || previous?.infra === true;
}

function usageLimitFailure(previous: Failure | undefined, type: string, reason: string): boolean {
  return type === "usage_limit" || isUsageLimit(reason) || previous?.usageLimit === true;
}

export function collectEvents() {
  let failure: Failure | undefined;
  let networkDown = false;
  let retries = 0;
  let webCalls = 0;
  let usage = zeroUsage;
  const models = new Set<string>();

  function failed(type: string, detail: string, infra: boolean): void {
    const reason = failureReason(failure, type, detail);
    failure = {
      reason,
      infra: infraFailure(failure, reason, infra),
      usageLimit: usageLimitFailure(failure, type, reason),
    };
  }

  function assistantMessage(message: unknown): void {
    const decoded = decodeAssistant(message);
    if (decoded._tag !== "Success") {
      return;
    }
    const { usage: used, provider, model, stopReason, errorMessage } = decoded.success;
    usage = addUsage(usage, used);
    models.add(`${provider}/${model}`);
    const detail = errorMessage?.trim() ?? "";
    networkDown ||= isNetworkFault(detail);
    if (stopReason === "error" || stopReason === "aborted" || detail !== "") {
      failed(`assistant stopped: ${stopReason}`, detail, stopReason === "error");
    } else {
      failure = undefined;
    }
  }

  function line(text: string): void {
    const record = decodeEvent(text);
    if (record.type === "message_end") {
      assistantMessage(record.message);
    } else if (record.type === "tool_execution_start") {
      webCalls += Number(isWebTool(record.toolName ?? ""));
    } else {
      otherEvent(record);
    }
  }

  function otherEvent(record: typeof event.Type): void {
    const detail = eventDetail(record);
    if (record.type === "auto_retry_start") {
      retries++;
      failed(record.type, detail, true);
    } else if (failedEvent(record)) {
      failed(record.type, detail, infrastructureEvents.has(record.type));
    } else if (record.type !== "summarization_retry_scheduled") {
      return;
    }
    networkDown ||= record.type === "network_error" || isNetworkFault(detail);
  }

  const stream = eventStream(line);
  return {
    consume: stream.consume,
    report: (): AgentReport => ({
      usage,
      models: [...models],
      error:
        failure?.reason ??
        stream.issue() ??
        (models.size === 0 ? "no completed assistant message" : undefined),
      infra: failure?.infra ?? false,
      usageLimit: failure?.usageLimit ?? false,
      retries,
      webCalls,
      networkDown,
    }),
  };
}
