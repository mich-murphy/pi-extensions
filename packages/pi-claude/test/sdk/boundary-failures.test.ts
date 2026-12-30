import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { assert, describe, expect, test, vi } from "vitest";
import { UNEXPLAINED_CLAUDE_FAILURES } from "../../../shared/unexplained-claude-failures";
import { createAgentSdkStream } from "../../bridge";
import { SdkResultError } from "../../sdk/errors";
import { writeSdkFailureDiagnostic } from "../../sdk/failure-diagnostics";
import { createClaudeAgentSdkRunner } from "../../sdk/runner";
import type { RunnerOptions, RunSdkQuery } from "../../sdk/runner";
import { contextFixture, drain, resultMessage, sonnet, streamEvent, textDelta } from "../fixtures";

const marker = "SYNTHETIC_PRIVATE_999999";
const canary = "SYNTHETIC_INIT_CANARY";
const context = contextFixture({ messages: [{ role: "user", content: "offline request" }] });

const installed: RunnerOptions = { claudeExecutable: "/offline/claude" };

async function turn(runSdkQuery: RunSdkQuery, overrides: RunnerOptions = installed) {
  const run = createClaudeAgentSdkRunner({
    sdkEnvironment: { PATH: "" },
    runSdkQuery,
    ...overrides,
  });
  const lines: Array<string> = [];
  const writer = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    const line = String(chunk);
    if (line.startsWith("[claude-error] ")) {
      lines.push(line);
    }
    return true;
  });
  try {
    const events = await drain(createAgentSdkStream({ model: sonnet, context, options: {}, run }));
    return { events, lines };
  } finally {
    writer.mockRestore();
  }
}

function expectError(
  observed: Awaited<ReturnType<typeof turn>>,
  message: string,
  diagnostic: object,
  retry = false,
  overflow = false,
) {
  const { events, lines } = observed;
  const last = events.at(-1);
  assert(last?.type === "error");
  expect(last.error).toMatchObject({ stopReason: "error", errorMessage: message });
  expect(isRetryableAssistantError(last.error)).toBe(retry);
  expect(isContextOverflow(last.error)).toBe(overflow);
  expect(lines).toStrictEqual([
    `[claude-error] ${JSON.stringify({ schemaVersion: 1, ...diagnostic })}\n`,
  ]);
  expect(JSON.stringify({ events, lines })).not.toContain(marker);
}

function terminalDiagnostic(kind: string, terminalReason?: string) {
  return {
    kind,
    errorTag: "SdkResultError",
    ...(terminalReason !== undefined && { terminalReason }),
  };
}

function queryDiagnostic(kind: string, operation: string) {
  return { kind, errorTag: "SdkQueryError", operation };
}

const missingFolder =
  "This session's folder is missing or unreadable. Restart Pi from an existing folder and resume it.";

async function assertMissingFolder(cwd: () => string) {
  const query = vi.fn<RunSdkQuery>(init("2.1.317"));
  const spy = vi.spyOn(process, "cwd").mockImplementation(cwd);
  try {
    const observed = await turn(query);
    expectError(observed, missingFolder, queryDiagnostic("provider", "start"));
    expect(query).not.toHaveBeenCalled();
    expect(JSON.stringify(observed)).not.toContain("private-worktree");
  } finally {
    spy.mockRestore();
  }
}

const auth =
  "Claude could not verify your account or cloud credentials. Run `claude auth login` to sign in.";
const decline =
  "Claude declined to answer this request. Switch model with `/model` and send `continue`, or rephrase it in a new session.";
const missing = "Claude Code (`claude`) was not found. Install it or set `PI_CLAUDE_PATH`.";
const launch = "Claude Code is installed but would not launch. Check `claude` or `PI_CLAUDE_PATH`.";
const overflowMessage = "Claude's context window is full (prompt is too long).";

function resultFailure(
  error: string,
  terminalReason?: string,
  stopReason: string | null = null,
): RunSdkQuery {
  return async function* () {
    yield {
      type: "system",
      subtype: "model_refusal_no_fallback",
      api_refusal_category: "cyber",
      api_refusal_explanation: marker,
    };
    yield { type: "assistant", error, message: { usage: {} } };
    yield resultMessage({
      is_error: true,
      stop_reason: stopReason,
      terminal_reason: terminalReason,
      errors: [marker],
      result: marker,
    });
  };
}

function rejection(
  operation: "start" | "iterate",
  fields: object,
  contextText = "network",
): RunSdkQuery {
  const cause = Object.assign(new Error(`${contextText} ${marker}`, { cause: marker }), fields);
  if (operation === "start") {
    return () => {
      throw cause;
    };
  }
  return async function* () {
    yield { type: "system", subtype: "init" };
    throw cause;
  };
}

function init(version: string): RunSdkQuery {
  return async function* () {
    yield { type: "system", subtype: "init", claude_code_version: version };
    yield textDelta("after init");
    yield resultMessage();
  };
}

describe("SDK failure routing", () => {
  test.each([
    [
      "terminal overflow over a transient API error",
      "server_error",
      "prompt_too_long",
      "provider",
      overflowMessage,
      false,
      true,
    ],
    [
      "terminal malformed tool exhaustion",
      "overloaded",
      "malformed_tool_use_exhausted",
      "tool-contract",
      "Claude's tool call could not be passed back to Pi, so it did not run.",
      false,
      false,
    ],
    [
      "cloud authentication over a terminal limit",
      "cloud_credential_error",
      "blocking_limit",
      "authentication",
      auth,
      false,
      false,
    ],
    [
      "terminal plan limit over a transient rate limit",
      "rate_limit",
      "blocking_limit",
      "usage-limit",
      "Claude usage or billing limit reached; `/claude usage` shows your limits.",
      false,
      false,
    ],
    [
      "terminal tool cancellation",
      "unknown",
      "aborted_tools",
      "cancelled",
      "The request was cancelled before Claude finished.",
      false,
      false,
    ],
    [
      "terminal budget exhaustion",
      "unknown",
      "budget_exhausted",
      "provider",
      "Claude reached its budget limit and stopped.",
      false,
      false,
    ],
    [
      "billing API error over an unclassified terminal",
      "billing_error",
      "model_error",
      "usage-limit",
      "Claude usage or billing limit reached; `/claude usage` shows your limits.",
      false,
      false,
    ],
    [
      "retryable server error over an opaque terminal",
      "server_error",
      marker,
      "server-error",
      "Lost the connection to Claude, or Claude had a server error.",
      true,
      false,
    ],
    [
      "retryable rate limit with no terminal reason",
      "rate_limit",
      undefined,
      "rate-limit",
      "Claude hit a rate limit: too many requests in a short time.",
      true,
      false,
    ],
    [
      "retryable overload",
      "overloaded",
      undefined,
      "provider",
      "Claude is overloaded right now.",
      true,
      false,
    ],
    [
      "opaque API and terminal reasons",
      marker,
      marker,
      "provider",
      UNEXPLAINED_CLAUDE_FAILURES.result,
      false,
      false,
    ],
  ] as const)(
    "keeps exact public wording and diagnostics for %s",
    async (_label, apiError, terminal, kind, message, retry, overflow) => {
      expectError(
        await turn(resultFailure(apiError, terminal)),
        message,
        terminalDiagnostic(kind, diagnosticReason(terminal)),
        retry,
        overflow,
      );
    },
  );

  test("keeps authentication ahead of a refusal and omits the category", async () => {
    expectError(
      await turn(resultFailure("oauth_org_not_allowed", "api_error", "refusal")),
      auth,
      terminalDiagnostic("authentication", "api_error"),
    );
  });

  test("reports a refusal despite a generic API failure and keeps only the safe category", async () => {
    expectError(
      await turn(resultFailure("unknown", "api_error", "refusal")),
      `${decline} Category: cyber.`,
      terminalDiagnostic("provider", "api_error"),
    );
  });

  test("sanitizes a typed terminal reason at the diagnostic writer boundary", () => {
    const lines: Array<string> = [];
    writeSdkFailureDiagnostic(
      new SdkResultError({ category: "provider", terminalReason: "private" }),
      (line) => lines.push(line),
    );
    expect(lines).toStrictEqual([
      '[claude-error] {"schemaVersion":1,"kind":"provider","errorTag":"SdkResultError","terminalReason":"unrecognized"}\n',
    ]);
  });

  test.each([
    ["start", { errorClass: "executable_launch_failed", code: "ENOENT" }, "provider", launch],
    ["iterate", { errorClass: "executable_launch_failed", code: "ENOENT" }, "provider", launch],
    [
      "start",
      { errorClass: "process_killed_by_signal", signal: "SIGTERM" },
      "network",
      "Claude Code was stopped by signal SIGTERM.",
    ],
    ["iterate", { errorClass: "aborted" }, "cancelled", "The request was cancelled."],
    ["start", { errorClass: marker, signal: marker }, "network", UNEXPLAINED_CLAUDE_FAILURES.start],
    [
      "iterate",
      { errorClass: marker, signal: marker },
      "network",
      "Claude Code stopped mid-turn with an unexpected error.",
    ],
    ["start", { errorClass: marker, code: "ENOENT" }, "provider", missing],
  ] as const)(
    "keeps the %s operation and a safe cause summary for %j",
    async (operation, fields, kind, message) => {
      expectError(
        await turn(rejection(operation, fields)),
        message,
        queryDiagnostic(kind, operation),
      );
    },
  );

  test("reports a known iteration signal when the cause has no transport evidence", async () => {
    const query = rejection(
      "iterate",
      { errorClass: "process_killed_by_signal", signal: "SIGTERM" },
      "stopped",
    );
    expectError(
      await turn(query),
      "Claude Code was stopped by signal SIGTERM.",
      queryDiagnostic("provider", "iterate"),
    );
  });

  test("never queries without an available Claude Code executable", async () => {
    const query = vi.fn<RunSdkQuery>(init("2.1.317"));
    expectError(await turn(query, {}), missing, queryDiagnostic("provider", "start"));
    expect(query).not.toHaveBeenCalled();
  });

  test("fails before querying when the session directory has been deleted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "private-worktree-"));
    await rm(dir, { recursive: true, force: true });
    await assertMissingFolder(() => dir);
  });

  test("fails before querying when cwd throws", async () => {
    await assertMissingFolder(() => {
      throw new Error("uv_cwd ENOENT /network/private-worktree");
    });
  });

  test.each([canary, "trailing text"])(
    "blocks old init with %s before text and displays only its numeric version",
    async (suffix) => {
      const observed = await turn(init(`2.1.316 ${suffix}`));
      expectError(
        observed,
        "Claude Code 2.1.316 is too old; 2.1.317 or newer is required. Run `claude update`.",
        queryDiagnostic("provider", "iterate"),
      );
      expect(observed.events.map((event) => event.type)).toStrictEqual(["start", "error"]);
      expect(JSON.stringify(observed)).not.toContain(suffix);
    },
  );

  test("accepts init at the minimum version with a suffix and emits later text", async () => {
    const { events, lines } = await turn(init(`2.1.317 ${canary}`));
    expect(
      events.filter((event) => event.type === "text_delta").map((event) => event.delta),
    ).toStrictEqual(["after init"]);
    expect(events.at(-1)).toMatchObject({ type: "done", reason: "stop" });
    expect(lines).toStrictEqual([]);
  });

  test("keeps lost tool evidence retryable with the exact interruption message", async () => {
    const observed = await turn(async function* () {
      yield textDelta("I'm checking now.");
      yield resultMessage({ stop_reason: "tool_use" });
    });
    expectError(
      observed,
      "The response stream was interrupted before Claude finished.",
      {
        kind: "stream-interrupted",
        errorTag: "SdkStreamInterruptedError",
        streamInterruption: "lost-tool-call",
      },
      true,
    );
  });

  test("renders a distinct non-retryable error for continuation after a completed request", async () => {
    const observed = await turn(async function* () {
      yield streamEvent({ type: "message_start", message: { id: "a", usage: {} } });
      yield streamEvent({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} });
      yield streamEvent({ type: "message_start", message: { id: "b", usage: {} } });
      yield streamEvent({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} });
      yield resultMessage();
    });
    expectError(
      observed,
      "Claude kept going without Pi, so the turn stopped. Review completed work, then send `continue`.",
      {
        kind: "internal-continuation",
        errorTag: "SdkInternalContinuationError",
      },
    );
  });
});

function diagnosticReason(reason: string | undefined) {
  return reason === marker ? "unrecognized" : reason;
}
