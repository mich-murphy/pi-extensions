import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  ClassifierResult,
  Message,
  Model,
  ModelThinkingLevel,
  ProviderClassifier,
} from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ModelRouteReason } from "@earendil-works/pi-coding-agent";
import { Result } from "effect";
import { assert, expect, onTestFinished, vi } from "vitest";
import { scriptedTurn } from "../../../test-support/scripted-turn.ts";
import { catalogOf, createRouter } from "../route.ts";
import type { RouterOptions } from "../route.ts";
import { runRule } from "../sandbox.ts";
import { openRouterStore } from "../store.ts";
import type { SessionMessages } from "../user-messages.ts";

const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
export const MISSING_KEY = "$PI_ROUTER_TEST_KEY_THAT_IS_NEVER_SET";

export const staticModel = {
  id: "auto",
  enabled: true,
  routing_rule_kind: "builtin",
  routing_rule_id: "select_fixed_model",
  routing_rule_config: { modelId: "small/one" },
};

export const decisionModel = {
  ...staticModel,
  routing_rule_id: "classify_route",
  routing_rule_config: {
    classifierModel: "judge/jev",
    routes: [
      { modelId: "small/one", criteria: "Quick questions" },
      { modelId: "large/one", criteria: "Hard work" },
    ],
  },
};

export const customModel = {
  ...staticModel,
  routing_rule_kind: "custom",
  routing_rule_id: "my-rule",
  routing_rule_config: {},
};

export function choosing(routeId: string): string {
  return `export default { route(input) { return { candidateId: input.candidates.find((c) => c.routeId === "${routeId}").id }; } };`;
}

export function draft(source: string, fields: ReadonlyArray<object> = []) {
  return {
    rule_id: "my-rule",
    name: "My rule",
    description: "A rule under test.",
    source,
    config_schema: { version: 1, fields },
  };
}

export function user(content: string): Message {
  return { role: "user", content, timestamp: 0 };
}

export function failedMessage(errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "pi-virtual",
    provider: "router",
    model: "auto",
    usage: { ...NO_COST, totalTokens: 0, cost: { ...NO_COST, total: 0 } },
    stopReason: "error",
    errorMessage,
    timestamp: 0,
  };
}

export function chose(choice: string): ClassifierResult {
  return {
    api: "offline-classify",
    provider: "judge",
    model: "jev",
    answers: { route: { type: "choice", choice, probabilities: { [choice]: 1 }, confidence: 1 } },
    stopReason: "stop",
    timestamp: 0,
  };
}

export async function fixture(
  options: {
    readonly sessionId?: string;
    readonly smallContextWindow?: number;
    readonly thinkingLevelMap?: NonNullable<Model<Api>["thinkingLevelMap"]>;
    readonly smallThinkingLevelMap?: NonNullable<Model<Api>["thinkingLevelMap"]>;
  } = {},
) {
  const { thinkingLevelMap = {}, smallContextWindow = 200_000 } = options;
  const directory = mkdtempSync(join(tmpdir(), "pi-router-route-"));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const registry = new ModelRegistry(runtime);
  const classify = vi.fn<ProviderClassifier["classify"]>(async () => chose("large/one"));

  for (const [provider, contextWindow] of [
    ["small", smallContextWindow],
    ["large", 200_000],
  ] as const) {
    runtime.registerProvider(provider, {
      baseUrl: "scripted://offline",
      apiKey: "offline",
      api: "offline-api",
      streamSimple: (model, context) =>
        scriptedTurn(model, [], "done", Math.ceil(JSON.stringify(context.messages).length / 4)),
      models: [
        {
          id: "one",
          name: `${provider} one`,
          reasoning: true,
          thinkingLevelMap:
            provider === "small"
              ? (options.smallThinkingLevelMap ?? thinkingLevelMap)
              : thinkingLevelMap,
          input: ["text"],
          cost: NO_COST,
          contextWindow,
          maxTokens: 8192,
        },
      ],
    });
  }

  runtime.registerProvider("judge", {
    baseUrl: "scripted://offline",
    apiKey: "offline",
    classifiers: { "offline-classify": { classify } },
    models: [
      {
        type: "classifier",
        id: "jev",
        name: "Jev",
        api: "offline-classify",
        input: ["text"],
        cost: NO_COST,
        contextWindow: 200_000,
      },
    ],
  });

  const clock = { now: Date.parse("2026-01-01T00:00:00.000Z") };
  const path = join(directory, "pi-router.json");
  const store = openRouterStore({
    path,
    now: () => clock.now,
    catalog: () => catalogOf(registry),
  });
  const run = vi.fn<typeof runRule>(runRule);
  const recordUsage = vi.fn<RouterOptions["recordUsage"]>();
  const route = createRouter({ store, runRule: run, now: () => clock.now, recordUsage });
  const sessionId = options.sessionId ?? "session-1";
  const session: {
    tokens: number;
    reserve: number;
    messages: SessionMessages["messages"];
  } = { tokens: 0, reserve: 0, messages: [] };
  const onDecisionFallback = vi.fn<(problem: string) => void>();

  runtime.registerVirtualModel({
    provider: "router",
    id: "auto",
    name: "Auto",
    thinkingLevels: ["off", "low", "medium", "high"],
    route: async (request) =>
      route("auto", request, {
        modelRegistry: registry,
        sessionManager: {
          getSessionId: () => sessionId,
          buildSessionProjection: () => ({ messages: session.messages }),
        },
        getContextUsage: () => ({ tokens: session.tokens }),
        compactionReserve: () => session.reserve,
        onDecisionFallback,
      }),
  });

  async function save(model: object): Promise<void> {
    assert(Result.isSuccess(await store.upsertModel("auto", model)));
  }

  async function publish(source: string, fields: ReadonlyArray<object> = []): Promise<void> {
    assert(Result.isSuccess(await store.publishRule(draft(source, fields))));
  }

  async function ask(
    messages: ReadonlyArray<Message>,
    request: {
      readonly state?: unknown;
      readonly thinkingLevel?: ModelThinkingLevel;
      readonly signal?: AbortSignal;
      readonly reason?: ModelRouteReason;
    } = {},
  ) {
    const virtual = registry.find("router", "auto");
    assert(virtual !== undefined);
    const { model, thinkingLevel, state } = await runtime.resolveModel(virtual, messages, {
      reason: "user",
      thinkingLevel: "off",
      ...request,
    });

    return { model: `${model.provider}/${model.id}`, thinkingLevel, state };
  }

  async function removeProvider(provider: string): Promise<void> {
    runtime.unregisterProvider(provider);
    await vi.waitFor(() => {
      expect(registry.getAvailable().some((model) => model.provider === provider)).toBe(false);
    });
  }

  return {
    ask,
    classify,
    clock,
    directory,
    onDecisionFallback,
    path,
    publish,
    recordUsage,
    registry,
    removeProvider,
    run,
    runtime,
    save,
    session,
    store,
  };
}
