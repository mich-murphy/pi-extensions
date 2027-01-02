import { statSync } from "node:fs";
import process from "node:process";
import { createSdkMcpServer, query } from "@anthropic-ai/claude-agent-sdk";
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { Cause, Data, Effect, Match, Result, Schema, Stream } from "effect";
import type { Scope, Types } from "effect";
import type { AgentRequest } from "../agent-request";
import type { AgentSdkRun, BridgeEvent, TokenUsage } from "../bridge";
import type { CacheDiagnosticTracker, CacheUsageMetadata } from "../cache-tracker";
import { sdkModelSelectorFor, undatedModelId } from "../models";
import { resolveClaudeExecutable, tooOldClaudeCode } from "./claude-executable";
import { createDeferredCallCapture, createDeferredPiTools } from "./deferred-tools";
import type { DeferredCallCapture } from "./deferred-tools";
import {
  SdkMissingResultError,
  SdkOverageError,
  SdkProtocolError,
  SdkInternalContinuationError,
  SdkQueryError,
  SdkResultError,
  SdkStreamInterruptedError,
  SdkToolContractError,
} from "./errors";
import type { SdkRunError } from "./errors";
import { instrumentEvent, instrumentRequest } from "./instrumentation";
import { applyUsage, contextWindowFor, maxOutputTokensFor, parseSdkMessage } from "./messages";
import type { SdkMessage } from "./messages";
import { buildPromptStream, cacheTtlFor } from "./prompt-stream";
import type { CacheTtl } from "./prompt-stream";
import { queryDiagnostics } from "./query-diagnostics";
import { ownQuery } from "./query-lifetime";
import type { QueryLifetime } from "./query-lifetime";
import { effectiveResultCategory } from "./result-failure";
import { extraUsageAllowed, subscriptionEnvironment } from "./subscription-environment";
import { compileToolCatalog } from "./tool-catalog";
import type { CatalogTool } from "./tool-catalog";

export type RunSdkQuery = (params: Readonly<Parameters<typeof query>[0]>) => AsyncIterable<unknown>;

export type ModelObservation = {
  readonly selector: string;
  readonly canonicalModel: string;
  readonly contextWindow: number | undefined;
  readonly maxOutputTokens: number | undefined;
};

export type RunnerOptions = {
  readonly runSdkQuery?: RunSdkQuery;
  readonly claudeExecutable?: string;
  readonly validationRecovery?: "pi-tool-loop";
  readonly createMcpServer?: typeof createSdkMcpServer;
  readonly sdkEnvironment?: Readonly<Record<string, string | undefined>>;
  readonly cacheDiagnostics?: CacheDiagnosticTracker | undefined;
  readonly modelObserver?: (observation: ModelObservation) => void;
  readonly usageLimitObserver?: (limit: UsageLimitObservation) => void | Promise<void>;
  readonly allowExtraUsage?: () => boolean;
};

export type UsageLimitObservation = {
  readonly resetsAt: number;
};

type SdkQueryParameters = Parameters<RunSdkQuery>[0];

type Collaborators = RunnerOptions &
  Required<
    Pick<RunnerOptions, "runSdkQuery" | "sdkEnvironment" | "createMcpServer" | "allowExtraUsage">
  >;

function failed(error: SdkRunError): BridgeEvent {
  return { type: "failed", error };
}

type Turn = {
  readonly request: AgentRequest;
  readonly model: Model<Api>;
  readonly options: SimpleStreamOptions | undefined;
};

type QueryWiring = {
  readonly cwd: string;
  readonly executable: string;
  readonly abortController: AbortController;
  readonly hook: HookCallback;
  readonly batchHook: HookCallback;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly ttl: CacheTtl;
  readonly onFallback: () => void;
  readonly createMcpServer: typeof createSdkMcpServer;
  readonly catalog: ReadonlyArray<CatalogTool>;
};

type QueryCapture = {
  readonly deferred: DeferredCallCapture;
  readonly fallbackCalls: number;
  readonly error: SdkRunError | undefined;
  readonly onFallback: () => void;
};

function createQueryCapture(
  catalog: ReadonlyArray<CatalogTool>,
  controller: AbortController,
  validationRecovery: RunnerOptions["validationRecovery"],
): QueryCapture {
  const deferred = createDeferredCallCapture(catalog);
  let fallbackCalls = 0;
  let fallbackError: SdkResultError | undefined;

  return {
    deferred,
    get fallbackCalls() {
      return fallbackCalls;
    },
    get error() {
      return (
        fallbackError ??
        (validationRecovery === undefined &&
        [
          deferred.invalidGatewayCalls,
          deferred.unexpectedToolCalls,
          deferred.uncapturedBatchCalls,
          deferred.sdkRejectedCalls,
        ].some((count) => count !== 0)
          ? new SdkResultError({
              terminalReason: "tool_deferred_unavailable",
              category: "tool-contract",
            })
          : undefined)
      );
    },
    onFallback: () => {
      fallbackCalls += 1;
      fallbackError ??= new SdkResultError({
        terminalReason: "tool_deferred_unavailable",
        category: "tool-contract",
      });
      controller.abort(fallbackError);
    },
  };
}

const thinkingBudgets = { minimal: 1024, low: 2048, medium: 8192, high: 16_384 } as const;

const SESSION_TITLE = "Pi Coding Agent turn";
const LAST_RESORT_SDK_TURNS_AGAINST_VALIDATION_RETRIES = 8;

function usesManualThinkingBudget(model: Model<Api>): boolean {
  return undatedModelId(sdkModelSelectorFor(model.id)) === "claude-haiku-4-5";
}

function reasoningOptions({
  model,
  options,
}: Turn): Pick<NonNullable<SdkQueryParameters["options"]>, "thinking" | "effort"> {
  if (!model.reasoning) {
    return {};
  }

  const manualBudget = usesManualThinkingBudget(model);
  if (!options?.reasoning) {
    return manualBudget ? { thinking: { type: "disabled" } } : {};
  }

  const { reasoning } = options;
  if (manualBudget) {
    const level = reasoning === "xhigh" || reasoning === "max" ? "high" : reasoning;
    const requested = options.thinkingBudgets?.[level];

    const budget =
      requested !== undefined && Number.isFinite(requested) ? requested : thinkingBudgets[level];

    return {
      thinking: {
        type: "enabled",
        budgetTokens: Math.max(1024, Math.min(Math.floor(budget), model.maxTokens - 1024)),
      },
    };
  }

  return { effort: reasoning === "minimal" ? "low" : reasoning };
}

function claudeCodeRetries(requested: number | undefined): number {
  return requested !== undefined && Number.isFinite(requested)
    ? Math.max(0, Math.floor(requested))
    : 0;
}

type QueryEnvironment = QueryWiring["env"] & {
  CLAUDE_CODE_MAX_RETRIES: string;
  CLAUDE_CODE_MAX_OUTPUT_TOKENS?: string;
};

const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));

function queryParameters(
  turn: Turn,
  {
    cwd,
    executable,
    abortController,
    hook,
    batchHook,
    env,
    ttl,
    onFallback,
    createMcpServer,
    catalog,
  }: QueryWiring,
): SdkQueryParameters {
  const { request, model, options: streamOptions } = turn;
  const maxTokens = streamOptions?.maxTokens;

  const queryEnv: QueryEnvironment = {
    ...env,
    CLAUDE_CODE_MAX_RETRIES: String(claudeCodeRetries(streamOptions?.maxRetries)),
  };

  if (maxTokens !== undefined && Number.isFinite(maxTokens) && maxTokens >= 1) {
    queryEnv.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(Math.floor(maxTokens));
  }

  const options: NonNullable<SdkQueryParameters["options"]> = {
    abortController,
    cwd,
    pathToClaudeCodeExecutable: executable,
    permissionMode: "dontAsk",
    verbatimPrompts: true,
    model: sdkModelSelectorFor(model.id),
    ...reasoningOptions(turn),
    includePartialMessages: true,
    persistSession: false,
    ...(isUuid(streamOptions?.sessionId) && { sessionId: streamOptions.sessionId }),
    maxTurns: LAST_RESORT_SDK_TURNS_AGAINST_VALIDATION_RETRIES,
    title: SESSION_TITLE,
    systemPrompt: request.systemPrompt,
    settingSources: [],
    tools: [],
    strictMcpConfig: true,
    skills: [],
    env: queryEnv,
    hooks: {
      PreToolUse: [{ hooks: [hook], onFailure: "block" }],
      PostToolBatch: [{ hooks: [batchHook], onFailure: "block" }],
    },
  };

  const prompt = buildPromptStream(request.promptBlocks, request.cacheBreakpoints, ttl);
  if (catalog.length === 0) {
    return { prompt, options };
  }

  options.mcpServers = {
    pi: createMcpServer({
      name: "pi",
      version: "0.1.0",
      tools: createDeferredPiTools(catalog, onFallback),
      alwaysLoad: true,
    }),
  };
  options.allowedTools = ["mcp__pi__*"];

  return { prompt, options };
}

function failedResultEvent(
  { terminalReason, category }: SdkResultError,
  { apiError, usageLimitRejected, refusalCategory }: QueryProgress,
): BridgeEvent {
  const exhausted = usageLimitRejected && apiError === "rate_limit" && category === "provider";

  return failed(
    new SdkResultError({
      terminalReason,
      category: exhausted ? "usage-limit" : category,
      apiError,
      refusalCategory,
    }),
  );
}

function lostToolCall(
  { assistantToolUses, modelRequests }: QueryProgress,
  reportedInResult: boolean,
): boolean {
  if (assistantToolUses === 0 && !reportedInResult) {
    return false;
  }

  return modelRequests <= 1;
}

function terminalEvent(
  progress: QueryProgress,
  { calls, batchStopped }: DeferredCallCapture,
): BridgeEvent {
  const result = progress.result?.result;

  if (!result) {
    return failed(new SdkMissingResultError());
  }

  if (result._tag === "failed") {
    return failedResultEvent(result.error, progress);
  }

  const deferred =
    result.stopReason === "stop" &&
    (result.terminalReason === "tool_deferred" ||
      (batchStopped && result.terminalReason === "hook_stopped"));

  if (calls.length === 0) {
    if (batchStopped) {
      return failed(
        new SdkProtocolError({
          messageType: "result",
          detail: "stopped batch had no recoverable calls",
        }),
      );
    }

    if (deferred) {
      const detail = "tool handoff terminal result captured no calls";

      return failed(new SdkProtocolError({ messageType: "result", detail }));
    }

    if (lostToolCall(progress, result.reportedToolUse === true)) {
      return failed(new SdkStreamInterruptedError({ evidence: "lost-tool-call" }));
    }
  } else if (!deferred) {
    const detail = `captured deferred calls but terminal_reason was ${result.terminalReason ?? "missing"}`;

    return failed(new SdkProtocolError({ messageType: "result", detail }));
  }

  return deferred ? { type: "tool_calls", calls } : { type: "done", reason: result.stopReason };
}

type QueryProgress = {
  readonly usage: TokenUsage | undefined;
  readonly observedModel: string | undefined;
  readonly result: Extract<SdkMessage, { type: "result" }> | undefined;
  readonly apiError: string | undefined;
  readonly refusalCategory: string | undefined;
  readonly usageLimitResetsAt: number | undefined;
  readonly usageLimitRejected: boolean;
  readonly assistantToolUses: number;
  readonly modelRequests: number;
  readonly modelRequestIds: ReadonlySet<string>;
  readonly errorToolResults: number;
  readonly maxAssistantToolUses: number;
  readonly requestOpen: boolean;
};

type QueryOutcome = Result.Result<QueryProgress, SdkRunError>;

type RequestStart = Extract<SdkMessage, { type: "usage" }>["modelRequestStart"];

function startsNewRequest(progress: QueryProgress, start: RequestStart): boolean {
  const id = start?.id;

  return start !== undefined && (id === undefined || !progress.modelRequestIds.has(id));
}

function modelRequestProgress(
  progress: QueryProgress,
  start: RequestStart,
): Pick<QueryProgress, "modelRequests" | "modelRequestIds"> {
  const id = start?.id;
  const started = startsNewRequest(progress, start);
  const ids = new Set(progress.modelRequestIds);

  if (id !== undefined) {
    ids.add(id);
  }

  return { modelRequests: progress.modelRequests + (started ? 1 : 0), modelRequestIds: ids };
}

type Advanced = { readonly progress: QueryProgress; readonly event: BridgeEvent | undefined };

function advanceUsage(
  progress: QueryProgress,
  message: Extract<SdkMessage, { type: "usage" }>,
): Advanced {
  const usage = applyUsage(progress.usage, message.usage);

  const apiError =
    effectiveResultCategory("provider", message.apiError) === "authentication" ||
    (progress.apiError === "unknown" && message.apiError !== undefined)
      ? message.apiError
      : (progress.apiError ?? message.apiError);

  const started = startsNewRequest(progress, message.modelRequestStart);
  const toolUses = message.assistantToolUses ?? 0;

  return {
    progress: {
      ...progress,
      ...modelRequestProgress(progress, message.modelRequestStart),
      requestOpen: message.requestStopped === true ? false : started || progress.requestOpen,
      usage,
      observedModel: progress.observedModel ?? message.model,
      apiError,
      assistantToolUses: progress.assistantToolUses + toolUses,
      maxAssistantToolUses: Math.max(progress.maxAssistantToolUses, toolUses),
    },
    event: { type: "usage", usage },
  };
}

function advance(progress: QueryProgress, frame: SdkMessage): Advanced {
  const delta = (event: Extract<SdkMessage, { text: string }>): Advanced => ({ progress, event });
  const ignore = (): Advanced => ({ progress, event: undefined });
  return Match.value(frame).pipe(
    Match.withReturnType<Advanced>(),
    Match.discriminatorsExhaustive("type")({
      text_delta: delta,
      thinking_delta: delta,
      usage: (usage) => advanceUsage(progress, usage),
      result: (message) => {
        if (message.usage === undefined) {
          return { progress: { ...progress, result: message }, event: undefined };
        }

        const usage = applyUsage(progress.usage, message.usage, "turn");

        const unchanged =
          progress.usage !== undefined &&
          progress.usage.input === usage.input &&
          progress.usage.output === usage.output &&
          progress.usage.cacheRead === usage.cacheRead &&
          progress.usage.cacheWrite === usage.cacheWrite &&
          progress.usage.cacheWrite1h === usage.cacheWrite1h;

        return {
          progress: { ...progress, usage, result: message },
          event: unchanged ? undefined : { type: "usage", usage },
        };
      },
      tool_results: (message) => {
        return {
          progress: {
            ...progress,
            errorToolResults: progress.errorToolResults + message.errorToolResults,
          },
          event: undefined,
        };
      },
      usage_limit: (message) => {
        return {
          progress: {
            ...progress,
            usageLimitResetsAt: message.resetsAt,
            usageLimitRejected: message.rejected,
          },
          event: undefined,
        };
      },

      refusal: (message) => ({
        progress: { ...progress, refusalCategory: message.category },
        event: undefined,
      }),
      api_retry: ignore,
      ignored: ignore,
    }),
  );
}

type QueryStep = Data.TaggedEnum<{
  event: { readonly event: BridgeEvent };
  end: { readonly outcome: QueryOutcome; readonly progress: QueryProgress };
}>;

const QueryStep = Data.taggedEnum<QueryStep>();

const initialProgress = (): QueryProgress => ({
  usage: undefined,
  observedModel: undefined,
  result: undefined,
  apiError: undefined,
  refusalCategory: undefined,
  usageLimitResetsAt: undefined,
  usageLimitRejected: false,
  assistantToolUses: 0,
  modelRequests: 0,
  modelRequestIds: new Set(),
  errorToolResults: 0,
  maxAssistantToolUses: 0,
  requestOpen: false,
});

function interruption(
  progress: QueryProgress,
  message: SdkMessage,
): SdkStreamInterruptedError | undefined {
  if (!progress.requestOpen) {
    return undefined;
  }

  if (message.type === "api_retry") {
    return new SdkStreamInterruptedError({ evidence: "api-retry" });
  }

  return message.type === "usage" && startsNewRequest(progress, message.modelRequestStart)
    ? new SdkStreamInterruptedError({ evidence: "new-attempt" })
    : undefined;
}

function ended(outcome: QueryOutcome, progress: QueryProgress): QueryStep {
  return QueryStep.end({ outcome, progress });
}

function settle(
  capture: QueryCapture,
  progress: QueryProgress,
  callerSignal: AbortSignal | undefined,
): QueryStep {
  if (capture.error) {
    return ended(Result.fail(capture.error), progress);
  }

  if (callerSignal?.aborted === true && progress.result?.result._tag !== "failed") {
    return ended(Result.fail(SdkQueryError.cancelled("iterate", callerSignal.reason)), progress);
  }

  return ended(Result.succeed(progress), progress);
}

type QueryItem = Result.Result<unknown, SdkRunError> | { readonly _tag: "Halted" };

const HALTED: QueryItem = { _tag: "Halted" };

function stopBeforeAdvance(
  progress: QueryProgress,
  message: SdkMessage,
  extraUsage: () => boolean,
): SdkRunError | undefined {
  if (message.type === "usage_limit" && message.overage !== undefined && !extraUsage()) {
    return message.overage === "direct"
      ? new SdkOverageError({ resetsAt: undefined, direct: true })
      : new SdkOverageError({ resetsAt: message.resetsAt ?? progress.usageLimitResetsAt });
  }

  return interruption(progress, message);
}

function step(
  capture: QueryCapture,
  callerSignal: AbortSignal | undefined,
  extraUsage: () => boolean,
): (
  progress: QueryProgress,
  item: QueryItem,
) => readonly [QueryProgress, ReadonlyArray<QueryStep>] {
  return (progress, item) => {
    if (item._tag === "Halted") {
      return [progress, [settle(capture, progress, callerSignal)]];
    }

    if (capture.error) {
      return [progress, [ended(Result.fail(capture.error), progress)]];
    }

    if (Result.isFailure(item)) {
      return [progress, [ended(Result.fail(item.failure), progress)]];
    }

    const cancelled = callerSignal?.aborted === true;
    const tooOld = cancelled ? undefined : tooOldClaudeCode(item.success);

    if (tooOld !== undefined) {
      const failure = new SdkQueryError({
        operation: "iterate",
        reason: { _tag: "ClaudeCodeTooOld", version: tooOld },
        cause: new Error("Claude Code is older than the supported minimum"),
      });

      return [progress, [ended(Result.fail(failure), progress)]];
    }

    const parsed = parseSdkMessage(item.success);

    if (
      cancelled &&
      (Result.isFailure(parsed) ||
        parsed.success.type !== "result" ||
        parsed.success.result._tag !== "failed")
    ) {
      return [progress, []];
    }

    if (Result.isFailure(parsed)) {
      return [progress, [ended(Result.fail(parsed.failure), progress)]];
    }

    const stopped = stopBeforeAdvance(progress, parsed.success, extraUsage);

    if (stopped !== undefined) {
      return [progress, [ended(Result.fail(stopped), progress)]];
    }

    const { progress: next, event } = advance(progress, parsed.success);
    const steps = event ? [QueryStep.event({ event })] : [];

    return [next, next.result ? [...steps, settle(capture, next, callerSignal)] : steps];
  };
}

function querySteps(
  owner: QueryLifetime,
  capture: QueryCapture,
  turn: Turn,
  extraUsage: () => boolean,
): Stream.Stream<QueryStep> {
  const { signal } = owner.controller;
  const read = Effect.tryPromise({
    try: async () => owner.next(),
    catch: (error) => iterationFailure(capture, signal, error),
  }).pipe(
    Effect.flatMap((item) =>
      item === undefined || Boolean(item.done) ? Cause.done() : Effect.succeed(item.value),
    ),
  );

  return Stream.fromEffectRepeat(read).pipe(
    Stream.mapEffect((event) => {
      const onEvent = turn.options?.onProviderStreamEvent;

      return (
        onEvent === undefined
          ? Effect.void
          : instrumentEvent(signal, async () => onEvent(event, turn.model)).pipe(
              Effect.catch((error) =>
                error instanceof SdkQueryError ? Effect.void : Effect.fail(error),
              ),
            )
      ).pipe(Effect.as(event));
    }),
    Stream.result,
    Stream.concat(Stream.succeed(HALTED)),
    Stream.mapAccum(initialProgress, step(capture, signal, extraUsage)),
    Stream.takeUntil(QueryStep.$is("end")),
  );
}

function iterationFailure(capture: QueryCapture, signal: AbortSignal, cause: unknown): SdkRunError {
  if (capture.error) {
    return capture.error;
  }

  return signal.aborted
    ? SdkQueryError.cancelled("iterate", cause)
    : SdkQueryError.fromCause("iterate", cause);
}

type TurnObservers = {
  readonly selector: string;
  readonly modelObserver: RunnerOptions["modelObserver"];
  readonly usageLimitObserver: RunnerOptions["usageLimitObserver"];
  readonly recordUsage: ReturnType<CacheDiagnosticTracker> | undefined;
};

function conclude(
  outcome: QueryOutcome,
  progress: QueryProgress,
  capture: QueryCapture,
  { selector, modelObserver, usageLimitObserver, recordUsage }: TurnObservers,
): BridgeEvent {
  const { usage, observedModel, result } = progress;

  if (result !== undefined && observedModel !== undefined) {
    modelObserver?.({
      selector,
      canonicalModel: observedModel,
      contextWindow: contextWindowFor(result.modelUsage, observedModel),
      maxOutputTokens: maxOutputTokensFor(result.modelUsage, observedModel),
    });
  }

  const terminal = Result.isFailure(outcome)
    ? failed(outcome.failure)
    : terminalEvent(progress, capture.deferred);

  const checkedTerminal =
    terminal.type !== "failed" && progress.modelRequests > 1
      ? failed(new SdkInternalContinuationError())
      : startedApiFailure(terminal, progress);

  reportUsageLimit(checkedTerminal, progress.usageLimitResetsAt, usageLimitObserver);
  recordUsage?.(usage, queryUsageMetadata(checkedTerminal, progress, capture));

  return checkedTerminal;
}

function queryUsageMetadata(
  terminal: BridgeEvent,
  progress: QueryProgress,
  capture: QueryCapture,
): CacheUsageMetadata {
  const { observedModel, result, apiError } = progress;
  const queryInput: Types.Mutable<Parameters<typeof queryDiagnostics>[0]> = {
    outcome: terminal.type === "failed" ? "failed" : "completed",
    modelUsage: result?.modelUsage ?? {},
    modelRequests: progress.modelRequests,
    assistantToolUses: progress.assistantToolUses,
    maxAssistantToolUses: progress.maxAssistantToolUses,
    errorToolResults: progress.errorToolResults,
    invalidGatewayCalls: capture.deferred.invalidGatewayCalls,
    unexpectedToolCalls: capture.deferred.unexpectedToolCalls,
    uncapturedBatchCalls: capture.deferred.uncapturedBatchCalls,
    sdkRejectedCalls: capture.deferred.sdkRejectedCalls,
    fallbackCalls: capture.fallbackCalls,
  };

  if (result?.numTurns !== undefined) {
    queryInput.numTurns = result.numTurns;
  }

  if (apiError !== undefined) {
    queryInput.apiError = apiError;
  }

  const metadata: Types.Mutable<CacheUsageMetadata> = { query: queryDiagnostics(queryInput) };

  if (observedModel !== undefined) {
    metadata.observedModel = observedModel;
  }

  return metadata;
}

function startedApiFailure(terminal: BridgeEvent, progress: QueryProgress): BridgeEvent {
  if (progress.modelRequests === 0) {
    return terminal;
  }

  return terminal.type === "failed" &&
    terminal.error._tag === "SdkResultError" &&
    terminal.error.terminalReason === "api_error" &&
    effectiveResultCategory(terminal.error.category, terminal.error.apiError) === "provider"
    ? failed(new SdkStreamInterruptedError({ evidence: "api-error" }))
    : terminal;
}

function reportUsageLimit(
  terminal: BridgeEvent,
  resetsAt: number | undefined,
  observer: RunnerOptions["usageLimitObserver"],
): void {
  if (
    resetsAt !== undefined &&
    terminal.type === "failed" &&
    terminal.error._tag === "SdkResultError" &&
    effectiveResultCategory(terminal.error.category, terminal.error.apiError) === "usage-limit"
  ) {
    Result.try(() => {
      void Promise.resolve(observer?.({ resetsAt })).catch(() => undefined);
    });
  }
}

function queryWorkingDirectory(): Result.Result<string, SdkQueryError> {
  return Result.try({
    try: () => {
      const cwd = process.cwd();

      if (!statSync(cwd).isDirectory()) {
        throw new Error("Session working directory is not a directory");
      }

      return cwd;
    },
    catch: (cause) =>
      new SdkQueryError({
        operation: "start",
        reason: { _tag: "WorkingDirectoryUnavailable" },
        cause,
      }),
  });
}

const runTurn = Effect.fnUntraced(function* (
  {
    runSdkQuery,
    claudeExecutable,
    sdkEnvironment,
    cacheDiagnostics,
    modelObserver,
    usageLimitObserver,
    createMcpServer,
    validationRecovery,
    allowExtraUsage,
  }: Collaborators,
  turn: Turn,
): Effect.fn.Return<Stream.Stream<BridgeEvent>, never, Scope.Scope> {
  const { model, options } = turn;
  const signal = options?.signal;

  if (signal?.aborted === true) {
    return Stream.succeed(failed(SdkQueryError.cancelled("start", signal.reason)));
  }

  const owner = yield* ownQuery(signal);
  const abortController = owner.controller;

  const applied = yield* Effect.result(
    instrumentRequest(turn.request, model, options, abortController.signal),
  );

  if (Result.isFailure(applied)) {
    return Stream.succeed(failed(applied.failure));
  }

  if (abortController.signal.aborted) {
    return Stream.succeed(failed(SdkQueryError.cancelled("start", undefined)));
  }

  const request = applied.success;
  const appliedTurn = { ...turn, request };

  const compiled = Result.try({
    try: () => compileToolCatalog(request.tools),
    catch: (error) =>
      error instanceof SdkToolContractError
        ? error
        : new SdkToolContractError({ reason: "schema" }),
  });

  if (Result.isFailure(compiled)) {
    return Stream.succeed(failed(compiled.failure));
  }

  const directory = queryWorkingDirectory();

  if (Result.isFailure(directory)) {
    return Stream.succeed(failed(directory.failure));
  }

  const executable = claudeExecutable ?? resolveClaudeExecutable(sdkEnvironment);

  if (executable === undefined) {
    return Stream.succeed(
      failed(
        new SdkQueryError({
          operation: "start",
          reason: { _tag: "ExecutableNotFound" },
          cause: new Error("claude executable not found"),
        }),
      ),
    );
  }

  const catalog = compiled.success;
  const capture = createQueryCapture(catalog, abortController, validationRecovery);

  const ttl = cacheTtlFor(
    options?.cacheRetention,
    options?.env?.PI_CACHE_RETENTION ?? sdkEnvironment.PI_CACHE_RETENTION,
  );

  const recordUsage = cacheDiagnostics?.(`${model.provider}/${model.id}`, request, {
    ttl,
    reasoning: options?.reasoning,
  });

  const started = Result.try({
    try: () =>
      runSdkQuery(
        queryParameters(appliedTurn, {
          cwd: directory.success,
          executable,
          abortController,
          hook: capture.deferred.hook,
          batchHook: capture.deferred.batchHook,
          onFallback: capture.onFallback,
          createMcpServer,
          catalog,
          env: sdkEnvironment,
          ttl,
        }),
      ),
    catch: (error) => SdkQueryError.fromCause("start", error),
  });

  const observers = {
    selector: sdkModelSelectorFor(model.id),
    modelObserver,
    usageLimitObserver,
    recordUsage,
  };

  if (Result.isFailure(started)) {
    return Stream.succeed(
      conclude(
        Result.fail(capture.error ?? started.failure),
        initialProgress(),
        capture,
        observers,
      ),
    );
  }

  const opened = Result.try({
    try: () => {
      owner.open(started.success);
    },
    catch: (error) => iterationFailure(capture, abortController.signal, error),
  });
  if (Result.isFailure(opened)) {
    return Stream.succeed(
      conclude(Result.fail(opened.failure), initialProgress(), capture, observers),
    );
  }

  return querySteps(owner, capture, appliedTurn, allowExtraUsage).pipe(
    Stream.map(
      QueryStep.$match({
        event: ({ event }) => event,
        end: ({ outcome, progress }) => conclude(outcome, progress, capture, observers),
      }),
    ),
  );
});

export function createClaudeAgentSdkRunner(options: RunnerOptions = {}): AgentSdkRun {
  const sdkEnvironment = options.sdkEnvironment ?? subscriptionEnvironment();
  const collaborators: Collaborators = {
    runSdkQuery: query,
    createMcpServer: createSdkMcpServer,
    allowExtraUsage: () => extraUsageAllowed(sdkEnvironment),
    ...options,
    sdkEnvironment,
  };

  return (request, model, streamOptions) =>
    Stream.toAsyncIterable(
      Stream.unwrap(runTurn(collaborators, { request, model, options: streamOptions })),
    );
}
