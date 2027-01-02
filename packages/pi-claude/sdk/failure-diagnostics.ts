import { Match } from "effect";
import type { Types } from "effect";
import { isOneOf } from "../../shared/is-one-of.ts";
import { writeRedirectedDiagnostic } from "../diagnostic-output";
import type {
  SdkQueryError,
  SdkResultError,
  SdkStreamInterruptedError,
  SdkTurnFailure,
} from "./errors";
import { effectiveResultCategory, safeTerminalReason } from "./result-failure";

type SdkFailureKind =
  | "authentication"
  | "cancelled"
  | "defect"
  | "internal-continuation"
  | "host-sleep"
  | "network"
  | "protocol"
  | "provider"
  | "rate-limit"
  | "server-error"
  | "stream-interrupted"
  | "timeout"
  | "tool-contract"
  | "usage-limit";

type SdkFailureDiagnostic = {
  readonly schemaVersion: 1;
  readonly kind: SdkFailureKind;
  readonly errorTag: SdkTurnFailure["_tag"];
  readonly operation?: SdkQueryError["operation"];
  readonly terminalReason?: string;
  readonly toolContract?: "naming" | "schema";
  readonly streamInterruption?: SdkStreamInterruptedError["evidence"];
};

const TEXT_KINDS: ReadonlyArray<readonly [kind: SdkFailureKind, pattern: RegExp]> = [
  [
    "usage-limit",
    /(?:credits_required|extra usage|individual spend limit|out of (?:extra )?usage|usage limit)/iu,
  ],
  ["host-sleep", /(?:computer|host|machine).{0,40}(?:went to sleep|slept|sleep mid-response)/iu],
  ["timeout", /(?:deadline exceeded|request timed out|timed out|timeout)/iu],
  [
    "network",
    /(?:can't reach the API server|dns|econnrefused|econnreset|enotfound|network|fetch failed|socket hang up)/iu,
  ],
  ["cancelled", /(?:abort|cancelled|canceled|interrupted)/iu],
];

function textKind(text: string): SdkFailureKind {
  return TEXT_KINDS.find(([, pattern]) => pattern.test(text))?.[0] ?? "provider";
}

const REASONS_EXPLAINED_BY_TEXT: ReadonlySet<SdkQueryError["reason"]["_tag"]> = new Set([
  "ProcessExited",
  "ProcessKilled",
  "Unclassified",
]);

function queryFailureKind({ cause, reason }: SdkQueryError): SdkFailureKind {
  if (reason._tag === "Cancelled") {
    return "cancelled";
  }

  return REASONS_EXPLAINED_BY_TEXT.has(reason._tag)
    ? textKind(cause instanceof Error ? cause.message : String(cause))
    : "provider";
}

type ResultKind =
  | "authentication"
  | "usage-limit"
  | "rate-limit"
  | "server-error"
  | "cancelled"
  | "tool-contract";

const RESULT_KINDS = new Set<ResultKind>([
  "authentication",
  "usage-limit",
  "rate-limit",
  "server-error",
  "cancelled",
  "tool-contract",
] as const);

function isResultKind(category: string): category is ResultKind {
  return isOneOf(RESULT_KINDS, category);
}

function resultFailureKind(error: SdkResultError): SdkFailureKind {
  const category = effectiveResultCategory(error.category, error.apiError);

  return isResultKind(category) ? category : "provider";
}

const failureKind = Match.type<SdkTurnFailure>().pipe(
  Match.withReturnType<SdkFailureKind>(),
  Match.tagsExhaustive({
    SdkInstrumentationError: () => "provider",
    SdkProviderDefect: () => "defect",
    SdkInternalContinuationError: () => "internal-continuation",
    SdkStreamInterruptedError: () => "stream-interrupted",
    SdkProtocolError: () => "protocol",
    SdkToolContractError: () => "tool-contract",
    SdkQueryError: queryFailureKind,
    SdkResultError: resultFailureKind,
    SdkOverageError: () => "usage-limit",
    SdkMissingResultError: () => "provider",
  }),
);

function diagnoseSdkRunError(error: SdkTurnFailure): SdkFailureDiagnostic {
  const diagnostic: Types.Mutable<SdkFailureDiagnostic> = {
    schemaVersion: 1,
    kind: failureKind(error),
    errorTag: error._tag,
  };

  if (error._tag === "SdkToolContractError") {
    diagnostic.toolContract = error.reason;
  }

  if (error._tag === "SdkQueryError") {
    diagnostic.operation = error.operation;
  }

  if (error._tag === "SdkStreamInterruptedError") {
    diagnostic.streamInterruption = error.evidence;
  }

  if (error._tag === "SdkResultError" && error.terminalReason !== undefined) {
    diagnostic.terminalReason = safeTerminalReason(error.terminalReason);
  }

  return diagnostic;
}

export function formatSdkRunError(error: SdkTurnFailure): string {
  return error.message;
}

export function writeSdkFailureDiagnostic(
  error: SdkTurnFailure,
  write: (line: string) => void = writeRedirectedDiagnostic,
): void {
  write(`[claude-error] ${JSON.stringify(diagnoseSdkRunError(error))}\n`);
}
