import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateHead,
} from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolNamespace,
} from "@earendil-works/pi-coding-agent";
import { Result, Schema } from "effect";
import { Type } from "typebox";
import type { Static, TSchema } from "typebox";
import { thinkingCaps } from "./contract.ts";
import {
  builtinRules,
  configuredModel,
  listModels,
  listRewriteRules,
  readRewriteRule,
} from "./operations.ts";
import type { OperationContext } from "./operations.ts";
import { testRewriteRule } from "./rewrite-test.ts";
import { testRule } from "./rule-test.ts";
import type { Outcome } from "./store.ts";

const NAMESPACE: ToolNamespace = {
  name: "router",
  description: "Manage virtual models, routing rules and conversation rewrite rules.",
  instructions:
    "To add a custom rule: run routing_rules_test on a draft, publish it with routing_rules_publish, then select it with models_upsert. Model IDs are provider/model. A rule returns a candidate's id, not its routeId. To add a rewrite rule, test it with rewrite_rules_test, publish it with rewrite_rules_publish, then select it with models_upsert. Virtual models appear in /model as router/<id>.",
};

const READ_ONLY = { readOnlyHint: true, openWorldHint: false };
const ADDS = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const REPLACES = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
const DELETES = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

const onlyDeclared = { additionalProperties: false };
const nothing = Type.Object({}, onlyDeclared);
const anyObject = (description: string) =>
  Type.Record(Type.String(), Type.Unknown(), { description });
const name = Type.String({ minLength: 1 });
const ruleId = Type.String({ description: "Custom rule ID", minLength: 1 });

const configSchema = anyObject(
  "{ version: 1, fields: [{ key, label, kind, description?, placeholder? }] }. Kinds: model, models, classifier, number, text, select (with options: [{ value, label }]), list (with fields, minItems?, maxItems?). Use fields: [] for no settings.",
);

const source = Type.String({
  description:
    "JavaScript module: export default { route(input) { return { candidateId, reason? } } }. It may instead return { classify: { model, context: { state, questions } } } and define afterClassify(input, classification).",
});

const rewriteKind = Type.Union([Type.Literal("builtin"), Type.Literal("custom")]);
const rewriteId = Type.String({ minLength: 1 });
const rewritePriority = Type.Integer({ minimum: -2_147_483_648, maximum: 2_147_483_647 });
const rewriteVersion = Type.Integer({ minimum: 1, maximum: 9_999_999_999 });
const rewriteSource = Type.String({
  minLength: 1,
  description:
    "JavaScript module: export default { rewrite(input) { return { messages, systemPrompt } } }.",
});

const modelSettings = {
  rewrite_rules: Type.Optional(
    Type.Array(Type.Object({ kind: rewriteKind, rule_id: rewriteId }, onlyDeclared), {
      maxItems: 8,
      uniqueItems: true,
      description:
        "Rules run in priority order. Omit to keep the current selection; [] turns rewriting off.",
    }),
  ),
  enabled: Type.Boolean(),
  max_thinking_level: Type.Optional(
    Type.Union([...thinkingCaps.map((level) => Type.Literal(level)), Type.Null()], {
      description: "Higher requests are lowered to this level. null means no limit.",
    }),
  ),
  routing_rule_kind: Type.Union([Type.Literal("builtin"), Type.Literal("custom")]),
  routing_rule_id: Type.String({
    description: "select_fixed_model (Static), classify_route (Decision) or a custom rule ID",
  }),
  routing_rule_config: anyObject(
    "Static: { modelId }. Decision: { classifierModel, routes: [{ modelId, criteria }] } with 2 to 16 routes; the first is the fallback. Custom: the rule's own settings.",
  ),
};

export type OperationHost = {
  readonly contextFor: (ctx: Pick<ExtensionContext, "modelRegistry">) => OperationContext;
  readonly modelsChanged: () => void;
};

type RegisterTool = (pi: Pick<ExtensionAPI, "registerTool">, host: OperationHost) => void;

const TRUNCATED = "\n[Output truncated. Call this tool through codemode for the full result.]";

const parseOutput = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

const done = () => ({ ok: true });

function operation<Parameters extends TSchema>(tool: {
  readonly name: string;
  readonly description: string;
  readonly parameters: Parameters;
  readonly annotations: typeof READ_ONLY | typeof ADDS | typeof REPLACES | typeof DELETES;
  readonly run: (
    params: Static<Parameters>,
    context: OperationContext,
  ) => Outcome<object> | Promise<Outcome<object>>;
}): RegisterTool {
  const { run, ...definition } = tool;

  return (pi, { contextFor, modelsChanged }) => {
    pi.registerTool({
      ...definition,
      description: `${definition.description} Direct output is limited to ${DEFAULT_MAX_BYTES / 1024} KiB and ${DEFAULT_MAX_LINES} lines; codemode returns the full data.`,
      outputSchema: Type.Record(Type.String(), Type.Unknown()),
      name: `${NAMESPACE.name}__${tool.name}`,
      label: `Router: ${tool.name.replaceAll("_", " ")}`,
      namespace: NAMESPACE,
      exposure: "deferred",
      execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
        const result = await run(params, { ...contextFor(ctx), signal });

        if (Result.isFailure(result)) {
          throw new Error(JSON.stringify(result.failure));
        }

        modelsChanged();

        const json = JSON.stringify(result.success, null, 2);
        const output = truncateHead(json, {
          maxBytes: DEFAULT_MAX_BYTES - Buffer.byteLength(TRUNCATED),
          maxLines: DEFAULT_MAX_LINES - 1,
        });
        return {
          content: [{ type: "text", text: output.content + (output.truncated ? TRUNCATED : "") }],
          structuredContent: parseOutput(json),
          details: undefined,
        };
      },
    });
  };
}

const TOOLS: ReadonlyArray<RegisterTool> = [
  operation({
    name: "routing_rules_list",
    description: "List the active custom routing rules.",
    parameters: nothing,
    annotations: READ_ONLY,
    run: (_params, { store }) => Result.map(store.listRules(), (rules) => ({ rules })),
  }),
  operation({
    name: "routing_rules_read",
    description: "Read a custom rule's active source and settings schema.",
    parameters: Type.Object({ ruleId }, onlyDeclared),
    annotations: READ_ONLY,
    run: (params, { store }) => Result.map(store.readRule(params.ruleId), (rule) => ({ rule })),
  }),
  operation({
    name: "routing_rules_versions_list",
    description: "List a custom rule's versions, newest first, without their source.",
    parameters: Type.Object({ ruleId }, onlyDeclared),
    annotations: READ_ONLY,
    run: (params, { store }) =>
      Result.map(store.listVersions(params.ruleId), (versions) => ({ versions })),
  }),
  operation({
    name: "routing_rules_versions_read",
    description: "Read one version of a custom rule, including its source.",
    parameters: Type.Object({ ruleId, version: Type.Integer() }, onlyDeclared),
    annotations: READ_ONLY,
    run: (params, { store }) =>
      Result.map(store.readVersion(params.ruleId, params.version), (version) => ({ version })),
  }),
  operation({
    name: "routing_rules_builtins_list",
    description: "List the built-in rules, Static and Decision, with their source and settings.",
    parameters: nothing,
    annotations: READ_ONLY,
    run: () => Result.succeed({ rules: builtinRules() }),
  }),
  operation({
    name: "routing_rules_test",
    description:
      "Run a rule on a sample request without publishing it or calling a model. Send source, config_schema and config for a draft, or rule_id with config or profile for a published rule.",
    parameters: Type.Object({
      source: Type.Optional(source),
      config_schema: Type.Optional(configSchema),
      rule_id: Type.Optional(ruleId),
      config: Type.Optional(anyObject("Settings the rule reads from input.profile.routing.config")),
      profile: Type.Optional(
        Type.String({ description: "Virtual model whose identity and saved settings to use" }),
      ),
      request: Type.Optional(
        anyObject(
          "{ model?, context?: { systemPrompt?, messages?, tools? }, options?: { reasoning?, maxTokens?, sessionId? } }",
        ),
      ),
      classification: Type.Optional(
        anyObject("Simulated answer: { ok: true, answers } or { ok: false, code, message }"),
      ),
    }),
    annotations: READ_ONLY,
    run: testRule,
  }),
  operation({
    name: "routing_rules_publish",
    description:
      "Publish a custom rule. Confirm the intended effect with the user first. The source isn't run, so test it before publishing. The same rule_id creates a new version, which every virtual model using the rule switches to, so read the active source before replacing it.",
    parameters: Type.Object({
      rule_id: ruleId,
      name: Type.String(),
      description: Type.String(),
      source,
      config_schema: configSchema,
    }),
    annotations: REPLACES,
    run: async (params, { store, signal }) =>
      Result.map(await store.publishRule(params, signal), (rule) => ({ rule })),
  }),
  operation({
    name: "routing_rules_revoke",
    description:
      "Delete a custom rule that no enabled virtual model uses. Confirm with the user unless they explicitly asked for its removal.",
    parameters: Type.Object({ ruleId }, onlyDeclared),
    annotations: DELETES,
    run: async (params, { store, signal }) =>
      Result.map(await store.revokeRule(params.ruleId, signal), done),
  }),
  operation({
    name: "rewrite_rules_list",
    description:
      "List the built-in and active custom rewrite rules, with source and priority, and the priority catalog including inactive rules.",
    parameters: nothing,
    annotations: READ_ONLY,
    run: (_params, { store }) =>
      Result.map(listRewriteRules(store), (catalog) => ({ ...done(), ...catalog })),
  }),
  operation({
    name: "rewrite_rules_read",
    description:
      "Read a built-in rewrite rule or an active custom rewrite rule, including its source.",
    parameters: Type.Object({ ruleId: rewriteId }, onlyDeclared),
    annotations: READ_ONLY,
    run: ({ ruleId: id }, { store }) =>
      Result.map(readRewriteRule(store, id), (rule) => ({ ...done(), rule })),
  }),
  operation({
    name: "rewrite_rules_publish",
    description:
      "Publish a custom rewrite rule version. Test the source before publishing; publishing doesn't run it. The same rule_id creates a new version for every virtual model already using the rule. Supply priority on the first publish; omit it later to keep the current priority.",
    parameters: Type.Object(
      {
        rule_id: ruleId,
        name: Type.String({ minLength: 1, maxLength: 120 }),
        description: Type.String({ minLength: 1, maxLength: 2000 }),
        source: rewriteSource,
        priority: Type.Optional(rewritePriority),
      },
      onlyDeclared,
    ),
    annotations: REPLACES,
    run: async (params, { store, signal }) =>
      Result.map(await store.publishRewrite(params, signal), (rule) => ({ ...done(), rule })),
  }),
  operation({
    name: "rewrite_rules_update_priority",
    description:
      "Change a rewrite rule's priority without publishing a new version. Lower priorities run first; rule IDs break ties. This changes the order for every virtual model using the rule.",
    parameters: Type.Object(
      { kind: rewriteKind, ruleId: rewriteId, priority: rewritePriority },
      onlyDeclared,
    ),
    annotations: REPLACES,
    run: async ({ kind, ruleId: id, priority }, { store, signal }) =>
      Result.map(await store.updateRewritePriority(kind, id, priority, signal), done),
  }),
  operation({
    name: "rewrite_rules_revoke",
    description:
      "Delete an active custom rewrite rule that no enabled virtual model uses. Confirm with the user unless they explicitly requested removal.",
    parameters: Type.Object({ ruleId }, onlyDeclared),
    annotations: DELETES,
    run: async ({ ruleId: id }, { store, signal }) =>
      Result.map(await store.revokeRewrite(id, signal), done),
  }),
  operation({
    name: "rewrite_rules_versions_list",
    description:
      "List non-revoked versions of an active custom rewrite rule, newest first and without their source. Built-in rules have no revisions.",
    parameters: Type.Object({ ruleId }, onlyDeclared),
    annotations: READ_ONLY,
    run: ({ ruleId: id }, { store }) =>
      Result.map(store.listRewriteVersions(id), (versions) => ({ ...done(), versions })),
  }),
  operation({
    name: "rewrite_rules_versions_read",
    description:
      "Read a non-revoked version of an active custom rewrite rule, including its source. Reading does not activate it.",
    parameters: Type.Object({ ruleId, version: rewriteVersion }, onlyDeclared),
    annotations: READ_ONLY,
    run: ({ ruleId: id, version }, { store }) =>
      Result.map(store.readRewriteVersion(id, version), (rule) => ({ ...done(), rule })),
  }),
  operation({
    name: "rewrite_rules_test",
    description:
      "Test one rewrite rule without publishing or calling a model. Send either inline source or rule_id for a built-in or active custom rule. No profile is supplied and no other rules are applied.",
    parameters: Type.Object(
      {
        source: Type.Optional(rewriteSource),
        kind: Type.Optional(rewriteKind),
        rule_id: Type.Optional(rewriteId),
        request: Type.Optional(
          anyObject(
            "{ model?, context?: { systemPrompt?, messages?, tools? }, options?: { reasoning?, maxTokens?, sessionId?, cacheRetention?: 'none' | 'short' | 'long' } }",
          ),
        ),
      },
      onlyDeclared,
    ),
    annotations: READ_ONLY,
    run: testRewriteRule,
  }),
  operation({
    name: "models_list",
    description: "List virtual, language and decision models, and whether each is available now.",
    parameters: nothing,
    annotations: READ_ONLY,
    run: (_params, context) => Result.map(listModels(context), (profiles) => ({ profiles })),
  }),
  operation({
    name: "models_create",
    description: "Create a virtual model. Fails if the ID is in use.",
    parameters: Type.Object({ id: Type.String(), ...modelSettings }),
    annotations: ADDS,
    run: async (params, { store, signal }) =>
      Result.map(await store.createModel(params, signal), (profile) => ({
        profile: configuredModel(profile),
      })),
  }),
  operation({
    name: "models_upsert",
    description:
      "Create or replace the virtual model called name. Send a different id to rename it. Read the current models with models_list before changing one.",
    parameters: Type.Object({
      name,
      id: Type.Optional(Type.String()),
      ...modelSettings,
    }),
    annotations: REPLACES,
    run: async ({ name: id, ...settings }, { store, signal }) =>
      Result.map(await store.upsertModel(id, settings, undefined, signal), (profile) => ({
        profile: configuredModel(profile),
      })),
  }),
  operation({
    name: "models_delete",
    description:
      "Delete a virtual model. Confirm with the user unless they explicitly asked for its deletion.",
    parameters: Type.Object({ name }, onlyDeclared),
    annotations: DELETES,
    run: async (params, { store, signal }) =>
      Result.map(await store.deleteModel(params.name, signal), done),
  }),
];

export function registerTools(pi: Pick<ExtensionAPI, "registerTool">, host: OperationHost): void {
  for (const register of TOOLS) {
    register(pi, host);
  }
}
