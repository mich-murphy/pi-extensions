import { readFileSync } from "node:fs";
import { Result } from "effect";
import { modelCandidates } from "./candidates.ts";
import type { ConfigSchema, RunRule, VirtualModel } from "./contract.ts";
import { catalogOf } from "./route.ts";
import type { RouterRegistry } from "./route.ts";
import { BUILTIN_SETTINGS } from "./store.ts";
import type { Outcome, RouterStore } from "./store.ts";

export type BuiltinRule = {
  readonly rule_id: string;
  readonly name: string;
  readonly description: string;
  readonly source: string;
  readonly config_schema: ConfigSchema | undefined;
};

export type ListedModel =
  | (VirtualModel & {
      readonly name: string;
      readonly type: "chat";
      readonly built_in: false;
      readonly available: boolean;
    })
  | {
      readonly id: string;
      readonly name: string;
      readonly type: "chat" | "classifier";
      readonly built_in: true;
      readonly enabled: true;
      readonly available: boolean;
    };

export type OperationContext = {
  readonly store: RouterStore;
  readonly registry: RouterRegistry;
  readonly runRule: RunRule;
  readonly signal?: AbortSignal | undefined;
};

function sourceOf(file: string): string {
  return readFileSync(new URL(file, import.meta.url), "utf8");
}

export function builtinRules(): ReadonlyArray<BuiltinRule> {
  return [
    {
      rule_id: "select_fixed_model",
      name: "Static",
      description: "Sends every request to one model.",
      source: sourceOf("static.ts"),
      config_schema: BUILTIN_SETTINGS.get("select_fixed_model"),
    },
    {
      rule_id: "classify_route",
      name: "Decision",
      description: "Asks a decision model which route fits each new user message.",
      source: sourceOf("decision.ts"),
      config_schema: BUILTIN_SETTINGS.get("classify_route"),
    },
  ];
}

function canServe(
  model: VirtualModel,
  available: ReadonlySet<string>,
  store: RouterStore,
): boolean {
  if (model.routing_rule_kind === "custom") {
    return available.size > 0 && Result.isSuccess(store.readRule(model.routing_rule_id));
  }

  return model.routing_rule_id === "select_fixed_model"
    ? available.has(model.routing_rule_config.modelId)
    : model.routing_rule_config.routes.some(({ modelId }) => available.has(modelId));
}

export function listModels({
  store,
  registry,
}: OperationContext): Outcome<ReadonlyArray<ListedModel>> {
  const available = new Set(modelCandidates(registry.getAvailable()).map(({ routeId }) => routeId));
  const { languageModels, decisionModels } = catalogOf(registry);

  return Result.map(store.listModels(), (virtualModels) => [
    ...virtualModels.map((model) => ({
      ...model,
      name: model.id,
      type: "chat" as const,
      built_in: false as const,
      available: canServe(model, available, store),
    })),
    ...registry.getAll().flatMap(({ provider, id: modelId, name }) => {
      const id = `${provider}/${modelId}`;

      return languageModels.has(id)
        ? [
            {
              id,
              name,
              type: "chat" as const,
              built_in: true as const,
              enabled: true as const,
              available: available.has(id),
            },
          ]
        : [];
    }),
    ...registry.getModelsOfType("classifier").map(({ provider, id: modelId, name }) => {
      const id = `${provider}/${modelId}`;

      return {
        id,
        name,
        type: "classifier" as const,
        built_in: true as const,
        enabled: true as const,
        available: decisionModels.has(id),
      };
    }),
  ]);
}
