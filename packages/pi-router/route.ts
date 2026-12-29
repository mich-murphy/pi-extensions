import type { Api, ClassifierApi, ClassifierModel, Message, Model } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ModelRegistry,
  ModelRoute,
  ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";
import { Result } from "effect";
import { candidatesWithRoom, modelCandidates } from "./candidates.ts";
import { ANSWER_ROOM_TOKENS, DECISION_TIMEOUT_MS } from "./contract.ts";
import type {
  Candidate,
  Classification,
  ClassifyRequest,
  Decision,
  RunRule,
  VirtualModel,
} from "./contract.ts";
import { runCustomRule } from "./custom-rule.ts";
import type { CustomRuleOutcome } from "./custom-rule.ts";
import { classifyInTime, decideRoute } from "./decision.ts";
import { finalRoutingError } from "./failure.ts";
import type { RoutingProblem } from "./failure.ts";
import { buildRuleRequest, estimateInputTokens } from "./request-input.ts";
import type { Catalog } from "./settings.ts";
import { chooseStatic } from "./static.ts";
import type { RouterStore } from "./store.ts";
import { thinkingLevelWithinCap } from "./thinking.ts";
import { reusableDecision, storeChoice, turnKey } from "./turn-cache.ts";
import { messagesNotFromUser } from "./user-messages.ts";
import type { SessionMessages } from "./user-messages.ts";

export type RouterRegistry = Pick<
  ModelRegistry,
  "getAll" | "getAvailable" | "getModelsOfType" | "getProviderAuthStatus" | "classify"
>;

export type RouteContext = {
  readonly modelRegistry: RouterRegistry;
  readonly sessionManager: {
    readonly getSessionId: () => string;
    readonly buildSessionProjection: () => SessionMessages;
  };
  readonly getContextUsage: () => { readonly tokens: number | null } | undefined;
  readonly compactionReserve: (virtualModelId: string) => number;
  readonly onDecisionFallback: (problem: string) => void;
};

export type RouterOptions = {
  readonly store: Pick<RouterStore, "listModels" | "readRule">;
  readonly runRule: RunRule;
  readonly now: () => number;
  readonly recordUsage: ExtensionAPI["appendUsage"];
};

type Problem = Omit<RoutingProblem, "virtualModel">;

type Choice = Result.Result<Decision, Problem>;

type RuleTurn = {
  readonly virtualModel: VirtualModel;
  readonly candidates: ReadonlyArray<Candidate>;
  readonly request: ModelRouteRequest;
  readonly notFromUser: ReadonlySet<Message>;
  readonly registry: RouterRegistry;
  readonly sessionId: string;
  readonly onDecisionFallback: RouteContext["onDecisionFallback"];
};

function decisionModels(registry: RouterRegistry): ReadonlyArray<ClassifierModel<ClassifierApi>> {
  return registry
    .getModelsOfType("classifier")
    .filter(({ provider }) => registry.getProviderAuthStatus(provider).configured);
}

function findDecisionModel(
  registry: RouterRegistry,
  modelId: string,
): ClassifierModel<ClassifierApi> | undefined {
  return decisionModels(registry).find(({ provider, id }) => `${provider}/${id}` === modelId);
}

export function catalogOf(registry: RouterRegistry): Catalog {
  return {
    languageModels: new Set(modelCandidates(registry.getAll()).map(({ routeId }) => routeId)),
    decisionModels: new Set(
      decisionModels(registry).map(({ provider, id }) => `${provider}/${id}`),
    ),
  };
}

async function classifyForRule(
  registry: RouterRegistry,
  classify: ModelRegistry["classify"],
  { model, context }: ClassifyRequest["classify"],
  signal: AbortSignal | undefined,
): Promise<Classification> {
  const classifier = findDecisionModel(registry, model);

  if (classifier === undefined) {
    return {
      ok: false,
      model,
      code: "model_unavailable",
      message: "The decision model is unavailable.",
    };
  }

  const result = await classifyInTime({
    classifier,
    classify,
    context,
    signal,
  });

  if (result === "timeout") {
    const message = `The decision model took longer than ${DECISION_TIMEOUT_MS} ms.`;

    return { ok: false, model, code: "timeout", message };
  }

  return result.stopReason === "stop"
    ? { ok: true, model, answers: result.answers }
    : {
        ok: false,
        model,
        code: "classification_failed",
        message: result.errorMessage ?? "The decision model gave no details.",
      };
}

function customChoice(outcome: CustomRuleOutcome): Choice {
  if (outcome.ok) {
    return Result.succeed(outcome.decision);
  }

  if (outcome.phase === "configuration") {
    const fields = outcome.fields ?? [];

    return Result.fail({
      summary: outcome.message,
      detail: fields.map(({ field, message }) => `${field}: ${message}`).join(" "),
    });
  }

  return Result.fail({
    summary: `The routing rule failed (${outcome.phase}).`,
    detail: outcome.message,
  });
}

function conversationIndexes(
  messages: ReadonlyArray<Message>,
  wanted: ReadonlySet<Message>,
): ReadonlySet<number> {
  return new Set(
    messages
      .filter(({ role }) => role !== "system")
      .flatMap((message, index) => (wanted.has(message) ? [index] : [])),
  );
}

function usableCandidates(
  virtualModel: VirtualModel,
  available: ReadonlyArray<Model<Api>>,
  request: ModelRouteRequest,
  ctx: RouteContext,
): ReadonlyArray<Candidate> {
  if (
    virtualModel.routing_rule_kind !== "builtin" ||
    virtualModel.routing_rule_id !== "classify_route"
  ) {
    return modelCandidates(available);
  }

  const measured = request.reason === "direct" ? undefined : ctx.getContextUsage()?.tokens;

  return candidatesWithRoom({
    candidates: modelCandidates(
      available.filter(
        (model) =>
          thinkingLevelWithinCap(model, request.thinkingLevel, virtualModel.max_thinking_level) !==
          undefined,
      ),
    ),
    routeIds: virtualModel.routing_rule_config.routes.map(({ modelId }) => modelId),
    tokensNeeded:
      (measured ?? estimateInputTokens(request.messages)) +
      ANSWER_ROOM_TOKENS +
      ctx.compactionReserve(virtualModel.id),
  });
}

export function createRouter({ store, runRule, now, recordUsage }: RouterOptions) {
  function recordingClassify(registry: RouterRegistry): ModelRegistry["classify"] {
    return async (...call) => {
      const result = await registry.classify(...call);
      const { provider, model, usage } = result;

      if (usage !== undefined) {
        recordUsage({ kind: "router", provider, model, usage });
      }

      return result;
    };
  }

  async function chooseByRule(turn: RuleTurn): Promise<Choice> {
    const { virtualModel, candidates, request, notFromUser, registry, sessionId } = turn;

    if (
      virtualModel.routing_rule_kind === "builtin" &&
      virtualModel.routing_rule_id === "select_fixed_model"
    ) {
      const { modelId } = virtualModel.routing_rule_config;
      const decision = chooseStatic(modelId, candidates);

      return decision === undefined
        ? Result.fail({ summary: "The selected model is unavailable.", detail: modelId })
        : Result.succeed(decision);
    }

    const ruleRequest = buildRuleRequest({
      virtualModelId: virtualModel.id,
      messages: request.messages,
      notFromUser,
      reasoningRequested: request.thinkingLevel !== "off",
      hasSessionId: sessionId !== "",
    });

    if (virtualModel.routing_rule_kind === "builtin") {
      const { routes, classifierModel } = virtualModel.routing_rule_config;

      return Result.succeed(
        await decideRoute({
          routes,
          request: ruleRequest,
          notFromUser: conversationIndexes(request.messages, notFromUser),
          onFallback: turn.onDecisionFallback,
          candidates,
          classifier: findDecisionModel(registry, classifierModel),
          classify: recordingClassify(registry),
          signal: request.signal,
        }),
      );
    }

    const rule = store.readRule(virtualModel.routing_rule_id);
    const [first] = candidates;

    if (Result.isFailure(rule)) {
      return Result.fail({
        summary: "The routing rule can't be read.",
        detail: "message" in rule.failure ? rule.failure.message : virtualModel.routing_rule_id,
      });
    }

    if (first === undefined) {
      return Result.fail({ summary: "No models are available." });
    }

    return customChoice(
      await runCustomRule({
        source: rule.success.source,
        configSchema: rule.success.config_schema,
        input: {
          version: 1,
          profile: {
            id: virtualModel.id,
            routing: {
              componentId: virtualModel.routing_rule_id,
              config: virtualModel.routing_rule_config,
            },
          },
          request: ruleRequest,
          candidates,
          defaultCandidateId: first.id,
        },
        runRule,
        classify: async (call) =>
          classifyForRule(registry, recordingClassify(registry), call, request.signal),
        signal: request.signal,
      }),
    );
  }

  async function choose(turn: RuleTurn): Promise<Choice> {
    try {
      return await chooseByRule(turn);
    } catch (error) {
      return Result.fail({
        summary: "The routing rule failed.",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return async function route(
    virtualModelId: string,
    request: ModelRouteRequest,
    ctx: RouteContext,
  ): Promise<ModelRoute> {
    const fail = (problem: Problem) =>
      finalRoutingError({ virtualModel: `router/${virtualModelId}`, ...problem });

    request.signal?.throwIfAborted();
    const saved = store.listModels();

    if (Result.isFailure(saved)) {
      throw fail({
        summary: "The router settings can't be read.",
        ...("message" in saved.failure ? { detail: saved.failure.message } : null),
      });
    }

    const virtualModel = saved.success.find(({ id }) => id === virtualModelId);

    if (virtualModel?.enabled !== true) {
      throw fail({ summary: "This virtual model is disabled or deleted." });
    }

    const registry = ctx.modelRegistry;
    const sessionId = ctx.sessionManager.getSessionId();
    const available = registry.getAvailable();
    const candidates = usableCandidates(virtualModel, available, request, ctx);
    const notFromUser = messagesNotFromUser(
      request.messages,
      ctx.sessionManager.buildSessionProjection(),
      request.reason,
    );
    const turn = turnKey({
      sessionId,
      virtualModelId,
      messages: request.messages,
      notFromUser,
    });
    const reused = reusableDecision({ state: request.state, turn, candidates, now: now() });
    const choice =
      reused === undefined
        ? await choose({
            virtualModel,
            candidates,
            request,
            notFromUser,
            registry,
            sessionId,
            onDecisionFallback: ctx.onDecisionFallback,
          })
        : Result.succeed(reused);

    request.signal?.throwIfAborted();

    if (Result.isFailure(choice)) {
      throw fail(choice.failure);
    }

    const decision = choice.success;
    const target = candidates.find(({ id }) => id === decision.candidateId);
    const model = available.find(
      ({ provider, id }) => provider === target?.providerId && id === target.upstreamModel,
    );

    if (model === undefined) {
      throw fail({ summary: "The chosen model is no longer available." });
    }

    const cap = virtualModel.max_thinking_level;
    const thinkingLevel = thinkingLevelWithinCap(model, request.thinkingLevel, cap);

    if (thinkingLevel === undefined) {
      throw fail({
        summary: "The chosen model has no thinking level within this virtual model's maximum.",
        detail: `${decision.candidateId} needs a level above ${cap}.`,
      });
    }

    return {
      model,
      thinkingLevel,
      state:
        reused === undefined && turn !== undefined
          ? storeChoice(turn, decision, now())
          : request.state,
    };
  };
}
