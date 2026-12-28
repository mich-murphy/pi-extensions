import type { Api, Model } from "@earendil-works/pi-ai";
import type { Candidate, VirtualModel } from "./contract.ts";

const VIRTUAL_MODEL_API = "pi-virtual";
const PROVIDER_BILLED_IN_CREDITS = "radius";

function candidateFor(model: Model<Api>): Candidate {
  return {
    id: `${encodeURIComponent(model.provider)}/${model.id}`,
    routeId: `${model.provider}/${model.id}`,
    providerId: model.provider,
    upstreamModel: model.id,
    billing: model.provider === PROVIDER_BILLED_IN_CREDITS ? "credits" : "byok",
    api: model.api,
    name: model.name,
    reasoning: model.reasoning,
    input: [...model.input],
    supportsImages: model.input.includes("image"),
    supportsReasoning: model.reasoning,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    cost: {
      input: model.cost.input,
      output: model.cost.output,
      cacheRead: model.cost.cacheRead,
      cacheWrite: model.cost.cacheWrite,
    },
  };
}

export function candidatesWithRoom(options: {
  readonly candidates: ReadonlyArray<Candidate>;
  readonly routeIds: ReadonlyArray<string>;
  readonly tokensNeeded: number;
}): ReadonlyArray<Candidate> {
  const { candidates, routeIds, tokensNeeded } = options;

  const roomy = candidates.filter(
    ({ contextWindow }) => contextWindow <= 0 || contextWindow >= tokensNeeded,
  );

  return roomy.some(({ routeId }) => routeIds.includes(routeId)) ? roomy : candidates;
}

function modelsNamedBy(virtualModel: VirtualModel): ReadonlyArray<string> {
  if (virtualModel.routing_rule_kind === "custom") {
    return [];
  }

  return virtualModel.routing_rule_id === "select_fixed_model"
    ? [virtualModel.routing_rule_config.modelId]
    : virtualModel.routing_rule_config.routes.map(({ modelId }) => modelId);
}

function largestWindow(candidates: ReadonlyArray<Candidate>): number {
  return Math.max(0, ...candidates.map(({ contextWindow }) => contextWindow));
}

export function contextWindowOf(
  virtualModel: VirtualModel,
  models: { readonly all: ReadonlyArray<Candidate>; readonly available: ReadonlyArray<Candidate> },
): number {
  const named = modelsNamedBy(virtualModel);

  return (
    largestWindow(models.all.filter(({ routeId }) => named.includes(routeId))) ||
    largestWindow(models.available) ||
    largestWindow(models.all)
  );
}

export function modelCandidates(available: ReadonlyArray<Model<Api>>): ReadonlyArray<Candidate> {
  const candidates = new Map<string, Candidate>();

  for (const model of available) {
    if (model.api !== VIRTUAL_MODEL_API) {
      const candidate = candidateFor(model);

      if (!candidates.has(candidate.id)) {
        candidates.set(candidate.id, candidate);
      }
    }
  }

  return [...candidates.values()];
}
