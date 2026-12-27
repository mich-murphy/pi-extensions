import { readFileSync } from "node:fs";
import { Result, Schema } from "effect";
import type { SchemaIssue } from "effect";
import { modelCandidates } from "./candidates.ts";
import type { ConfigSchema, RuleVersion, RunRule, VirtualModel } from "./contract.ts";
import { catalogOf } from "./route.ts";
import type { RouterRegistry } from "./route.ts";
import { testRule } from "./rule-test.ts";
import type { RuleTestResult } from "./rule-test.ts";
import { fieldPath, isRecord, issuePaths } from "./settings.ts";
import { BUILTIN_SETTINGS } from "./store.ts";
import type { RouterStore, RuleVersionSummary, StoreFailure } from "./store.ts";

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

export type OperationValue =
  | { readonly ok: true }
  | { readonly rules: ReadonlyArray<RuleVersion | BuiltinRule> }
  | { readonly rule: RuleVersion }
  | { readonly versions: ReadonlyArray<RuleVersionSummary> }
  | { readonly version: RuleVersion }
  | { readonly profiles: ReadonlyArray<ListedModel> }
  | { readonly profile: VirtualModel }
  | RuleTestResult;

export type OperationOutcome = Result.Result<OperationValue, StoreFailure>;

export type OperationContext = {
  readonly store: RouterStore;
  readonly registry: RouterRegistry;
  readonly runRule: RunRule;
  readonly signal?: AbortSignal | undefined;
};

export type Operation = (params: unknown, context: OperationContext) => Promise<OperationOutcome>;

type Decode<Params> = (
  value: unknown,
) => Result.Result<Params, { readonly issue: SchemaIssue.Issue }>;

const strict = { onExcessProperty: "error", errors: "all" } as const;
const decodeNothing = Schema.decodeUnknownResult(Schema.Struct({}), strict);
const decodeRule = Schema.decodeUnknownResult(
  Schema.Struct({ ruleId: Schema.NonEmptyString }),
  strict,
);
const decodeVersion = Schema.decodeUnknownResult(
  Schema.Struct({ ruleId: Schema.NonEmptyString, version: Schema.Int }),
  strict,
);
const decodeModel = Schema.decodeUnknownResult(
  Schema.Struct({ name: Schema.NonEmptyString }),
  strict,
);
const decodeModelAndSettings = Schema.decodeUnknownResult(
  Schema.Struct({ name: Schema.NonEmptyString }),
);

function takes<Params>(
  decode: Decode<Params>,
  run: (
    params: Params,
    context: OperationContext,
    body: unknown,
  ) => OperationOutcome | Promise<OperationOutcome>,
): Operation {
  return async (body, context) => {
    const params = decode(body);

    return Result.isFailure(params)
      ? Result.fail({
          status: 400,
          error: "invalid_request",
          fields: issuePaths(params.failure.issue).map(({ path, message }) => ({
            field: fieldPath(path, "params"),
            message,
          })),
        })
      : run(params.success, context, body);
  };
}

const done = (): OperationValue => ({ ok: true });

function sourceOf(file: string): string {
  return readFileSync(new URL(file, import.meta.url), "utf8");
}

function builtinRules(): ReadonlyArray<BuiltinRule> {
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

function listModels({ store, registry }: OperationContext): OperationOutcome {
  const available = new Set(modelCandidates(registry.getAvailable()).map(({ routeId }) => routeId));
  const { languageModels, decisionModels } = catalogOf(registry);

  return Result.map(store.listModels(), (virtualModels) => ({
    profiles: [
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
    ],
  }));
}

export const operations = {
  "routingRules.list": takes(decodeNothing, (_params, { store }) =>
    Result.map(store.listRules(), (rules) => ({ rules })),
  ),
  "routingRules.read": takes(decodeRule, ({ ruleId }, { store }) =>
    Result.map(store.readRule(ruleId), (rule) => ({ rule })),
  ),
  "routingRules.versions.list": takes(decodeRule, ({ ruleId }, { store }) =>
    Result.map(store.listVersions(ruleId), (versions) => ({ versions })),
  ),
  "routingRules.versions.read": takes(decodeVersion, ({ ruleId, version }, { store }) =>
    Result.map(store.readVersion(ruleId, version), (found) => ({ version: found })),
  ),
  "routingRules.builtins.list": takes(decodeNothing, () =>
    Result.succeed({ rules: builtinRules() }),
  ),
  "routingRules.publish": async (body, { store }) =>
    Result.map(await store.publishRule(body), (rule) => ({ rule })),
  "routingRules.revoke": takes(decodeRule, async ({ ruleId }, { store }) =>
    Result.map(await store.revokeRule(ruleId), done),
  ),
  "routingRules.test": testRule,
  "models.list": takes(decodeNothing, (_params, context) => listModels(context)),
  "models.create": async (body, { store }) =>
    Result.map(await store.createModel(body), (profile) => ({ profile })),
  "models.upsert": takes(decodeModelAndSettings, async ({ name }, { store }, body) => {
    const { name: _name, ...settings } = isRecord(body) ? body : {};

    return Result.map(await store.upsertModel(name, settings), (profile) => ({ profile }));
  }),
  "models.delete": takes(decodeModel, async ({ name }, { store }) =>
    Result.map(await store.deleteModel(name), done),
  ),
} satisfies Record<string, Operation>;

export type OperationName = keyof typeof operations;
