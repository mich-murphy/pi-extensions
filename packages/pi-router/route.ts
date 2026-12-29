import { isDeepStrictEqual } from "node:util";
import type {
  Api,
  ClassifierApi,
  ClassifierModel,
  Message,
  Model,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ModelRegistry,
  ModelRoute,
  ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";
import { Result } from "effect";
import { candidatesWithRoom, modelCandidates } from "./candidates.ts";
import { ANSWER_ROOM_TOKENS, DECISION_TIMEOUT_MS, PROVIDER, REWRITE_PROVIDER } from "./contract.ts";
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
import { REWRITE_INPUT_FAILED, finalRewriteError, finalRoutingError } from "./failure.ts";
import type { RoutingProblem } from "./failure.ts";
import { buildRuleRequest, estimateInputTokens } from "./request-input.ts";
import { buildRewriteInput, rebuildMessages } from "./rewrite-input.ts";
import type { RewriteResult, SelectedRewriteRule } from "./rewrite.ts";
import { sourceHash } from "./settings.ts";
import type { Catalog } from "./settings.ts";
import { registerStandIn } from "./stand-in.ts";
import type { StandInRegistry, createStandIn } from "./stand-in.ts";
import { chooseStatic } from "./static.ts";
import type { RouterStore } from "./store.ts";
import { cappedThinkingLevel, thinkingLevelWithinCap } from "./thinking.ts";
import { reusableDecision, storeChoice, turnKey } from "./turn-cache.ts";
import { messagesNotFromUser } from "./user-messages.ts";
import type { SessionMessages } from "./user-messages.ts";

export type RouterRegistry = Pick<
  ModelRegistry,
  "getAll" | "getAvailable" | "getModelsOfType" | "getProviderAuthStatus" | "classify"
>;

export type RouteContext = {
  readonly modelRegistry: RouterRegistry &
    Pick<ModelRegistry, "hasConfiguredAuth" | "refresh" | "streamSimple"> &
    StandInRegistry;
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
  readonly standIn: ReturnType<typeof createStandIn>;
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
  readonly maxOutputTokens?: number | undefined;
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

function userGroups(messages: ReadonlyArray<Message>) {
  return Map.groupBy(
    messages.filter(({ role }) => role === "user"),
    ({ timestamp }) => timestamp,
  );
}

function matchGroup(group: ReadonlyArray<Message>, sources: ReadonlyArray<Message>) {
  const remaining = [...sources];
  const matches = new Map<Message, Message>();
  for (const message of group) {
    const index = remaining.findIndex((source) =>
      isDeepStrictEqual(message.content, source.content),
    );
    if (index !== -1) {
      const [source] = remaining.splice(index, 1);
      if (source !== undefined) {
        matches.set(message, source);
      }
    }
  }
  const unmatched = group.filter((message) => !matches.has(message));
  if (unmatched.length === remaining.length) {
    for (const [index, source] of remaining.entries()) {
      const message = unmatched[index];
      if (message !== undefined) {
        matches.set(message, source);
      }
    }
  }
  return matches;
}

function matchAttribution(
  messages: ReadonlyArray<Message>,
  original: ReadonlyArray<Message>,
  notFromUser: ReadonlySet<Message>,
): ReadonlySet<Message> {
  const before = userGroups(original);
  const fromContext = new Set<Message>();
  for (const [key, group] of userGroups(messages)) {
    const sources = before.get(key) ?? [];
    const matches = matchGroup(group, sources);
    const hadContext = sources.some((source) => notFromUser.has(source));
    for (const message of group) {
      const source = matches.get(message);
      if (source === undefined ? hadContext : notFromUser.has(source)) {
        fromContext.add(message);
      }
    }
  }
  return fromContext;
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

function smallestWindow(
  { routing_rule_kind, routing_rule_config: config }: VirtualModel,
  candidates: ReadonlyArray<Candidate>,
): number {
  if (routing_rule_kind === "custom") {
    return 0;
  }
  const ids = "routes" in config ? config.routes.map(({ modelId }) => modelId) : [config.modelId];
  let smallest = Infinity;
  for (const { routeId, contextWindow } of candidates) {
    if (ids.includes(routeId) && contextWindow > 0) {
      smallest = Math.min(smallest, contextWindow);
    }
  }
  return Number.isFinite(smallest) ? smallest : 0;
}

function physicalTarget(
  virtualModel: VirtualModel,
  requested: ModelRouteRequest["thinkingLevel"],
  candidates: ReadonlyArray<Candidate>,
  available: ReadonlyArray<Model<Api>>,
  decision: Decision,
  fail: (problem: Problem) => Error,
) {
  const target = candidates.find(({ id }) => id === decision.candidateId);
  const model = available.find(
    ({ provider, id }) => provider === target?.providerId && id === target.upstreamModel,
  );

  if (model === undefined) {
    throw fail({ summary: "The chosen model is no longer available." });
  }

  const cap = virtualModel.max_thinking_level;
  const thinkingLevel = thinkingLevelWithinCap(model, requested, cap);

  if (thinkingLevel === undefined) {
    throw fail({
      summary: "The chosen model has no thinking level within this virtual model's maximum.",
      detail: `${decision.candidateId} needs a level above ${cap}.`,
    });
  }

  return { model, thinkingLevel };
}

export function createRouter({ store, runRule, now, recordUsage, standIn }: RouterOptions) {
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
      ...(turn.maxOutputTokens === undefined ? null : { maxOutputTokens: turn.maxOutputTokens }),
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
            ...(virtualModel.rewrite_rules.length === 0
              ? null
              : { contextRewritingComponents: virtualModel.rewrite_rules }),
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

    function savedModel(): VirtualModel {
      const saved = store.listModels();

      if (Result.isFailure(saved)) {
        throw fail({
          summary: "The router settings can't be read.",
          ...("message" in saved.failure ? { detail: saved.failure.message } : null),
        });
      }

      const found = saved.success.find(({ id }) => id === virtualModelId);

      if (found?.enabled !== true) {
        throw fail({ summary: "This virtual model is disabled or deleted." });
      }

      return found;
    }

    request.signal?.throwIfAborted();
    const virtualModel = savedModel();
    const registry = ctx.modelRegistry;
    const rewriteInput = (
      profile: VirtualModel,
      messages: ReadonlyArray<Message>,
      options: SimpleStreamOptions,
      requested = request.thinkingLevel,
    ) => {
      try {
        return buildRewriteInput({
          model: profile.id,
          messages,
          reasoning: cappedThinkingLevel(requested, profile.max_thinking_level),
          options,
          profile,
        });
      } catch {
        throw finalRewriteError(`${PROVIDER}/${profile.id}`, {
          phase: "setup",
          message: REWRITE_INPUT_FAILED,
        });
      }
    };

    async function decide(
      profile: VirtualModel,
      sent: ModelRouteRequest,
      options: Pick<SimpleStreamOptions, "sessionId" | "maxTokens">,
      rewrite?: () => Promise<RewriteResult>,
    ) {
      const available = registry.getAvailable();
      const candidates = usableCandidates(profile, available, sent, ctx);
      const notFromUser = messagesNotFromUser(
        sent.messages,
        ctx.sessionManager.buildSessionProjection(),
        sent.reason,
      );
      const { sessionId = "", maxTokens: maxOutputTokens } = options;
      const turn = turnKey({ sessionId, virtualModelId, messages: sent.messages, notFromUser });
      const reused = reusableDecision({ state: sent.state, turn, candidates, now: now() });
      let choice: Choice;
      if (reused === undefined) {
        const revised = await rewrite?.();
        const messages = revised === undefined ? sent.messages : rebuildMessages(revised.context);
        choice = await choose({
          virtualModel: profile,
          candidates,
          request: { ...sent, messages },
          notFromUser:
            revised === undefined
              ? notFromUser
              : matchAttribution(messages, sent.messages, notFromUser),
          registry,
          sessionId,
          maxOutputTokens,
          onDecisionFallback: ctx.onDecisionFallback,
        });
      } else {
        choice = Result.succeed(reused);
      }
      sent.signal?.throwIfAborted();
      if (Result.isFailure(choice)) {
        throw fail(choice.failure);
      }
      const decision = choice.success;
      return {
        ...physicalTarget(profile, sent.thinkingLevel, candidates, available, decision, fail),
        state:
          reused === undefined && turn !== undefined
            ? storeChoice(turn, decision, now())
            : sent.state,
      };
    }

    const sessionId = ctx.sessionManager.getSessionId();
    if (virtualModel.rewrite_rules.length === 0) {
      return decide(virtualModel, request, { sessionId });
    }
    const conflict = () =>
      fail({
        summary: `Rewriting needs the provider ID "${REWRITE_PROVIDER}". Rename the provider or remove its models.json configuration.`,
      });
    const catalog = registerStandIn(registry);
    if (catalog === undefined) {
      throw conflict();
    }
    const common = { virtual: request.model, registry };
    const { create, offer } = catalog;

    async function offerToPi(model: Model<Api>): Promise<void> {
      const problem = await offer(model, registry, request.signal);
      if (problem === "conflict") {
        throw conflict();
      }
      if (problem === "unavailable") {
        throw fail({
          summary:
            "Pi is not ready to send rewritten requests. Try again after its models finish loading.",
        });
      }
    }

    if (request.reason === "direct") {
      const shape = {
        ...request.model,
        maxTokens: 0,
        contextWindow: smallestWindow(virtualModel, modelCandidates(registry.getAvailable())),
      };
      const model = create(shape, {
        ...common,
        repeatable: true,
        prepare: async (messages, options) => {
          const profile = savedModel();
          const thinking = options.reasoning ?? "off";
          const input = rewriteInput(profile, messages, options, thinking);
          const revised = await standIn.rewrite(input, standIn.resolve(input), options.signal);
          const { signal, maxTokens } = options;
          const { model: target, thinkingLevel } = await decide(
            profile,
            {
              model: request.model,
              reason: "direct",
              messages,
              thinkingLevel: thinking,
              ...(signal === undefined ? null : { signal }),
            },
            options,
            async () => revised,
          );
          const { reasoning: _reasoning, maxTokens: _maxTokens, ...rest } = options;
          return {
            target,
            revised,
            options: {
              ...rest,
              ...(thinkingLevel === "off" ? null : { reasoning: thinkingLevel }),
              ...(maxTokens === undefined
                ? null
                : {
                    maxTokens:
                      target.maxTokens > 0 ? Math.min(maxTokens, target.maxTokens) : maxTokens,
                  }),
            },
          };
        },
      });
      await offerToPi(model);
      return { model, thinkingLevel: request.thinkingLevel };
    }

    let preview:
      | { digest: string; rules: ReadonlyArray<SelectedRewriteRule>; revised: RewriteResult }
      | undefined;
    const readsConversation =
      virtualModel.routing_rule_kind === "custom" ||
      virtualModel.routing_rule_id !== "select_fixed_model";
    const { model: target, ...rest } = await decide(
      virtualModel,
      request,
      { sessionId },
      readsConversation
        ? async () => {
            const input = rewriteInput(virtualModel, request.messages, { sessionId });
            const digest = sourceHash(JSON.stringify(input));
            const rules = standIn.resolve(input);
            const revised = await standIn.rewrite(input, rules, request.signal);
            preview = { digest, rules, revised };
            return revised;
          }
        : undefined,
    );
    const model = create(target, {
      ...common,
      repeatable: false,
      signal: request.signal,
      prepare: async (messages, options) => {
        const input = rewriteInput(savedModel(), messages, options);
        const rules = standIn.resolve(input);
        const revised =
          preview !== undefined &&
          isDeepStrictEqual(preview.rules, rules) &&
          preview.digest === sourceHash(JSON.stringify(input))
            ? preview.revised
            : await standIn.rewrite(input, rules, options.signal);
        return { target, revised, options };
      },
    });
    await offerToPi(model);
    return { ...rest, model };
  };
}
