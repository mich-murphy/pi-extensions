import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { HookCallback, SDKMessage, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { buildAgentRequest } from "../../agent-request";
import type { AgentRequest } from "../../agent-request";
import type { AgentSdkRun, BridgeEvent } from "../../bridge";
import type { CacheUsageMetadata } from "../../cache-tracker";
import { models } from "../../models";
import type { ModelFamily } from "../../models";
import { formatSdkRunError } from "../../sdk/failure-diagnostics";
import { createClaudeAgentSdkRunner } from "../../sdk/runner";
import type { ModelObservation } from "../../sdk/runner";
import { subscriptionEnvironment } from "../../sdk/subscription-environment";
import { contextFixture, drain, modelFixture } from "../fixtures";
import type { SdkQueryParameters } from "../runner-fixture";
import { reply } from "./messages.native";
import type { Response } from "./messages.native";
import { dummyKey, ledger, listen } from "./transport.native";
import type { Wire } from "./transport.native";

export function modelFor(family: ModelFamily) {
  const config = models.find((model) => model.sdkModel === family);
  assert(config !== undefined);
  return {
    ...modelFixture(config),
    contextWindow: config.contextWindow,
    maxTokens: config.maxTokens,
  };
}

export function declaration(name: string, field: string) {
  return {
    name,
    description: `Offline ${name}`,
    parameters: Type.Object({ [field]: Type.String() }),
  };
}

export function request(tools = [declaration("read", "path")]) {
  return buildAgentRequest(
    contextFixture({ tools, messages: [{ role: "user", content: "Offline probe" }] }),
  );
}

function recorded(event: BridgeEvent) {
  return event.type === "failed"
    ? { type: event.type, tag: event.error._tag, message: formatSdkRunError(event.error) }
    : event;
}

type Params = SdkQueryParameters;
export type UsageQuery = CacheUsageMetadata["query"];
export type ReportedMessage = Extract<SDKMessage, { type: "result" | "user" }>;

export class TurnReport {
  readonly sdk: Array<ReportedMessage> = [];
  readonly init: Array<{ version: string; mcp: unknown }> = [];
  readonly notices: Array<unknown> = [];
  readonly retryNotices: Array<string> = [];
  readonly pre: Array<{
    id: string;
    name: string;
    input: unknown;
    forwarded: unknown;
    output: unknown;
  }> = [];
  readonly batches: Array<{ calls: unknown; output: unknown }> = [];
  readonly events: Array<ReturnType<typeof recorded>> = [];
  readonly models: Array<ModelObservation> = [];
  readonly usage: Array<UsageQuery> = [];
  readonly wire: Array<Wire> = [];
  readonly headerSentinels: Array<unknown> = [];
  readonly spawned: Array<{ command: string; address: string }> = [];
  selector: string | undefined;
  prompt: Pick<AgentRequest, "promptBlocks" | "cacheBreakpoints"> | undefined;
  constructor(readonly number: number) {}
}

export type Plan = {
  readonly responses: ReadonlyArray<Response>;
  readonly hello?: boolean;
  readonly inject?: boolean;
  readonly abortOnResult?: boolean;
  readonly replaceTerminal?: boolean;
  readonly onEntry?: (turn: number) => void;
};

function wrapHooks(options: Params["options"], turn: TurnReport, plan: Plan) {
  const first =
    (hook: HookCallback): HookCallback =>
    async (input, id, context) => {
      if (input.hook_event_name !== "PreToolUse") {
        return hook(input, id, context);
      }
      const forwarded =
        plan.inject === true && turn.number === 1 && turn.pre.length === 0 ? {} : input.tool_input;
      const output = await hook({ ...input, tool_input: forwarded }, id, context);
      turn.pre.push({
        id: input.tool_use_id,
        name: input.tool_name,
        input: input.tool_input,
        forwarded,
        output,
      });
      return output;
    };
  const batch =
    (hook: HookCallback): HookCallback =>
    async (input, id, context) => {
      const output = await hook(input, id, context);
      if (input.hook_event_name === "PostToolBatch") {
        turn.batches.push({ calls: input.tool_calls, output });
      }
      return output;
    };
  return {
    PreToolUse:
      options?.hooks?.PreToolUse?.map((matcher) => ({
        ...matcher,
        hooks: matcher.hooks.map(first),
      })) ?? [],
    PostToolBatch:
      options?.hooks?.PostToolBatch?.map((matcher) => ({
        ...matcher,
        hooks: matcher.hooks.map(batch),
      })) ?? [],
  };
}

function observeSdk(turn: TurnReport, message: SDKMessage) {
  if (message.type === "result" || message.type === "user") {
    turn.sdk.push(message);
  }
  if (message.type !== "system") {
    return;
  }
  if (message.subtype === "init") {
    turn.init.push({ version: message.claude_code_version, mcp: message.mcp_servers });
  }
  if (message.subtype === "model_refusal_no_fallback") {
    turn.notices.push(message);
  }
  if (message.subtype === "api_retry") {
    turn.retryNotices.push(message.subtype);
  }
}

function childTracker(record: (command: string) => void) {
  const children: Array<Promise<void>> = [];
  return {
    spawn: ({ command, args, cwd, env }: SpawnOptions) => {
      record(command);
      const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
      children.push(
        new Promise((resolve) => {
          child.once("close", () => {
            resolve();
          });
        }),
      );
      return child;
    },
    async closed() {
      await Promise.all(children);
    },
  };
}

async function scenario(plan: Plan) {
  const parent = process.env.HOME;
  const executable = process.env.PI_CLAUDE_PATH;
  assert(parent !== undefined && executable !== undefined);
  const dir = await mkdtemp(join(parent, "scenario-"));
  const cwd = join(dir, "project");
  await mkdir(cwd);
  const env = subscriptionEnvironment({
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR,
    PI_CLAUDE_PATH: executable,
    PI_OFFLINE: process.env.PI_OFFLINE,
    PI_SKIP_VERSION_CHECK: process.env.PI_SKIP_VERSION_CHECK,
    PI_TELEMETRY: process.env.PI_TELEMETRY,
    PI_CLAUDE_ALLOW_EXTRA_USAGE: process.env.PI_CLAUDE_ALLOW_EXTRA_USAGE,
    HOME: dir,
    ...(plan.hello === true ? null : { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }),
    PI_CODING_AGENT_DIR: join(dir, "agent"),
    CLAUDE_CODE_TMPDIR: dir,
  });
  const log = ledger();
  const turns: Array<TurnReport> = [];
  const transports: Array<Awaited<ReturnType<typeof listen>>> = [];
  const children: Array<ReturnType<typeof childTracker>> = [];
  const controller = new AbortController();
  const deadline = AbortSignal.timeout(30_000);
  const abort = () => {
    controller.abort();
  };
  deadline.addEventListener("abort", abort, { once: true });
  let active: TurnReport | undefined;

  const runner = createClaudeAgentSdkRunner({
    sdkEnvironment: env,
    validationRecovery: "pi-tool-loop",
    modelObserver: (observation) => active?.models.push(observation),
    cacheDiagnostics: (_model, { promptBlocks, cacheBreakpoints }) => {
      const turn = active;
      assert(turn !== undefined);
      turn.prompt = { promptBlocks, cacheBreakpoints };
      return (_usage, metadata) => turn.usage.push(metadata?.query);
    },
    async *runSdkQuery(params) {
      const turn = active;
      assert(turn !== undefined);
      plan.onEntry?.(turn.number);
      turn.selector = params.options?.model;
      const transport = await listen(log, turn.number, plan.hello ?? false, (body, req, res) => {
        turn.wire.push(body);
        turn.headerSentinels.push(req.headers["x-pi-host-settings"] ?? null);
        const response = plan.responses[turn.number - 1];
        if (response === undefined) {
          res.writeHead(400).end();
        } else {
          reply(res, body.model, turn.number, response);
        }
      });
      transports.push(transport);
      const child = childTracker((command) =>
        turn.spawned.push({ command, address: transport.address }),
      );
      children.push(child);
      const live = query({
        prompt: params.prompt,
        options: {
          ...params.options,
          cwd,
          env: {
            ...params.options?.env,
            ANTHROPIC_BASE_URL: transport.url,
            ANTHROPIC_API_KEY: dummyKey,
          },
          hooks: wrapHooks(params.options, turn, plan),
          spawnClaudeCodeProcess: child.spawn,
        },
      });
      try {
        for await (const message of live) {
          observeSdk(turn, message);
          if (message.type === "result" && plan.abortOnResult === true) {
            controller.abort();
          }
          yield message.type === "result" && plan.replaceTerminal === true
            ? { ...message, stop_reason: "max_tokens", terminal_reason: "completed" }
            : message;
        }
      } finally {
        live.close();
        await child.closed();
      }
    },
  });
  async function* run(...[input, model, options]: Parameters<AgentSdkRun>) {
    const turn = new TurnReport(turns.length + 1);
    turns.push(turn);
    active = turn;
    const signal = AbortSignal.any([
      controller.signal,
      ...(options?.signal === undefined ? [] : [options.signal]),
    ]);
    for await (const event of runner(input, model, { ...options, signal })) {
      turn.events.push(recorded(event));
      yield event;
    }
  }
  return {
    cwd,
    env,
    run,
    turns,
    log,
    async probe(family: ModelFamily, input: AgentRequest, options?: SimpleStreamOptions) {
      await drain(run(input, modelFor(family), options));
    },
    async close() {
      deadline.removeEventListener("abort", abort);
      controller.abort();
      await Promise.all(children.map(async (child) => child.closed()));
      await Promise.all(transports.map(async (transport) => transport.close()));
    },
    report() {
      return { turns, attempts: log.attempts, ledger: log.rows };
    },
  };
}

export type Scenario = Awaited<ReturnType<typeof scenario>>;
export type ScenarioReport = ReturnType<Scenario["report"]>;

export async function usingScenario<T>(plan: Plan, exercise: (state: Scenario) => Promise<T>) {
  const state = await scenario(plan);
  const result = await exercise(state).finally(async () => state.close());
  return { ...state.report(), result };
}

export async function idleModels() {
  const state = await scenario({ responses: [] });
  const transport = await listen(state.log, 0, false, (_body, _req, res) =>
    res.writeHead(400).end(),
  );
  const child = childTracker(() => undefined);
  const executable = process.env.PI_CLAUDE_PATH;
  assert(executable !== undefined);
  const idle = query({
    prompt: (async function* () {
      yield* [];
    })(),
    options: {
      cwd: state.cwd,
      pathToClaudeCodeExecutable: executable,
      env: { ...state.env, ANTHROPIC_BASE_URL: transport.url, ANTHROPIC_API_KEY: dummyKey },
      tools: [],
      settingSources: [],
      skills: [],
      strictMcpConfig: true,
      persistSession: false,
      spawnClaudeCodeProcess: child.spawn,
      abortController: new AbortController(),
    },
  });
  const supported = await idle.supportedModels().finally(async () => {
    idle.close();
    await child.closed();
    await transport.close();
    await state.close();
  });
  return { supported, ...state.report() };
}
