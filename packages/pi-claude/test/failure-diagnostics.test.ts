import { AbortError } from "@anthropic-ai/claude-agent-sdk";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { Schema } from "effect";
import { describe, expect, test } from "vitest";
import {
  SdkMissingResultError,
  SdkInternalContinuationError,
  SdkProtocolError,
  SdkProviderDefect,
  SdkQueryError,
  SdkResultError,
  SdkStreamInterruptedError,
  SdkToolContractError,
} from "../sdk/errors";
import type { SdkTurnFailure } from "../sdk/errors";
import { formatSdkRunError, writeSdkFailureDiagnostic } from "../sdk/failure-diagnostics";
import { ResultFailureCategory } from "../sdk/result-failure";

type ProcessFailure = {
  readonly code?: string;
  readonly errorClass: string;
  readonly exitCode?: number;
  readonly signal?: string;
};

function sdkRejection(message: string, fields: ProcessFailure): Error {
  return Object.assign(new Error(message), fields);
}

const decodeDiagnostic = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

function diagnosticFor(error: SdkTurnFailure): Schema.JsonObject {
  let line = "";

  writeSdkFailureDiagnostic(error, (written) => {
    line = written;
  });

  expect(line.startsWith("[claude-error] ")).toBe(true);
  expect(line.endsWith("\n")).toBe(true);

  return decodeDiagnostic(line.slice("[claude-error] ".length));
}

const outOfUsage = new SdkResultError({
  terminalReason: undefined,
  category: "usage-limit",
});

describe("claude SDK failure diagnostics", () => {
  test.each([
    [new SdkInternalContinuationError(), "internal-continuation"],
    [
      new SdkProtocolError({ messageType: "result", detail: "unsupported stop_reason future" }),
      "protocol",
    ],
    [SdkQueryError.fromCause("iterate", new Error("Request timed out")), "timeout"],
    [
      SdkQueryError.fromCause("iterate", new Error("Your computer went to sleep mid-response")),
      "host-sleep",
    ],
    [SdkQueryError.fromCause("iterate", new Error("This operation was aborted")), "cancelled"],

    [new SdkMissingResultError(), "provider"],
    [new SdkProviderDefect({ reason: "no-terminal-event" }), "defect"],
  ] as const)("classifies %s as %s", (error, expectedKind) => {
    expect(diagnosticFor(error).kind).toBe(expectedKind);
  });

  test.each([
    ["schema", "A tool's parameter schema cannot be sent to Claude, so nothing was sent."],
  ] as const)("catalog %s failures have bounded value-free diagnostics", (reason, expected) => {
    const error = new SdkToolContractError({ reason });
    expect(diagnosticFor(error)).toStrictEqual({
      schemaVersion: 1,
      kind: "tool-contract",
      errorTag: "SdkToolContractError",
      toolContract: reason,
    });
    expect(formatSdkRunError(error)).toBe(expected);
  });

  test("emits structured routing fields without the provider message or cause", () => {
    const error = SdkQueryError.fromCause(
      "iterate",
      new Error("getaddrinfo ENOTFOUND secret.internal.example"),
    );

    const lines: Array<string> = [];

    writeSdkFailureDiagnostic(error, (line) => {
      lines.push(line);
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"kind":"network","errorTag":"SdkQueryError","operation":"iterate"');
    expect(lines[0]).not.toContain("secret.internal.example");
    expect(lines[0]).not.toContain("ENOTFOUND");
  });

  test("returns the safe summary without an SDK prefix", () => {
    expect(formatSdkRunError(outOfUsage)).toBe(
      "Claude usage or billing limit reached; `/claude usage` shows your limits.",
    );
    expect(formatSdkRunError(new SdkMissingResultError())).toBe(
      "Claude Code stopped without a final result. Review completed work, then send `continue`.",
    );
    expect(formatSdkRunError(new SdkProviderDefect({ reason: "run-rejected" }))).toBe(
      "pi-claude bug: the Claude runner failed unexpectedly. Report it with `/claude status` output.",
    );
  });

  test.each([
    [new AbortError("aborted"), "The request was cancelled."],
    [
      Object.assign(new Error("spawn claude ENOENT /secret/path"), { code: "ENOENT" }),
      "Claude Code (`claude`) was not found. Install it or set `PI_CLAUDE_PATH`.",
    ],
    [
      sdkRejection("Claude Code process exited with code 2\nstderr: token=abc", {
        errorClass: "process_exited_nonzero",
        exitCode: 2,
      }),
      "Claude Code quit unexpectedly (exit code 2). Run `/claude status` to check it.",
    ],
    [
      sdkRejection("Claude Code process terminated by signal SIGKILL", {
        errorClass: "process_killed_by_signal",
        signal: "SIGKILL",
      }),
      "Claude Code was stopped by signal SIGKILL.",
    ],
    [
      sdkRejection("Claude Code executable not found at /secret/path", {
        errorClass: "executable_not_found",
      }),
      "Claude Code (`claude`) was not found. Install it or set `PI_CLAUDE_PATH`.",
    ],
    [
      sdkRejection("Claude Code native binary exists at /secret but failed to launch", {
        code: "ENOENT",
        errorClass: "executable_launch_failed",
      }),
      "Claude Code is installed but would not launch. Check `claude` or `PI_CLAUDE_PATH`.",
    ],
    [
      sdkRejection("Claude Code process aborted by user", { errorClass: "aborted" }),
      "The request was cancelled.",
    ],

    [
      sdkRejection("exited", { errorClass: "process_exited_nonzero" }),
      "Claude Code failed to start with an unexpected error.",
    ],
  ] as const)("classifies a query cause into a safe phrase: %s", (cause, expected) => {
    const error = SdkQueryError.fromCause("start", cause);

    expect(error.message).toBe(expected);
    expect(error.cause).toBe(cause);
  });

  test.each([
    ["no label", { code: "ENOENT" }],
    ["an unknown label", { code: "ENOENT", errorClass: "future_label" }],
    ["a missing executable", { errorClass: "executable_not_found" }],
    ["a failed launch", { errorClass: "executable_launch_failed" }],
  ])("words in the path don't change the kind of a launch failure with %s", (_name, fields) => {
    const cause = new Error("Claude Code failed at /network/timeout/abort/claude");
    const error = SdkQueryError.fromCause("start", Object.assign(cause, fields));

    expect(diagnosticFor(error).kind).toBe("provider");
  });

  test.each([
    ["it exited", { errorClass: "process_exited_nonzero", exitCode: 2 }],
    ["a signal stopped it", { errorClass: "process_killed_by_signal", signal: "SIGTERM" }],
  ])("takes the kind from what Claude Code printed before %s", (_name, fields) => {
    const cause = sdkRejection("Claude Code stopped. stderr: fetch failed: ECONNREFUSED", fields);

    expect(diagnosticFor(SdkQueryError.fromCause("iterate", cause)).kind).toBe("network");
  });

  test("keeps working-directory failures actionable, private and non-retryable", () => {
    const error = new SdkQueryError({
      operation: "start",
      reason: { _tag: "WorkingDirectoryUnavailable" },
      cause: new Error("ENOENT /secret/network/timeout/worktree"),
    });

    const message = formatSdkRunError(error);
    expect(message).toContain("Restart Pi from an existing folder");
    expect(message).not.toContain("/secret");
    expect(message).not.toContain("executable not found");
    expect(diagnosticFor(error)).toStrictEqual({
      schemaVersion: 1,
      kind: "provider",
      errorTag: "SdkQueryError",
      operation: "start",
    });
    expect(
      isRetryableAssistantError({ ...failedAssistant("provider"), errorMessage: message }),
    ).toBe(false);
  });

  test("never renders the raw cause of an iteration failure", () => {
    const error = SdkQueryError.fromCause("iterate", new Error("transport disconnected: secret"));

    expect(formatSdkRunError(error)).toBe("Claude Code stopped mid-turn with an unexpected error.");
  });
});

function failedAssistant(
  category: ConstructorParameters<typeof SdkResultError>[0]["category"],
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "claude",
    provider: "claude",
    model: "claude-5.5-sonnet",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage: formatSdkRunError(new SdkResultError({ category, terminalReason: undefined })),
    timestamp: 0,
  };
}

const RETRYABLE_CATEGORIES: ReadonlySet<string> = new Set([
  "rate-limit",
  "overloaded",
  "server-error",
]);

describe("Pi retry compatibility", () => {
  test.each(ResultFailureCategory.literals)("%s keeps its retry and overflow class", (category) => {
    const message = failedAssistant(category);
    expect(isRetryableAssistantError(message)).toBe(RETRYABLE_CATEGORIES.has(category));
    expect(isContextOverflow(message, 200_000)).toBe(category === "context-limit");
  });

  test("an interrupted response stream stays retryable and is not an overflow", () => {
    const message = {
      ...failedAssistant("provider"),
      errorMessage: formatSdkRunError(new SdkStreamInterruptedError({ evidence: "api-retry" })),
    };

    expect(isRetryableAssistantError(message)).toBe(true);
    expect(isContextOverflow(message, 200_000)).toBe(false);
  });
});
