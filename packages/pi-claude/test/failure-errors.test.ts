import { chmod, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AbortError } from "@anthropic-ai/claude-agent-sdk";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { Result, Effect } from "effect";
import { Type } from "typebox";
import { assert, describe, expect, test, vi } from "vitest";
import { createAgentSdkStream } from "../bridge";
import { cacheDiagnosticsTracker, parseCacheDiagnosticsMode } from "../cache-diagnostics";
import type { CacheDiagnosticsMode } from "../cache-diagnostics";
import {
  SdkInstrumentationError,
  SdkInternalContinuationError,
  SdkMissingResultError,
  SdkOverageError,
  SdkProtocolError,
  SdkProviderDefect,
  SdkQueryError,
  SdkResultError,
  SdkStreamInterruptedError,
  SdkToolContractError,
} from "../sdk/errors";
import type { SdkTurnFailure } from "../sdk/errors";
import { formatSdkRunError, writeSdkFailureDiagnostic } from "../sdk/failure-diagnostics";
import { parseSdkMessage } from "../sdk/messages";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import {
  contextFixture,
  deliverToolUse,
  drain,
  installedHook,
  resultMessage,
  sdkPromptFixture,
  sonnet,
  streamEvent,
} from "./fixtures";
import { failureOf, queryWith, runTurn } from "./runner-fixture";
import { withStderr } from "./support/diagnostics";
import { scriptedQuery } from "./support/sdk";
import { withWorkspace } from "./support/workspace";

const marker = "SYNTHETIC_FAILURE_PRIVATE";
const generic = "Claude Code stopped with an error but did not say why.";
const auth =
  "Claude could not verify your account or cloud credentials. Run `claude auth login` to sign in.";
const usageLimit = "Claude usage or billing limit reached; `/claude usage` shows your limits.";
const contextLimit = "Claude's context window is full (prompt is too long).";
const request = "Claude rejected the request: the model or part of the input is not supported.";
const cancelled = "The request was cancelled before Claude finished.";
const toolContract = "Claude's tool call could not be passed back to Pi, so it did not run.";
const turns =
  "Claude reached its turn limit and stopped partway. Review completed work, then send `continue`.";
const budget = "Claude reached its budget limit and stopped.";
const output = "Claude's reply hit the output limit. Ask for a shorter answer.";
const refusal =
  "Claude declined to answer this request. Switch model with `/model` and send `continue`, or rephrase it in a new session.";
const startError = "Claude Code failed to start with an unexpected error.";
const iterateError = "Claude Code stopped mid-turn with an unexpected error.";
const unexpected = { start: startError, iterate: iterateError };
const missing = "Claude Code (`claude`) was not found. Install it or set `PI_CLAUDE_PATH`.";
const launch = "Claude Code is installed but would not launch. Check `claude` or `PI_CLAUDE_PATH`.";
const cancelQuery = "The request was cancelled.";
const instrumentation = "An extension that watches requests to Claude failed, so the turn stopped.";

function expectPublic(error: SdkTurnFailure, text: string, retry = false, overflow = false) {
  const errorMessage = formatSdkRunError(error);
  const message: AssistantMessage = {
    role: "assistant",
    api: "claude",
    provider: "claude",
    model: "claude-sonnet",
    content: [],
    stopReason: "error",
    errorMessage,
    timestamp: 0,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  expect(errorMessage).toBe(text);
  expect(errorMessage).not.toContain(marker);
  expect(isRetryableAssistantError(message)).toBe(retry);
  expect(isContextOverflow(message)).toBe(overflow);
}

function parseFailure(raw: unknown) {
  const parsed = parseSdkMessage(raw);
  assert(Result.isSuccess(parsed));
  assert(parsed.success.type === "result" && parsed.success.result._tag === "failed");
  return parsed.success.result.error;
}

function assistantError(error: string) {
  return { type: "assistant", error, message: { usage: {} }, privateDetails: marker };
}

function queryCause(
  fields: object,
  text = `provider wording: /network/timeout/abort/claude/${marker}`,
) {
  return Object.assign(new Error(text, { cause: marker }), fields);
}

const startAndIterate = ["start", "iterate"] as const;

describe("Public Claude result errors", () => {
  test.each([
    ["blocking limit", { terminal_reason: "blocking_limit" }, "usage-limit", usageLimit],
    [
      "rapid refill breaker",
      { terminal_reason: "rapid_refill_breaker" },
      "usage-limit",
      usageLimit,
    ],
    ["five-hour limit", { terminal_reason: "five_hour_line_reached" }, "usage-limit", usageLimit],
    ["prompt too long", { terminal_reason: "prompt_too_long" }, "context-limit", contextLimit],
    ["image rejection", { terminal_reason: "image_error" }, "request", request],
    ["aborted streaming", { terminal_reason: "aborted_streaming" }, "cancelled", cancelled],
    ["aborted tools", { terminal_reason: "aborted_tools" }, "cancelled", cancelled],
    [
      "malformed tool exhaustion",
      { terminal_reason: "malformed_tool_use_exhausted" },
      "tool-contract",
      toolContract,
    ],
    [
      "unavailable deferred tools despite the clean flag",
      { terminal_reason: "tool_deferred_unavailable", is_error: false },
      "tool-contract",
      toolContract,
    ],
    ["terminal turn limit", { terminal_reason: "max_turns" }, "turn-limit", turns],
    ["terminal budget exhaustion", { terminal_reason: "budget_exhausted" }, "budget-limit", budget],
    [
      "terminal structured output exhaustion",
      { terminal_reason: "structured_output_retry_exhausted" },
      "output-limit",
      output,
    ],
    ["turn-limit subtype", { subtype: "error_max_turns" }, "turn-limit", turns],
    ["budget-limit subtype", { subtype: "error_max_budget_usd" }, "budget-limit", budget],
    [
      "structured output subtype",
      { subtype: "error_max_structured_output_retries" },
      "output-limit",
      output,
    ],
    [
      "a specific terminal over a conflicting subtype",
      { terminal_reason: "image_error", subtype: "error_max_turns" },
      "request",
      request,
    ],
  ] as const)(
    "keeps the specific result category for %s over a transient server error",
    (_label, fields, category, wording) => {
      const parsed = parseFailure(
        resultMessage({ is_error: true, ...fields, result: marker, errors: [marker] }),
      );
      expect(parsed.category).toBe(category);
      expectPublic(
        new SdkResultError({
          category: parsed.category,
          terminalReason: parsed.terminalReason,
          apiError: "server_error",
        }),
        wording,
        false,
        category === "context-limit",
      );
    },
  );

  test.each([
    ["authentication_failed", auth, false],
    ["oauth_org_not_allowed", auth, false],
    ["account_on_hold", auth, false],
    ["verification_required", auth, false],
    ["cloud_credential_error", auth, false],
  ] as const)("puts %s ahead of a specific terminal failure", (apiError, wording, retry) => {
    expectPublic(
      new SdkResultError({ category: "usage-limit", terminalReason: "blocking_limit", apiError }),
      wording,
      retry,
    );
  });

  test.each([
    ["billing_error", usageLimit, false],
    ["rate_limit", "Claude hit a rate limit: too many requests in a short time.", true],
    ["server_error", "Lost the connection to Claude, or Claude had a server error.", true],
    ["overloaded", "Claude is overloaded right now.", true],
    ["invalid_request", request, false],
    ["model_not_found", request, false],
    ["max_output_tokens", output, false],
    ["unknown", generic, false],
  ] as const)(
    "gives a generic result with %s its own public wording and retry policy",
    (apiError, wording, retry) => {
      expectPublic(
        new SdkResultError({ category: "provider", terminalReason: "api_error", apiError }),
        wording,
        retry,
      );
    },
  );

  test.each([
    {
      errors: ["unknown", "server_error"],
      wording: "Lost the connection to Claude, or Claude had a server error.",
    },
    {
      errors: ["server_error", "unknown"],
      wording: "Lost the connection to Claude, or Claude had a server error.",
    },
    {
      errors: ["unknown"],
      wording: "The response stream was interrupted before Claude finished.",
    },
  ])("reports the most specific Pi error for $errors", async ({ errors, wording }) => {
    const run = createClaudeAgentSdkRunner({
      claudeExecutable: "/offline/claude",
      sdkEnvironment: {},
      runSdkQuery: queryWith(
        [],
        streamEvent({ type: "message_start", message: { usage: {} } }),
        ...errors.map((error) => assistantError(error)),
        resultMessage({ is_error: true, terminal_reason: "api_error" }),
      ),
    });
    await withStderr(async () => {
      const stream = createAgentSdkStream({
        model: sonnet,
        context: contextFixture({ messages: [{ role: "user", content: "offline" }] }),
        options: {},
        run,
      });
      await expect(stream.result()).resolves.toMatchObject({
        stopReason: "error",
        errorMessage: wording,
      });
    });
  });

  test.each([
    [
      "cloud credentials before server error",
      "cloud_credential_error",
      "server_error",
      "cloud_credential_error",
    ],
    [
      "rate limit before authentication",
      "rate_limit",
      "authentication_failed",
      "authentication_failed",
    ],
    [
      "overload before OAuth organisation rejection",
      "overloaded",
      "oauth_org_not_allowed",
      "oauth_org_not_allowed",
    ],
    [
      "server error before cloud credential rejection",
      "server_error",
      "cloud_credential_error",
      "cloud_credential_error",
    ],
  ] as const)(
    "retains authentication when assistant reports %s",
    async (_label, first, second, apiError) => {
      const sdk = queryWith(
        [],
        assistantError(first),
        assistantError(second),
        resultMessage({
          is_error: true,
          terminal_reason: "api_error",
          errors: [marker],
        }),
      );
      const events = await runTurn(sdk, undefined, { sdkEnvironment: {} });
      const error = failureOf(events.filter((event) => event.type !== "usage"));
      expect(error).toMatchObject({
        _tag: "SdkResultError",
        apiError,
        terminalReason: "api_error",
      });
      expectPublic(error, auth);
    },
  );

  test.each([
    [
      "a safe category despite an invalid-request API error",
      { api_refusal_category: "cyber" },
      true,
      "invalid_request",
      `${refusal} Category: cyber.`,
    ],
    ["an absent category and clean error flag", {}, false, "unknown", refusal],
    ["a null category", { api_refusal_category: null }, true, "invalid_request", refusal],
    [
      "a category containing private prose",
      { api_refusal_category: `private prose ${marker}` },
      true,
      "invalid_request",
      refusal,
    ],
  ] as const)(
    "reports a refusal with %s without its explanation",
    async (_label, fields, isError, apiError, wording) => {
      const sdk = queryWith(
        [],
        {
          type: "system",
          subtype: "model_refusal_no_fallback",
          ...fields,
          api_refusal_explanation: marker,
        },
        assistantError(apiError),
        resultMessage({
          is_error: isError,
          stop_reason: "refusal",
          terminal_reason: "api_error",
          result: marker,
        }),
      );
      const events = await runTurn(sdk, undefined, { sdkEnvironment: {} });
      const error = failureOf(events.filter((event) => event.type !== "usage"));
      expect(error).toMatchObject({ _tag: "SdkResultError", category: "refusal" });
      expectPublic(error, wording);
    },
  );

  test.each([
    [
      "an opaque terminal",
      { terminal_reason: `${marker} ${"arbitrary private text ".repeat(20_000)}` },
      "unrecognized",
      '[claude-error] {"schemaVersion":1,"kind":"provider","errorTag":"SdkResultError","terminalReason":"unrecognized"}\n',
    ],
    [
      "no terminal reason",
      {},
      undefined,
      '[claude-error] {"schemaVersion":1,"kind":"provider","errorTag":"SdkResultError"}\n',
    ],
  ] as const)(
    "keeps a large opaque failure with %s out of the normalized result and Pi output",
    async (_label, fields, reason, row) => {
      const privateText = `${marker} ${"arbitrary private text ".repeat(20_000)}`;
      const raw = resultMessage({
        is_error: true,
        result: privateText,
        errors: [privateText],
        ...fields,
      });
      const parsed = parseFailure(raw);
      expect(parsed).toMatchObject({ category: "provider", terminalReason: reason });
      expect(parsed).not.toHaveProperty("apiError");
      expect(parseSdkMessage(assistantError(marker))).toStrictEqual(
        Result.succeed({ type: "usage", usage: {} }),
      );
      expect(JSON.stringify(parsed)).not.toContain(marker);
      const run = createClaudeAgentSdkRunner({
        claudeExecutable: `/offline/${marker}/claude`,
        sdkEnvironment: {},
        validationRecovery: "pi-tool-loop",
        async *runSdkQuery(params) {
          const prompt = await drain(sdkPromptFixture(params.prompt));
          expect(JSON.stringify(prompt)).toContain(`${marker} in the prompt`);
          expect(params.options?.pathToClaudeCodeExecutable).toBe(`/offline/${marker}/claude`);
          await expect(
            deliverToolUse(installedHook(params), {
              id: "held",
              toolName: "mcp__pi__read",
              input: { path: `/offline/${marker}/tool-input` },
            }),
          ).resolves.toStrictEqual({
            hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" },
          });
          yield assistantError(marker);
          yield raw;
        },
      });
      const context = contextFixture({
        messages: [{ role: "user", content: `${marker} in the prompt` }],
        tools: [
          {
            name: "read",
            description: "Read a file",
            parameters: Type.Object({ path: Type.String() }),
          },
        ],
      });
      await withStderr(
        async (lines) => {
          const stream = createAgentSdkStream({ model: sonnet, context, options: {}, run });
          const events = await drain(stream);
          expect(events.map(({ type }) => type)).toStrictEqual(["start", "error"]);
          const message = await stream.result();
          expect(message).toMatchObject({
            stopReason: "error",
            content: [],
            errorMessage: generic,
          });
          expect(message.errorMessage?.length).toBeLessThan(180);
          expect(lines).toStrictEqual([row]);
          expect(JSON.stringify(events)).not.toContain(marker);
          expect(lines.join("")).not.toContain(marker);
        },
        { isTTY: false },
      );
    },
  );
});

describe("Public Claude runner and query errors", () => {
  test.each([
    [
      "stream interruption",
      new SdkStreamInterruptedError({ evidence: "api-retry" }),
      "The response stream was interrupted before Claude finished.",
      true,
    ],
    [
      "internal continuation",
      new SdkInternalContinuationError(),
      "Claude kept going without Pi, so the turn stopped. Review completed work, then send `continue`.",
      false,
    ],
    [
      "missing result",
      new SdkMissingResultError(),
      "Claude Code stopped without a final result. Review completed work, then send `continue`.",
      false,
    ],
    [
      "protocol mismatch",
      new SdkProtocolError({ messageType: "result", detail: "unsupported stop_reason" }),
      "Claude Code sent a reply Pi could not read (result: unsupported stop_reason). Run `/claude status` to check versions.",
      false,
    ],
    [
      "tool naming",
      new SdkToolContractError({ reason: "naming" }),
      "Two tools share a name, or one has none, so nothing was sent to Claude.",
      false,
    ],
    [
      "tool schema",
      new SdkToolContractError({ reason: "schema" }),
      "A tool's parameter schema cannot be sent to Claude, so nothing was sent.",
      false,
    ],
    [
      "protected overage",
      new SdkOverageError({ resetsAt: undefined }),
      "Plan limit reached. Stopped to avoid Extra Usage: run /claude extra-usage on and send a message to continue now.",
      false,
    ],
    [
      "payload observer",
      new SdkInstrumentationError({ operation: "payload" }),
      instrumentation,
      false,
    ],
    ["event observer", new SdkInstrumentationError({ operation: "event" }), instrumentation, false],
    [
      "cancelled observer",
      new SdkInstrumentationError({ operation: "cancelled" }),
      instrumentation,
      false,
    ],
    [
      "invalid replacement",
      new SdkInstrumentationError({ operation: "replacement" }),
      "An extension returned an invalid request for Claude, so nothing was sent.",
      false,
    ],
    [
      "runner EOF defect",
      new SdkProviderDefect({ reason: "no-terminal-event" }),
      "pi-claude bug: the turn finished without a final result. Report it with `/claude status` output.",
      false,
    ],
    [
      "runner rejection defect",
      new SdkProviderDefect({ reason: "run-rejected", cause: new Error(marker) }),
      "pi-claude bug: the Claude runner failed unexpectedly. Report it with `/claude status` output.",
      false,
    ],
  ] as const)(
    "keeps exact public wording and Pi retry policy for %s",
    (_label, error, wording, retry) => {
      expectPublic(error, wording, retry);
    },
  );

  describe.each(startAndIterate)("during query %s", (operation) => {
    const phase = operation === "iterate" ? " during iteration" : "";
    test.each([
      ["SDK AbortError", new AbortError(marker), { _tag: "Cancelled" }, cancelQuery, "cancelled"],
      [
        "JS AbortError over ENOENT",
        queryCause({ name: "AbortError", code: "ENOENT" }),
        { _tag: "Cancelled" },
        cancelQuery,
        "cancelled",
      ],
      [
        "typed abort over ENOENT",
        queryCause({ errorClass: "aborted", code: "ENOENT" }),
        { _tag: "Cancelled" },
        cancelQuery,
        "cancelled",
      ],
      [
        "explicit missing executable",
        queryCause({ errorClass: "executable_not_found" }),
        { _tag: "ExecutableNotFound" },
        missing,
        "provider",
      ],
      [
        "unlabelled ENOENT",
        queryCause({ code: "ENOENT" }),
        { _tag: "ExecutableNotFound" },
        missing,
        "provider",
      ],
      [
        "unknown label with ENOENT",
        queryCause({ errorClass: marker, code: "ENOENT" }),
        { _tag: "ExecutableNotFound" },
        missing,
        "provider",
      ],
      [
        "unlaunchable executable over ENOENT",
        queryCause({ errorClass: "executable_launch_failed", code: "ENOENT" }),
        { _tag: "ExecutableLaunchFailed" },
        launch,
        "provider",
      ],
      [
        "typed exit code 2 with network stderr",
        queryCause(
          { errorClass: "process_exited_nonzero", exitCode: 2 },
          `fetch failed: ECONNREFUSED ${marker}`,
        ),
        { _tag: "ProcessExited", exitCode: 2 },
        "Claude Code quit unexpectedly (exit code 2). Run `/claude status` to check it.",
        "network",
      ],
      [
        "typed exit code 1",
        queryCause({ errorClass: "process_exited_nonzero", exitCode: 1 }, marker),
        { _tag: "ProcessExited", exitCode: 1 },
        "Claude Code quit unexpectedly (exit code 1). Run `/claude status` to check it.",
        "provider",
      ],
      [
        "typed SIGTERM with network stderr",
        queryCause(
          { errorClass: "process_killed_by_signal", signal: "SIGTERM" },
          `fetch failed: ECONNREFUSED ${marker}`,
        ),
        { _tag: "ProcessKilled", signal: "SIGTERM" },
        "Claude Code was stopped by signal SIGTERM.",
        "network",
      ],
      [
        "typed SIGKILL",
        queryCause({ errorClass: "process_killed_by_signal", signal: "SIGKILL" }, marker),
        { _tag: "ProcessKilled", signal: "SIGKILL" },
        "Claude Code was stopped by signal SIGKILL.",
        "provider",
      ],
    ] as const)(
      `classifies %s without displaying the cause or path${phase}`,
      (_label, cause, reason, wording, kind) => {
        const error = SdkQueryError.fromCause(operation, cause);
        expect(error.operation).toBe(operation);
        expect(error.reason).toStrictEqual(reason);
        expect(error.cause).toBe(cause);
        expectPublic(error, wording);
        const lines: Array<string> = [];
        writeSdkFailureDiagnostic(error, (line) => lines.push(line));
        expect(lines).toStrictEqual([
          `[claude-error] {"schemaVersion":1,"kind":"${kind}","errorTag":"SdkQueryError","operation":"${operation}"}\n`,
        ]);
        expect(lines.join("")).not.toContain(marker);
      },
    );

    test.each([
      ["missing exit code", { errorClass: "process_exited_nonzero" }],
      ["non-integer exit code", { errorClass: "process_exited_nonzero", exitCode: 2.5 }],
      ["private signal text", { errorClass: "process_killed_by_signal", signal: marker }],
      ["prefixed signal", { errorClass: "process_killed_by_signal", signal: "private-SIGTERM" }],
      ["suffixed signal", { errorClass: "process_killed_by_signal", signal: "SIGTERM-private" }],
      ["unknown rejection label", { errorClass: marker }],
      ["unclassified rejection", {}],
    ] as const)(`uses a generic error for %s${phase}`, (_label, fields) => {
      const cause = queryCause(fields, marker);
      const error = SdkQueryError.fromCause(operation, cause);
      expect(error.reason).toStrictEqual({ _tag: "Unclassified" });
      expect(error.cause).toBe(cause);
      expectPublic(error, unexpected[operation]);
      const lines: Array<string> = [];
      writeSdkFailureDiagnostic(error, (line) => lines.push(line));
      expect(lines).toStrictEqual([
        `[claude-error] {"schemaVersion":1,"kind":"provider","errorTag":"SdkQueryError","operation":"${operation}"}\n`,
      ]);
    });
  });

  test.each([
    [
      "start",
      { _tag: "WorkingDirectoryUnavailable" },
      "This session's folder is missing or unreadable. Restart Pi from an existing folder and resume it.",
    ],
    [
      "iterate",
      { _tag: "ClaudeCodeTooOld", version: "2.1.316" },
      "Claude Code 2.1.316 is too old; 2.1.317 or newer is required. Run `claude update`.",
    ],
  ] as const)(
    "keeps a typed %s prerequisite failure out of automatic retry",
    (operation, reason, wording) => {
      const error = new SdkQueryError({ operation, reason, cause: queryCause({}) });
      expectPublic(error, wording);
      const lines: Array<string> = [];
      writeSdkFailureDiagnostic(error, (line) => lines.push(line));
      expect(lines).toStrictEqual([
        `[claude-error] {"schemaVersion":1,"kind":"provider","errorTag":"SdkQueryError","operation":"${operation}"}\n`,
      ]);
    },
  );
});

const cacheMarker = "SYNTHETIC_CACHE_PRIVATE";
const cacheRequest =
  '{"type":"request","turn":1,"model":"offline-model","ttl":"5m","blocks":1,"textCharacters":23,"imageBase64Characters":0,"breakpoints":[0],"commonPrefixBlocks":0,"commonPrefixCharacters":0,"contentFingerprint":"a8e8f7381ffd90c6","systemFingerprint":"a8e8f7381ffd90c6","prefixChange":"first","reusablePrefixFingerprint":"a8e8f7381ffd90c6"}';
const cacheUsage =
  '{"type":"usage","turn":1,"input":5,"output":2,"cacheRead":95,"cacheWrite":0,"promptTokens":100,"cacheReadPercent":95,"possibleCollapse":false,"expectedReusableCharacters":0}';
const nextCacheRequest =
  '{"type":"request","turn":2,"model":"offline-model","ttl":"5m","blocks":1,"textCharacters":23,"imageBase64Characters":0,"breakpoints":[0],"commonPrefixBlocks":1,"commonPrefixCharacters":23,"contentFingerprint":"a8e8f7381ffd90c6","systemFingerprint":"a8e8f7381ffd90c6","prefixChange":"appended","reusablePrefixFingerprint":"a8e8f7381ffd90c6","msSincePreviousRequest":1000}';
const nextCacheUsage =
  '{"type":"usage","turn":2,"input":5,"output":2,"cacheRead":95,"cacheWrite":0,"promptTokens":100,"cacheReadPercent":95,"possibleCollapse":false,"expectedReusableCharacters":23}';
const cacheLines = [`[claude-cache] ${cacheRequest}\n`, `[claude-cache] ${cacheUsage}\n`];
const cancelledRow =
  '[claude-error] {"schemaVersion":1,"kind":"cancelled","errorTag":"SdkQueryError","operation":"iterate"}\n';
const enable = { PI_CLAUDE_CACHE_DIAGNOSTICS: "1" };
const brokenPipe = Object.assign(new Error(`write failed ${cacheMarker}`), { code: "EPIPE" });

function removeStderrTtyFlag() {
  Reflect.deleteProperty(process.stderr, "isTTY");
  expect(Reflect.has(process.stderr, "isTTY")).toBe(false);
}

function cacheRecorder(mode: CacheDiagnosticsMode) {
  const track = Effect.runSync(cacheDiagnosticsTracker(mode));
  return () =>
    track?.("offline-model", {
      promptBlocks: [{ text: cacheMarker, images: [] }],
      cacheBreakpoints: [0],
    })({ input: 5, output: 2, cacheRead: 95, cacheWrite: 0 });
}

describe("Claude failure diagnostics", () => {
  test.each([
    [
      "an SDK retry",
      new SdkStreamInterruptedError({ evidence: "api-retry" }),
      '{"schemaVersion":1,"kind":"stream-interrupted","errorTag":"SdkStreamInterruptedError","streamInterruption":"api-retry"}',
    ],
    [
      "an unexpected continuation",
      new SdkInternalContinuationError(),
      '{"schemaVersion":1,"kind":"internal-continuation","errorTag":"SdkInternalContinuationError"}',
    ],
    [
      "an invalid result frame",
      new SdkProtocolError({ messageType: "result", detail: cacheMarker }),
      '{"schemaVersion":1,"kind":"protocol","errorTag":"SdkProtocolError"}',
    ],
    [
      "a missing result",
      new SdkMissingResultError(),
      '{"schemaVersion":1,"kind":"provider","errorTag":"SdkMissingResultError"}',
    ],
    [
      "a bridge rejection",
      new SdkProviderDefect({ reason: "run-rejected", cause: new Error(cacheMarker) }),
      '{"schemaVersion":1,"kind":"defect","errorTag":"SdkProviderDefect"}',
    ],
    [
      "a naming conflict",
      new SdkToolContractError({ reason: "naming" }),
      '{"schemaVersion":1,"kind":"tool-contract","errorTag":"SdkToolContractError","toolContract":"naming"}',
    ],
    [
      "an invalid schema",
      new SdkToolContractError({ reason: "schema" }),
      '{"schemaVersion":1,"kind":"tool-contract","errorTag":"SdkToolContractError","toolContract":"schema"}',
    ],
  ] as const)("writes only the allowed fields for %s", (_label, failure, row) => {
    const lines: Array<string> = [];
    writeSdkFailureDiagnostic(failure, (line) => lines.push(line));
    expect(lines).toStrictEqual([`[claude-error] ${row}\n`]);
    expect(lines.join("")).not.toContain(cacheMarker);
  });

  test.each([
    [
      "timeout",
      "Request timed out",
      '{"schemaVersion":1,"kind":"timeout","errorTag":"SdkQueryError","operation":"iterate"}',
    ],
    [
      "sleep",
      "Your computer went to sleep mid-response",
      '{"schemaVersion":1,"kind":"host-sleep","errorTag":"SdkQueryError","operation":"iterate"}',
    ],
    [
      "DNS failure",
      "getaddrinfo ENOTFOUND secret.internal.example",
      '{"schemaVersion":1,"kind":"network","errorTag":"SdkQueryError","operation":"iterate"}',
    ],
    [
      "abort",
      "This operation was aborted",
      '{"schemaVersion":1,"kind":"cancelled","errorTag":"SdkQueryError","operation":"iterate"}',
    ],
  ] as const)(
    "projects unclassified %s wording to a kind without copying provider text",
    (_label, wording, row) => {
      const cause = new Error(wording, { cause: cacheMarker });
      const error = SdkQueryError.fromCause("iterate", cause);
      const lines: Array<string> = [];
      expect(error.reason).toStrictEqual({ _tag: "Unclassified" });
      writeSdkFailureDiagnostic(error, (line) => lines.push(line));
      expect(lines).toStrictEqual([`[claude-error] ${row}\n`]);
    },
  );

  test("categorizes a plain usage-limit rejection without exposing the rejected value", () => {
    const failure = SdkQueryError.fromCause("iterate", `out of usage for ${marker}`);
    const writes: Array<string> = [];
    writeSdkFailureDiagnostic(failure, (line) => writes.push(line));
    expect(writes).toStrictEqual([
      '[claude-error] {"schemaVersion":1,"kind":"usage-limit","errorTag":"SdkQueryError","operation":"iterate"}\n',
    ]);
  });

  test.each([
    ["stderr with no isTTY property", {}, [cancelledRow], removeStderrTtyFlag],
    ["redirected stderr", { isTTY: false }, [cancelledRow], undefined],
    ["terminal stderr", { isTTY: true }, [], undefined],
    [
      "redirected stderr with EPIPE",
      { isTTY: false, writeError: brokenPipe },
      [cancelledRow],
      undefined,
    ],
  ] as const)(
    "handles cancellation diagnostics on %s without enabling cache diagnostics",
    async (_label, stderr, expected, prepareStderr) => {
      const sdk = scriptedQuery({
        steps: [
          () => {
            throw Object.assign(new Error(`provider wording /offline/${cacheMarker}`), {
              errorClass: "aborted",
            });
          },
        ],
      });
      const run = createClaudeAgentSdkRunner({
        claudeExecutable: `/offline/${cacheMarker}/claude`,
        sdkEnvironment: {},
        runSdkQuery: sdk.runSdkQuery,
      });
      const context = contextFixture({ messages: [{ role: "user", content: cacheMarker }] });
      await withStderr(async (writes) => {
        prepareStderr?.();
        const stream = createAgentSdkStream({ model: sonnet, context, options: {}, run });
        const events = await drain(stream);
        expect(events.map(({ type }) => type)).toStrictEqual(["start", "error"]);
        await expect(stream.result()).resolves.toMatchObject({
          stopReason: "error",
          content: [],
          errorMessage: "The request was cancelled.",
        });
        expect(writes).toStrictEqual(expected);
        expect(JSON.stringify({ events, writes })).not.toContain(cacheMarker);
      }, stderr);
    },
  );
});

describe("Claude cache diagnostic sinks", () => {
  test.each([
    ["redirected stderr when enabled", enable, { isTTY: false }, cacheLines],
    ["stderr with no isTTY value when enabled", enable, {}, cacheLines],
    ["terminal stderr even when enabled", enable, { isTTY: true }, []],
    ["redirected stderr by default", {}, { isTTY: false }, []],
    ["an empty enable setting", { PI_CLAUDE_CACHE_DIAGNOSTICS: "" }, { isTTY: false }, []],
    ["a non-enabling value", { PI_CLAUDE_CACHE_DIAGNOSTICS: "0" }, { isTTY: false }, []],
    [
      "an empty file setting with stderr enabled",
      { ...enable, PI_CLAUDE_CACHE_DIAGNOSTICS_FILE: "" },
      { isTTY: false },
      cacheLines,
    ],
    ["a failing redirected write", enable, { isTTY: false, writeError: brokenPipe }, cacheLines],
  ] as const)(
    "writes exactly the opted-in cache rows for %s",
    async (_label, env, stderr, expected) => {
      await withStderr(async (writes) => {
        cacheRecorder(parseCacheDiagnosticsMode(env))();
        expect(writes).toStrictEqual(expected);
        expect(writes.join("")).not.toContain(cacheMarker);
      }, stderr);
    },
  );

  test("appends bare request and usage rows to a private explicit file even on a terminal", async () => {
    await withWorkspace(async ({ cwd }) => {
      const file = join(cwd, `${cacheMarker}.jsonl`);
      await withStderr(
        async (writes) => {
          vi.useFakeTimers({ now: 0, toFake: ["Date"] });
          try {
            const record = cacheRecorder(
              parseCacheDiagnosticsMode({ ...enable, PI_CLAUDE_CACHE_DIAGNOSTICS_FILE: file }),
            );
            record();
            await expect(readFile(file, "utf8")).resolves.toBe(`${cacheRequest}\n${cacheUsage}\n`);
            const created = await stat(file);
            expect(created.mode & 0o777).toBe(0o600);
            vi.setSystemTime(1000);
            record();
            const rows = [cacheRequest, cacheUsage, nextCacheRequest, nextCacheUsage];
            await expect(readFile(file, "utf8")).resolves.toBe(`${rows.join("\n")}\n`);
            expect(writes).toStrictEqual([]);
          } finally {
            vi.useRealTimers();
          }
        },
        { isTTY: true },
      );
    });
  });

  test("an explicit file beats the stderr toggle without changing existing file permissions", async () => {
    await withWorkspace(async ({ cwd }) => {
      const file = join(cwd, "existing.jsonl");
      await writeFile(file, '{"previous":true}\n');
      await chmod(file, 0o640);
      await withStderr(
        async (writes) => {
          cacheRecorder(
            parseCacheDiagnosticsMode({ ...enable, PI_CLAUDE_CACHE_DIAGNOSTICS_FILE: file }),
          )();
          await expect(readFile(file, "utf8")).resolves.toBe(
            `{"previous":true}\n${cacheRequest}\n${cacheUsage}\n`,
          );
          const existing = await stat(file);
          expect(existing.mode & 0o777).toBe(0o640);
          expect(writes).toStrictEqual([]);
        },
        { isTTY: false },
      );
    });
  });

  test("a missing parent for an explicit file does not fail or fall back to redirected stderr", async () => {
    await withWorkspace(async ({ cwd }) => {
      const file = join(cwd, "missing-parent", `${cacheMarker}.jsonl`);
      await withStderr(
        async (writes) => {
          const record = cacheRecorder(
            parseCacheDiagnosticsMode({ ...enable, PI_CLAUDE_CACHE_DIAGNOSTICS_FILE: file }),
          );
          expect(record).not.toThrow();
          await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
          expect(writes).toStrictEqual([]);
        },
        { isTTY: false },
      );
    });
  });
});
