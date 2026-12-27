import type {
  ExtensionAPI,
  ExtensionContext,
  ToolNamespace,
} from "@earendil-works/pi-coding-agent";
import { Result } from "effect";
import { Type } from "typebox";
import type { TSchema } from "typebox";
import { thinkingCaps } from "./contract.ts";
import { operations } from "./operations.ts";
import type { OperationContext, OperationName } from "./operations.ts";

const NAMESPACE: ToolNamespace = {
  name: "router",
  description: "Manage virtual models and the routing rules that pick a model for each message.",
  instructions:
    "To add a custom rule: run routing_rules_test on a draft, publish it with routing_rules_publish, then select it with models_upsert. Model IDs are provider/model. A rule returns a candidate's id, not its routeId. Virtual models appear in /model as router/<id>.",
};

const READ_ONLY = { readOnlyHint: true, openWorldHint: false };
const CHANGES = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const DELETES = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

const nothing = Type.Object({});
const anyObject = (description: string) =>
  Type.Record(Type.String(), Type.Unknown(), { description });
const ruleId = Type.String({ description: "Custom rule ID" });

const configSchema = anyObject(
  "{ version: 1, fields: [{ key, label, kind, description?, placeholder? }] }. Kinds: model, models, classifier, number, text, select (with options: [{ value, label }]), list (with fields, minItems?, maxItems?). Use fields: [] for no settings.",
);

const source = Type.String({
  description:
    "JavaScript module: export default { route(input) { return { candidateId, reason? } } }. It may instead return { classify: { model, context: { state, questions } } } and define afterClassify(input, classification).",
});

const modelSettings = {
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

type OperationTool = {
  readonly operation: OperationName;
  readonly name: string;
  readonly description: string;
  readonly parameters: TSchema;
  readonly annotations: typeof READ_ONLY | typeof CHANGES | typeof DELETES;
};

const TOOLS: ReadonlyArray<OperationTool> = [
  {
    operation: "routingRules.list",
    name: "routing_rules_list",
    description: "List the active custom routing rules.",
    parameters: nothing,
    annotations: READ_ONLY,
  },
  {
    operation: "routingRules.read",
    name: "routing_rules_read",
    description: "Read a custom rule's active source and settings schema.",
    parameters: Type.Object({ ruleId }),
    annotations: READ_ONLY,
  },
  {
    operation: "routingRules.versions.list",
    name: "routing_rules_versions_list",
    description: "List a custom rule's versions, newest first, without their source.",
    parameters: Type.Object({ ruleId }),
    annotations: READ_ONLY,
  },
  {
    operation: "routingRules.versions.read",
    name: "routing_rules_versions_read",
    description: "Read one version of a custom rule, including its source.",
    parameters: Type.Object({ ruleId, version: Type.Integer() }),
    annotations: READ_ONLY,
  },
  {
    operation: "routingRules.builtins.list",
    name: "routing_rules_builtins_list",
    description: "List the built-in rules, Static and Decision, with their source and settings.",
    parameters: nothing,
    annotations: READ_ONLY,
  },
  {
    operation: "routingRules.test",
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
  },
  {
    operation: "routingRules.publish",
    name: "routing_rules_publish",
    description:
      "Publish a custom rule. The same rule_id creates a new version, which every virtual model using the rule switches to. The source isn't run, so test it first.",
    parameters: Type.Object({
      rule_id: ruleId,
      name: Type.String(),
      description: Type.String(),
      source,
      config_schema: configSchema,
    }),
    annotations: CHANGES,
  },
  {
    operation: "routingRules.revoke",
    name: "routing_rules_revoke",
    description: "Delete a custom rule that no enabled virtual model uses.",
    parameters: Type.Object({ ruleId }),
    annotations: DELETES,
  },
  {
    operation: "models.list",
    name: "models_list",
    description: "List virtual, language and decision models, and whether each is available now.",
    parameters: nothing,
    annotations: READ_ONLY,
  },
  {
    operation: "models.create",
    name: "models_create",
    description: "Create a virtual model. Fails if the ID is in use.",
    parameters: Type.Object({ id: Type.String(), ...modelSettings }),
    annotations: CHANGES,
  },
  {
    operation: "models.upsert",
    name: "models_upsert",
    description:
      "Create or replace the virtual model called name. Send a different id to rename it.",
    parameters: Type.Object({
      name: Type.String(),
      id: Type.Optional(Type.String()),
      ...modelSettings,
    }),
    annotations: CHANGES,
  },
  {
    operation: "models.delete",
    name: "models_delete",
    description: "Delete a virtual model.",
    parameters: Type.Object({ name: Type.String() }),
    annotations: DELETES,
  },
];

export type OperationHost = {
  readonly contextFor: (ctx: Pick<ExtensionContext, "modelRegistry">) => OperationContext;
  readonly modelsChanged: () => void;
};

export function registerTools(
  pi: Pick<ExtensionAPI, "registerTool">,
  { contextFor, modelsChanged }: OperationHost,
): void {
  for (const { operation, name, description, parameters, annotations } of TOOLS) {
    pi.registerTool({
      name: `${NAMESPACE.name}__${name}`,
      label: `Router: ${name.replaceAll("_", " ")}`,
      description,
      parameters,
      annotations,
      namespace: NAMESPACE,
      exposure: "deferred",
      execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
        const result = await operations[operation](params, { ...contextFor(ctx), signal });

        if (Result.isFailure(result)) {
          throw new Error(JSON.stringify(result.failure));
        }

        modelsChanged();

        return {
          content: [{ type: "text", text: JSON.stringify(result.success, null, 2) }],
          details: undefined,
        };
      },
    });
  }
}
