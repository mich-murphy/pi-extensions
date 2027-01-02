import { AbortError } from "@anthropic-ai/claude-agent-sdk";
import { Match, Option, Schema } from "effect";
import { errnoCode } from "../../shared/errno";
import { UNEXPLAINED_CLAUDE_FAILURES } from "../../shared/unexplained-claude-failures";
import { ceilMinute, formatLocalTime } from "../../shared/usage-limit";
import { MIN_CLAUDE_CODE_VERSION } from "./claude-executable";
import { lenientOptional } from "./lenient-schema";
import {
  effectiveResultCategory,
  ResultFailureCategory,
  resultFailureMessage,
} from "./result-failure";

export class SdkProtocolError extends Schema.TaggedError<SdkProtocolError>()("SdkProtocolError", {
  messageType: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `Claude Code sent a reply Pi could not read (${this.messageType}: ${this.detail}). Run \`/claude status\` to check versions.`;
  }
}

export class SdkInternalContinuationError extends Schema.TaggedError<SdkInternalContinuationError>()(
  "SdkInternalContinuationError",
  {},
) {
  override get message(): string {
    return "Claude kept going without Pi, so the turn stopped. Review completed work, then send `continue`.";
  }
}

const StreamInterruptionEvidence = Schema.Literals([
  "api-retry",
  "new-attempt",
  "api-error",
  "lost-tool-call",
]);

export class SdkStreamInterruptedError extends Schema.TaggedError<SdkStreamInterruptedError>()(
  "SdkStreamInterruptedError",
  { evidence: StreamInterruptionEvidence },
) {
  override get message(): string {
    return "The response stream was interrupted before Claude finished.";
  }
}

export class SdkResultError extends Schema.TaggedError<SdkResultError>()("SdkResultError", {
  terminalReason: Schema.UndefinedOr(Schema.String),
  category: ResultFailureCategory,
  apiError: Schema.optional(Schema.String),
  usageCheckProblem: Schema.optional(Schema.String),
  refusalCategory: Schema.optional(Schema.String),
}) {
  override get message(): string {
    if (this.usageCheckProblem !== undefined) {
      return this.usageCheckProblem;
    }

    const category = effectiveResultCategory(this.category, this.apiError);
    const message = resultFailureMessage(category);

    return category === "refusal" && this.refusalCategory !== undefined
      ? `${message} Category: ${this.refusalCategory}.`
      : message;
  }
}

const SdkQueryFailureReason = Schema.TaggedUnion({
  Cancelled: {},
  ExecutableNotFound: {},
  ExecutableLaunchFailed: {},
  ClaudeCodeTooOld: { version: Schema.String },
  WorkingDirectoryUnavailable: {},
  ProcessExited: { exitCode: Schema.Number },
  ProcessKilled: { signal: Schema.String },
  Unclassified: {},
});

type SdkQueryFailureReason = typeof SdkQueryFailureReason.Type;

const decodeSdkRejection = Schema.decodeUnknownOption(
  Schema.Struct({
    errorClass: Schema.String,
    exitCode: lenientOptional(Schema.Int),
    signal: lenientOptional(Schema.String),
  }),
);

function classifyQueryCause(cause: unknown): SdkQueryFailureReason {
  if (cause instanceof AbortError || (cause instanceof Error && cause.name === "AbortError")) {
    return { _tag: "Cancelled" };
  }

  const unlabelled: SdkQueryFailureReason = {
    _tag: errnoCode(cause) === "ENOENT" ? "ExecutableNotFound" : "Unclassified",
  };
  const tagged = Option.getOrUndefined(decodeSdkRejection(cause));

  if (tagged === undefined) {
    return unlabelled;
  }

  switch (tagged.errorClass) {
    case "aborted": {
      return { _tag: "Cancelled" };
    }

    case "executable_not_found": {
      return { _tag: "ExecutableNotFound" };
    }

    case "executable_launch_failed": {
      return { _tag: "ExecutableLaunchFailed" };
    }

    case "process_exited_nonzero": {
      return tagged.exitCode === undefined
        ? { _tag: "Unclassified" }
        : { _tag: "ProcessExited", exitCode: tagged.exitCode };
    }

    case "process_killed_by_signal": {
      return tagged.signal === undefined ||
        !/^SIG(?:ABRT|ALRM|BUS|CHLD|CONT|FPE|HUP|ILL|INT|KILL|PIPE|QUIT|SEGV|STOP|TERM|TRAP|TSTP|TTIN|TTOU|URG|USR1|USR2|VTALRM|WINCH|XCPU|XFSZ)$/u.test(
          tagged.signal,
        )
        ? { _tag: "Unclassified" }
        : { _tag: "ProcessKilled", signal: tagged.signal };
    }

    default: {
      return unlabelled;
    }
  }
}

function describeQueryFailure(
  reason: SdkQueryFailureReason,
  operation: "start" | "iterate",
): string {
  return Match.valueTags(reason, {
    Cancelled: () => "The request was cancelled.",
    ExecutableNotFound: () =>
      "Claude Code (`claude`) was not found. Install it or set `PI_CLAUDE_PATH`.",
    ClaudeCodeTooOld: ({ version }) =>
      `Claude Code ${version} is too old; ${MIN_CLAUDE_CODE_VERSION} or newer is required. Run \`claude update\`.`,
    ExecutableLaunchFailed: () =>
      "Claude Code is installed but would not launch. Check `claude` or `PI_CLAUDE_PATH`.",
    WorkingDirectoryUnavailable: () =>
      "This session's folder is missing or unreadable. Restart Pi from an existing folder and resume it.",
    ProcessExited: ({ exitCode }) =>
      `Claude Code quit unexpectedly (exit code ${exitCode}). Run \`/claude status\` to check it.`,
    ProcessKilled: ({ signal }) => `Claude Code was stopped by signal ${signal}.`,
    Unclassified: () =>
      operation === "start"
        ? UNEXPLAINED_CLAUDE_FAILURES.start
        : "Claude Code stopped mid-turn with an unexpected error.",
  });
}

export class SdkQueryError extends Schema.TaggedError<SdkQueryError>()("SdkQueryError", {
  operation: Schema.Literals(["start", "iterate"]),
  reason: SdkQueryFailureReason,
  cause: Schema.Defect(),
}) {
  static fromCause(operation: "start" | "iterate", cause: unknown): SdkQueryError {
    return new SdkQueryError({ operation, reason: classifyQueryCause(cause), cause });
  }

  static cancelled(operation: "start" | "iterate", cause: unknown): SdkQueryError {
    return new SdkQueryError({
      operation,
      reason: SdkQueryFailureReason.cases.Cancelled.make({}),
      cause,
    });
  }

  override get message(): string {
    return describeQueryFailure(this.reason, this.operation);
  }
}

export class SdkMissingResultError extends Schema.TaggedError<SdkMissingResultError>()(
  "SdkMissingResultError",
  {},
) {
  override get message(): string {
    return "Claude Code stopped without a final result. Review completed work, then send `continue`.";
  }
}

export class SdkInstrumentationError extends Schema.TaggedError<SdkInstrumentationError>()(
  "SdkInstrumentationError",
  { operation: Schema.Literals(["payload", "replacement", "event", "cancelled"]) },
) {
  override get message(): string {
    return this.operation === "replacement"
      ? "An extension returned an invalid request for Claude, so nothing was sent."
      : "An extension that watches requests to Claude failed, so the turn stopped.";
  }
}

export class SdkToolContractError extends Schema.TaggedError<SdkToolContractError>()(
  "SdkToolContractError",
  { reason: Schema.Literals(["naming", "schema"]) },
) {
  override get message(): string {
    return this.reason === "naming"
      ? "Two tools share a name, or one has none, so nothing was sent to Claude."
      : "A tool's parameter schema cannot be sent to Claude, so nothing was sent.";
  }
}

export class SdkOverageError extends Schema.TaggedError<SdkOverageError>()("SdkOverageError", {
  resetsAt: Schema.UndefinedOr(Schema.Number),
  direct: Schema.optional(Schema.Literal(true)),
}) {
  override get message(): string {
    if (this.direct === true) {
      return "Claude reported Extra Usage although no plan limit was reached. Stopped to avoid more: switch models, or run /claude extra-usage on and send a message to continue.";
    }

    const reset =
      this.resetsAt === undefined ? "" : `; resets ${formatLocalTime(ceilMinute(this.resetsAt))}`;
    return `Plan limit reached${reset}. Stopped to avoid Extra Usage: run /claude extra-usage on and send a message to continue now.`;
  }
}

export type SdkRunError =
  | SdkInternalContinuationError
  | SdkStreamInterruptedError
  | SdkInstrumentationError
  | SdkToolContractError
  | SdkMissingResultError
  | SdkOverageError
  | SdkProtocolError
  | SdkQueryError
  | SdkResultError;

export class SdkProviderDefect extends Schema.TaggedError<SdkProviderDefect>()(
  "SdkProviderDefect",
  {
    reason: Schema.Literals(["no-terminal-event", "run-rejected"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason === "no-terminal-event"
      ? "pi-claude bug: the turn finished without a final result. Report it with `/claude status` output."
      : "pi-claude bug: the Claude runner failed unexpectedly. Report it with `/claude status` output.";
  }
}

export type SdkTurnFailure = SdkRunError | SdkProviderDefect;
