import { Option, Result, Schema } from "effect";
import type { TriageUsage, TriageVerdict } from "./ledger.ts";
import { decodeVerdict, MAX_INVALID_VERDICTS, TRIAGE_TOOL } from "./triage-verdict.ts";

export type StreamState = {
  readonly verdict: TriageVerdict | undefined;
  readonly invalid: number;
  readonly usage: TriageUsage | undefined;
};

export const EMPTY_STREAM: StreamState = { verdict: undefined, invalid: 0, usage: undefined };

const Tokens = Schema.Number;

const MessageEnd = Schema.Struct({
  type: Schema.Literal("message_end"),
  message: Schema.Struct({
    role: Schema.Literal("assistant"),
    usage: Schema.Struct({
      input: Tokens,
      output: Tokens,
      cacheRead: Tokens,
      cacheWrite: Tokens,
      totalTokens: Tokens,
      cost: Schema.Struct({ total: Tokens }),
    }),
  }),
});

const ToolEnd = Schema.Struct({
  type: Schema.Literal("tool_execution_end"),
  toolName: Schema.Literal(TRIAGE_TOOL),
  isError: Schema.Boolean,
  result: Schema.Unknown,
});

const VerdictDetails = Schema.Struct({
  details: Schema.Struct({ valid: Schema.Literal(true), verdict: Schema.Unknown }),
});

const decodeLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([MessageEnd, ToolEnd])),
);
const decodeDetails = Schema.decodeUnknownOption(VerdictDetails);

function addUsage(
  total: TriageUsage | undefined,
  usage: typeof MessageEnd.Type.message.usage,
): TriageUsage {
  const base = total ?? {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: 0,
  };

  return {
    input: base.input + usage.input,
    output: base.output + usage.output,
    cacheRead: base.cacheRead + usage.cacheRead,
    cacheWrite: base.cacheWrite + usage.cacheWrite,
    totalTokens: base.totalTokens + usage.totalTokens,
    cost: base.cost + usage.cost.total,
  };
}

function verdictOf(result: unknown): TriageVerdict | undefined {
  const details = Option.getOrUndefined(decodeDetails(result));

  return details === undefined
    ? undefined
    : Result.getOrUndefined(decodeVerdict(details.details.verdict));
}

export function gaveUp(state: StreamState): boolean {
  return state.verdict === undefined && state.invalid >= MAX_INVALID_VERDICTS;
}

export function foldEvent(state: StreamState, line: string): StreamState {
  const event = Option.getOrUndefined(decodeLine(line));

  if (event === undefined || state.verdict !== undefined || gaveUp(state)) {
    return state;
  }

  if (event.type === "message_end") {
    return { ...state, usage: addUsage(state.usage, event.message.usage) };
  }

  const verdict = event.isError ? undefined : verdictOf(event.result);

  return verdict === undefined ? { ...state, invalid: state.invalid + 1 } : { ...state, verdict };
}
