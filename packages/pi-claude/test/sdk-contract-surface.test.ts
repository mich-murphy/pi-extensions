import {
  AbortError,
  BUILTIN_TOOL_NAMES,
  createSdkMcpServer,
  query,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  HookCallback,
  HookPermissionDecision,
  ModelInfo,
  Options,
  PostToolBatchHookInput,
  PreToolUseHookInput,
  Query,
  SDKAssistantMessageError,
  SDKResultError,
  SDKUserMessage,
  TerminalReason,
} from "@anthropic-ai/claude-agent-sdk";
import { Schema } from "effect";
import { describe, expect, test } from "vitest";
import {
  effectiveResultCategory,
  resultFailureCategory,
  safeApiError,
  safeTerminalReason,
} from "../sdk/result-failure";
import { AGENT_SDK_PACKAGE, readInstalledSdk, readJson } from "./release-contract";

const ALL_TERMINAL_REASONS: Readonly<Record<TerminalReason, true>> = {
  blocking_limit: true,
  rapid_refill_breaker: true,
  prompt_too_long: true,
  image_error: true,
  model_error: true,
  api_error: true,
  malformed_tool_use_exhausted: true,
  aborted_streaming: true,
  aborted_tools: true,
  stop_hook_prevented: true,
  hook_stopped: true,
  tool_deferred: true,
  max_turns: true,
  background_requested: true,
  completed: true,
  budget_exhausted: true,
  five_hour_line_reached: true,
  structured_output_retry_exhausted: true,
  tool_deferred_unavailable: true,
  turn_setup_failed: true,
};

const ALL_ASSISTANT_ERRORS: Readonly<Record<SDKAssistantMessageError, true>> = {
  authentication_failed: true,
  oauth_org_not_allowed: true,
  account_on_hold: true,
  verification_required: true,
  billing_error: true,
  rate_limit: true,
  overloaded: true,
  invalid_request: true,
  model_not_found: true,
  server_error: true,
  unknown: true,
  max_output_tokens: true,
  cloud_credential_error: true,
};

const ALL_RESULT_ERROR_SUBTYPES: Readonly<Record<SDKResultError["subtype"], true>> = {
  error_during_execution: true,
  error_max_turns: true,
  error_max_budget_usd: true,
  error_max_structured_output_retries: true,
};

type RequiredRunnerOptions = Pick<
  Options,
  | "abortController"
  | "allowedTools"
  | "cwd"
  | "effort"
  | "env"
  | "hooks"
  | "includePartialMessages"
  | "maxTurns"
  | "mcpServers"
  | "pathToClaudeCodeExecutable"
  | "permissionMode"
  | "persistSession"
  | "settingSources"
  | "skills"
  | "strictMcpConfig"
  | "systemPrompt"
  | "thinking"
  | "title"
  | "tools"
  | "verbatimPrompts"
>;

type ContractShapeProof = {
  readonly options: RequiredRunnerOptions;
  readonly prompt?: AsyncIterable<SDKUserMessage>;
  readonly methods?: Pick<
    Query,
    | "supportedModels"
    | "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET"
    | "close"
    | "return"
  >;
  readonly metadata?: Pick<
    ModelInfo,
    | "value"
    | "resolvedModel"
    | "supportsEffort"
    | "supportsAdaptiveThinking"
    | "supportedEffortLevels"
  >;
};

const DEFER_DECISION: HookPermissionDecision = "defer";

const contractHook: HookCallback = async (input) => {
  if (input.hook_event_name === "PreToolUse") {
    const pre: PreToolUseHookInput = input;

    return pre.tool_use_id
      ? {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: DEFER_DECISION,
          },
        }
      : {};
  }

  if (input.hook_event_name === "PostToolBatch") {
    const batch: PostToolBatchHookInput = input;

    return batch.tool_calls.length > 0 ? { continue: false } : {};
  }

  return {};
};

const manifestSchema = Schema.decodeUnknownSync(
  Schema.Struct({
    version: Schema.String,
    platforms: Schema.Record(
      Schema.String,
      Schema.Struct({
        binary: Schema.String,
        checksum: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
        size: Schema.Int.check(Schema.isGreaterThan(0)),
      }),
    ),
  }),
);

describe("Claude Agent SDK type and manifest contract surface", () => {
  test("recognizes every TerminalReason declared in sdk.d.ts", () => {
    const reasons = Object.keys(ALL_TERMINAL_REASONS);

    for (const reason of reasons) {
      expect(safeTerminalReason(reason), `unrecognized TerminalReason: ${reason}`).toBe(reason);
    }

    expect(resultFailureCategory("five_hour_line_reached", undefined)).toBe("usage-limit");
  });

  test("recognizes every SDKAssistantMessageError declared in sdk.d.ts", () => {
    const errors = Object.keys(ALL_ASSISTANT_ERRORS);

    for (const error of errors) {
      expect(safeApiError(error), `unrecognized SDKAssistantMessageError: ${error}`).toBe(error);
      expect(effectiveResultCategory("provider", error)).toBeDefined();
    }
  });

  test("accounts for every SDKResultError subtype and required SDK exports", () => {
    expect(Object.keys(ALL_RESULT_ERROR_SUBTYPES)).toHaveLength(4);
    expect(typeof query).toBe("function");
    expect(typeof createSdkMcpServer).toBe("function");
    expect(typeof AbortError).toBe("function");
    expect(Array.isArray(BUILTIN_TOOL_NAMES)).toBe(true);
    expect(BUILTIN_TOOL_NAMES).toContain("Bash");
    expect(BUILTIN_TOOL_NAMES).toContain("Read");

    const options = {
      abortController: new AbortController(),
      allowedTools: ["mcp__pi__*"],
      cwd: "/",
      effort: "medium",
      env: {},
      hooks: {
        PreToolUse: [{ hooks: [contractHook], onFailure: "block" }],
        PostToolBatch: [{ hooks: [contractHook], onFailure: "block" }],
      },
      includePartialMessages: true,
      maxTurns: 8,
      mcpServers: {
        pi: createSdkMcpServer({ name: "pi", version: "0.1.0", tools: [], alwaysLoad: true }),
      },
      pathToClaudeCodeExecutable: "/usr/bin/claude",
      permissionMode: "dontAsk",
      persistSession: false,
      settingSources: [],
      skills: [],
      strictMcpConfig: true,
      systemPrompt: "probe",
      thinking: { type: "enabled", budgetTokens: 1024 },
      title: "Pi Coding Agent turn",
      tools: [],
      verbatimPrompts: true,
    } satisfies RequiredRunnerOptions;

    const proof = { options } satisfies ContractShapeProof;
    expect(proof.options.verbatimPrompts).toBe(true);
  });

  test("ships a checksummed linux-x64 CLI manifest matching package.json", async () => {
    const installed = await readInstalledSdk();
    const sdkEntry = import.meta.resolve(AGENT_SDK_PACKAGE);
    const manifest = manifestSchema(await readJson(new URL("manifest.json", sdkEntry)));

    expect(manifest.version).toBe(installed.claudeCodeVersion);
    expect(manifest.platforms["linux-x64"]?.binary).toBe("claude");
  });
});
