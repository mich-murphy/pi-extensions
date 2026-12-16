import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { contentText, getCurrentTools, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import {
  convertToLlm,
  createAgentSession,
  DefaultResourceLoader,
  estimateTokens,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { AgentSession, CreateAgentSessionOptions } from "@earendil-works/pi-coding-agent";

const HISTORY_TOOLS = ["search_history", "read_history"];
const CLAUDE_RECOVERY = "pi_claude_sdk_validation_error";
const OFFLINE_MODEL = "search-offline/scripted";
const REQUEST_LIMIT = 8;
const OUTPUT_PER_REQUEST = 8192;
const TIME_LIMIT_MS = 90_000;
const SYSTEM_PROMPT = "Answer the user’s question accurately.";
const extensionPath = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));

export type TrialInput = {
  history: ReadonlyArray<string>;
  summary: string;
  prompt: string;
  search: boolean;
  model: string;
};

export type TrialResult = {
  answer: string;
  model: string;
  tools: Array<string>;
  calls: Array<string>;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  seconds: number;
  toolDescriptions: Record<string, string>;
  toolResults: Array<{ name: string; isError: boolean; text: string }>;
  modelRequests: number;
};

function seedBranch(cwd: string, input: TrialInput) {
  const manager = SessionManager.inMemory(cwd);
  let tokensBefore = 0;
  for (const content of input.history) {
    const message = { role: "user", content, timestamp: Date.now() } as const;
    manager.appendMessage(message);
    tokensBefore += estimateTokens(message);
  }
  const id = manager.appendCompaction(input.summary, null, tokensBefore);
  return { manager, summaryText: projectedSummary(manager, id, input.summary) };
}

function projectedSummary(manager: SessionManager, id: string, expected: string) {
  const entry = manager.getBranch().at(-1);
  const context = manager.buildSessionContext().messages;
  const [summary] = context;
  if (
    entry?.type !== "compaction" ||
    entry.firstKeptEntryId !== id ||
    context.length !== 1 ||
    summary?.role !== "compactionSummary" ||
    summary.summary !== expected
  ) {
    throw new Error("Pi did not restore a retain-none compaction");
  }
  return readSummary(convertToLlm(context));
}

function readSummary([projected]: Array<Message>) {
  if (projected?.role !== "user") {
    throw new Error("Pi did not project the compaction summary to a user message");
  }
  return contentText(projected.content);
}

function verifyContext(
  messages: Array<Message>,
  summary: string,
  prompt: string,
  initial: boolean,
) {
  const users = messages.flatMap((message) =>
    message.role === "user" ? [contentText(message.content)] : [],
  );
  if (users.length !== 2 || users[0] !== summary || users[1] !== prompt) {
    throw new Error("Unexpected user messages: expected only the summary and final prompt");
  }
  if (initial && messages.some(({ role }) => role !== "user" && role !== "system")) {
    throw new Error("Unexpected initial conversation history");
  }
}

function declaredTools(messages: Array<Message>, expected: ReadonlyArray<string>) {
  const declarations = getCurrentTools(messages);
  const names = declarations.map(({ name }) => name);
  if (names.length !== expected.length || expected.some((name) => !names.includes(name))) {
    throw new Error(`Unexpected model-facing tools: ${names.join(", ")}`);
  }
  return declarations;
}

function observeRequests(
  session: AgentSession,
  input: TrialInput,
  summary: string,
  modelId: string,
  expected: ReadonlyArray<string>,
  deadline: AbortSignal,
) {
  const observed = { requests: 0, declarations: getCurrentTools([]) };
  const stream = session.agent.streamFunction;
  session.agent.streamFunction = async (model, context, options) => {
    deadline.throwIfAborted();
    if (observed.requests >= REQUEST_LIMIT) {
      throw new Error(`Model-request limit reached (${REQUEST_LIMIT})`);
    }
    if (`${model.provider}/${model.id}` !== modelId) {
      throw new Error(`Unexpected dispatched model ${model.provider}/${model.id}`);
    }
    const reasoning = options?.reasoning;
    if (input.model !== "offline" && reasoning !== "medium") {
      throw new Error(`Unexpected dispatched thinking level: ${reasoning}`);
    }
    verifyContext(context.messages, summary, input.prompt, observed.requests === 0);
    const declarations = declaredTools(context.messages, expected);
    if (observed.requests === 0) {
      observed.declarations = declarations;
    }
    observed.requests++;
    const signal = options?.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
    return stream(model, context, {
      ...options,
      signal,
      maxTokens: Math.min(model.maxTokens, OUTPUT_PER_REQUEST),
    });
  };
  return observed;
}

function observeResponses(session: AgentSession, modelId: string, expected: ReadonlyArray<string>) {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const calls: Array<string> = [];
  const toolResults: TrialResult["toolResults"] = [];
  let last: AssistantMessage | undefined;
  let failure: string | undefined;
  const allowed = new Set(expected);
  if (modelId.startsWith("claude/")) {
    allowed.add(CLAUDE_RECOVERY);
  }
  function recordAssistant(message: AssistantMessage) {
    last = message;
    for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      usage[key] += message.usage[key];
    }
    if (["error", "aborted", "length"].includes(message.stopReason)) {
      failure ??= message.errorMessage ?? `Assistant stopped with ${message.stopReason}`;
    }
  }
  session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "assistant") {
      recordAssistant(event.message);
    } else if (event.type === "tool_execution_start") {
      calls.push(event.toolName);
      if (!allowed.has(event.toolName)) {
        failure ??= `Attempted undeclared tool: ${event.toolName}`;
      }
    } else if (event.type === "message_end" && event.message.role === "toolResult") {
      toolResults.push({
        name: event.message.toolName,
        isError: event.message.isError,
        text: contentText(event.message.content),
      });
    }
  });
  return () => ({ usage, calls, toolResults, last, failure });
}

function finalAnswer(last: AssistantMessage | undefined, modelId: string, requests: number) {
  if (requests === 0 || last?.stopReason !== "stop") {
    throw new Error("Trial did not reach a final assistant turn");
  }
  const model = `${last.provider}/${last.model}`;
  if (model !== modelId) {
    throw new Error(`Requested ${modelId}, but assistant reported ${model}`);
  }
  const answer = contentText(last.content);
  if (answer.trim() === "") {
    throw new Error("Trial ended without a text answer");
  }
  return { answer, model };
}

async function promptTrial(
  session: AgentSession,
  input: TrialInput,
  summary: string,
  modelId: string,
): Promise<TrialResult> {
  const deadline = AbortSignal.timeout(TIME_LIMIT_MS);
  const expected = input.search ? HISTORY_TOOLS : [];
  const observed = observeRequests(session, input, summary, modelId, expected, deadline);
  const transcript = observeResponses(session, modelId, expected);
  const start = performance.now();
  await session.prompt(input.prompt, { expandPromptTemplates: false });
  await session.waitForIdle();
  if (deadline.aborted) {
    throw new Error(`Trial exceeded ${TIME_LIMIT_MS} ms`);
  }
  const { usage, calls, toolResults, last, failure } = transcript();
  if (failure !== undefined) {
    throw new Error(failure);
  }
  const { answer, model } = finalAnswer(last, modelId, observed.requests);
  if (Object.values(usage).some((value) => !Number.isFinite(value) || value < 0)) {
    throw new Error("Invalid model usage");
  }
  return {
    answer,
    model,
    tools: observed.declarations.map(({ name }) => name),
    calls,
    ...usage,
    seconds: (performance.now() - start) / 1000,
    toolDescriptions: Object.fromEntries(
      observed.declarations.map(({ name, description }) => [name, description]),
    ),
    toolResults,
    modelRequests: observed.requests,
  };
}

function resolveModel(input: TrialInput) {
  const offline = input.model === "offline";
  const modelId = offline ? OFFLINE_MODEL : input.model;
  const [provider = "", ...idParts] = modelId.split("/");
  const id = idParts.join("/");
  const claude = provider === "claude";
  if (!id || (!offline && provider !== "openai" && !claude)) {
    throw new Error(`Expected a physical openai/... or claude/... model: ${modelId}`);
  }
  return {
    modelId,
    provider,
    id,
    offline,
    claude,
    effort: offline ? ("off" as const) : ("medium" as const),
  };
}

type Target = ReturnType<typeof resolveModel>;

async function loadResources(cwd: string, search: boolean, { offline, claude }: Target) {
  const settingsManager = SettingsManager.inMemory({
    cacheWarming: "off",
    retry: { enabled: false, provider: { maxRetries: 0 } },
    compaction: { enabled: false },
  });
  const paths = [
    ...(search ? [extensionPath("packages/pi-search/index.ts")] : []),
    ...(claude ? [extensionPath("packages/pi-claude/index.ts")] : []),
    ...(offline ? [extensionPath("packages/pi-search/test/fixtures/scripted-model.ts")] : []),
  ];
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
    noThemes: true,
    noPromptTemplates: true,
    disabledBuiltinExtensions: ["mcp"],
    additionalExtensionPaths: paths,
    systemPrompt: SYSTEM_PROMPT,
  });
  await resourceLoader.reload();
  const { errors, extensions } = resourceLoader.getExtensions();
  if (errors.length || extensions.length !== paths.length) {
    throw new Error(
      `Unexpected extension loadout: ${JSON.stringify(errors)}; loaded ${extensions.length}, expected ${paths.length}`,
    );
  }
  return { settingsManager, resourceLoader };
}

async function openSession(input: TrialInput, cwd: string, runtime: ModelRuntime, target: Target) {
  const { provider, id, modelId, offline, claude, effort } = target;
  const { settingsManager, resourceLoader } = await loadResources(cwd, input.search, target);
  const { manager, summaryText } = seedBranch(cwd, input);
  const initial = runtime.getPhysicalModel(provider, id);
  if (!initial && !offline && !claude) {
    throw new Error(`Unknown physical model ${modelId}`);
  }
  const options: CreateAgentSessionOptions = {
    cwd,
    agentDir: cwd,
    settingsManager,
    resourceLoader,
    modelRuntime: runtime,
    sessionManager: manager,
    thinkingLevel: effort,
    noTools: "builtin",
    excludeTools: ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"],
  };
  const { session } = await createAgentSession(initial ? { ...options, model: initial } : options);
  return { session, initial: initial !== undefined, summaryText };
}

function verifyRegistration(session: AgentSession, search: boolean, claude: boolean) {
  const allowed = new Set([...(search ? HISTORY_TOOLS : []), ...(claude ? [CLAUDE_RECOVERY] : [])]);
  if (session.getAllTools().some(({ name }) => !allowed.has(name))) {
    throw new Error("Unexpected registered tool");
  }
  if (session.getActiveToolNames().some((name) => name !== CLAUDE_RECOVERY)) {
    throw new Error("Tools were activated before session_start");
  }
}

async function pinModel(
  session: AgentSession,
  runtime: ModelRuntime,
  target: Target,
  initial: boolean,
) {
  const { provider, id, modelId, effort } = target;
  const model = runtime.getPhysicalModel(provider, id);
  if (!model || !getSupportedThinkingLevels(model).includes(effort)) {
    throw new Error(`Cannot pin ${modelId} at ${effort} thinking`);
  }
  if (!initial) {
    await session.setModel(model);
    session.setThinkingLevel(effort);
  }
  if (
    `${session.model?.provider}/${session.model?.id}` !== modelId ||
    session.thinkingLevel !== effort
  ) {
    throw new Error(`Model fallback or thinking-level clamp for ${modelId}`);
  }
}

async function runInDirectory(
  input: TrialInput,
  cwd: string,
  authPath: string,
): Promise<TrialResult> {
  const target = resolveModel(input);
  const { provider, offline, claude } = target;
  const runtime = await ModelRuntime.create({
    authPath: offline ? join(cwd, "auth.json") : authPath,
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: !offline && !claude,
  });
  try {
    if (provider === "openai" && !runtime.isUsingSubscription(provider)) {
      throw new Error("OpenAI trials require a subscription login in Pi");
    }
    const { session, initial, summaryText } = await openSession(input, cwd, runtime, target);
    try {
      verifyRegistration(session, input.search, claude);
      const extensionErrors: Array<string> = [];
      await session.bindExtensions({
        onError: ({ event, error }) => {
          extensionErrors.push(`${event}: ${error}`);
        },
      });
      await pinModel(session, runtime, target, initial);
      if (extensionErrors.length) {
        throw new Error(extensionErrors.join("; "));
      }
      const result = await promptTrial(session, input, summaryText, target.modelId);
      if (extensionErrors.length) {
        throw new Error(extensionErrors.join("; "));
      }
      return result;
    } finally {
      try {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        session.dispose();
      }
    }
  } finally {
    await runtime.settleCredentialWrites();
  }
}

export async function runTrial(input: TrialInput): Promise<TrialResult> {
  const originalCwd = process.cwd();
  const authPath = resolve(getAgentDir(), "auth.json");
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-history-")));
  const claude = input.model.startsWith("claude/");
  const record = process.env.SEARCH_RPC_RECORD;
  try {
    if (claude) {
      process.chdir(cwd);
    }
    if (input.model === "offline") {
      delete process.env.SEARCH_RPC_RECORD;
    }
    return await runInDirectory(input, cwd, authPath);
  } finally {
    if (claude) {
      process.chdir(originalCwd);
    }
    if (input.model === "offline" && record !== undefined) {
      process.env.SEARCH_RPC_RECORD = record;
    }
    rmSync(cwd, { recursive: true, force: true });
  }
}
