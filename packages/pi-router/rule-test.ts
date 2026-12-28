import { randomUUID } from "node:crypto";
import { Result, Schema } from "effect";
import { modelCandidates } from "./candidates.ts";
import { Classification, RuleSource } from "./contract.ts";
import type {
  Candidate,
  ConfigSchema,
  FieldProblem,
  RuleConfig,
  RuleInput,
  RunRule,
  VirtualModel,
} from "./contract.ts";
import { runCustomRule } from "./custom-rule.ts";
import type { CustomRuleOutcome } from "./custom-rule.ts";
import { buildRuleRequest } from "./request-input.ts";
import { catalogOf } from "./route.ts";
import type { RouterRegistry } from "./route.ts";
import { SampleRequest, sampleContext } from "./sample-request.ts";
import {
  checkConfigSchema,
  problemsIn,
  sourceHash,
  strict,
  withinConfigSchema,
} from "./settings.ts";
import type { RouterStore, StoreFailure } from "./store.ts";

const [Answered, Unanswered] = Classification.members;

const MockClassification = Schema.Union([
  Schema.Struct({ ...Answered.fields, model: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ ...Unanswered.fields, model: Schema.optionalKey(Schema.String) }),
]);

const testBase = {
  request: Schema.optionalKey(SampleRequest),
  profile: Schema.optionalKey(Schema.NonEmptyString),
  classification: Schema.optionalKey(MockClassification),
};

const Config = Schema.Record(Schema.String, Schema.Json);

const InlineTest = Schema.Struct({
  ...testBase,
  source: RuleSource,
  config_schema: Schema.Unknown,
  config: Config,
});

const PublishedTest = Schema.Struct({
  ...testBase,
  rule_id: Schema.NonEmptyString,
  config: Schema.optionalKey(Config),
});

type RuleTest = typeof InlineTest.Type | typeof PublishedTest.Type;

const decodeInline = Schema.decodeUnknownResult(InlineTest, strict);
const decodePublished = Schema.decodeUnknownResult(PublishedTest, strict);
const namesPublishedRule = Schema.is(Schema.Struct({ rule_id: Schema.Unknown }));

export type TestedRule = (
  | { readonly mode: "inline" }
  | { readonly mode: "active"; readonly ruleId: string; readonly version: number }
) & { readonly sourceSha256: string };

export type ShownInput = Omit<RuleInput, "profile"> & {
  readonly requestId: string;
  readonly policy: { readonly id: string; readonly version: number };
  readonly profile: {
    readonly id: string;
    readonly routing: { readonly ruleId: string; readonly config: RuleConfig };
    readonly rewriteRules: NonNullable<RuleInput["profile"]["contextRewritingComponents"]>;
  };
};

export type Diagnostics = CustomRuleOutcome["diagnostics"];

export type RuleTestResult =
  | {
      readonly ok: true;
      readonly sourceSha256: string;
      readonly rule: TestedRule;
      readonly decision: Pick<Candidate, "routeId" | "providerId" | "upstreamModel" | "billing"> & {
        readonly candidateId: string;
        readonly reason?: string;
      };
      readonly classification?: Classification;
      readonly input: ShownInput;
      readonly diagnostics: Diagnostics;
    }
  | {
      readonly ok: false;
      readonly phase: "resolve" | Extract<CustomRuleOutcome, { readonly ok: false }>["phase"];
      readonly message: string;
      readonly sourceSha256?: string;
      readonly details?: { readonly fields: ReadonlyArray<FieldProblem> };
      readonly input?: ShownInput;
      readonly diagnostics?: Diagnostics;
    };

export type RuleTestOptions = {
  readonly store: Pick<RouterStore, "listModels" | "readRule">;
  readonly registry: RouterRegistry;
  readonly runRule: RunRule;
  readonly signal?: AbortSignal | undefined;
};

type Resolved = {
  readonly source: string;
  readonly configSchema: ConfigSchema;
  readonly config: RuleConfig;
  readonly rule: TestedRule;
};

type Unresolved =
  | { readonly kind: "rejected"; readonly failure: StoreFailure }
  | { readonly kind: "unresolved"; readonly message: string };

function invalid(fields: ReadonlyArray<FieldProblem>): Result.Result<never, StoreFailure> {
  return Result.fail({ status: 400, error: "invalid_request", fields });
}

function unresolved(message: string): Result.Result<never, Unresolved> {
  return Result.fail({ kind: "unresolved", message });
}

function rejected(failure: StoreFailure): Result.Result<never, Unresolved> {
  return Result.fail({ kind: "rejected", failure });
}

function decodeTest(body: unknown): Result.Result<RuleTest, StoreFailure> {
  const decoded: Result.Result<
    RuleTest,
    Result.Result.Failure<ReturnType<typeof decodeInline>>
  > = namesPublishedRule(body) ? decodePublished(body) : decodeInline(body);

  return Result.isFailure(decoded)
    ? invalid(problemsIn(decoded.failure.issue, "body"))
    : Result.succeed(decoded.success);
}

function cannotResolve(message: string): Result.Result<RuleTestResult, StoreFailure> {
  return Result.succeed({ ok: false, phase: "resolve", message });
}

function resolveRule(
  test: RuleTest,
  store: RuleTestOptions["store"],
  profile: VirtualModel | undefined,
): Result.Result<Resolved, Unresolved> {
  if ("source" in test) {
    const schema = checkConfigSchema(test.config_schema);

    return Result.isFailure(schema)
      ? rejected({
          status: 400,
          error: "invalid_request",
          fields: withinConfigSchema(schema.failure),
        })
      : Result.succeed({
          source: test.source,
          configSchema: schema.success,
          config: test.config,
          rule: { mode: "inline", sourceSha256: sourceHash(test.source) },
        });
  }

  const usesRule =
    profile?.routing_rule_kind === "custom" && profile.routing_rule_id === test.rule_id;
  const config = test.config ?? (usesRule ? profile.routing_rule_config : undefined);

  if (config === undefined) {
    return profile === undefined
      ? rejected({
          status: 400,
          error: "invalid_request",
          fields: [{ field: "config", message: "Send config or profile." }],
        })
      : unresolved(`The virtual model ${profile.id} doesn't use the rule ${test.rule_id}.`);
  }

  const rule = store.readRule(test.rule_id);

  if (Result.isFailure(rule)) {
    return rule.failure.status === 404
      ? unresolved(`There is no active rule with the ID ${test.rule_id}.`)
      : rejected(rule.failure);
  }

  const { source, config_schema: configSchema, version, source_sha256 } = rule.success;

  return Result.succeed({
    source,
    configSchema,
    config,
    rule: { mode: "active", ruleId: test.rule_id, version, sourceSha256: source_sha256 },
  });
}

function shownInput(input: RuleInput, rule: TestedRule): ShownInput {
  const { id, routing, contextRewritingComponents } = input.profile;

  return {
    ...input,
    requestId: randomUUID(),
    policy: { id: routing.componentId, version: rule.mode === "active" ? rule.version : 0 },
    profile: {
      id,
      routing: { ruleId: routing.componentId, config: routing.config },
      rewriteRules: contextRewritingComponents ?? [],
    },
  };
}

function report(outcome: CustomRuleOutcome, input: RuleInput, rule: TestedRule): RuleTestResult {
  const { sourceSha256 } = rule;
  const shown = shownInput(input, rule);

  if (!outcome.ok) {
    const { phase, message, fields, diagnostics } = outcome;

    return {
      ok: false,
      phase,
      message,
      sourceSha256,
      input: shown,
      ...(fields === undefined ? null : { details: { fields } }),
      ...(diagnostics === undefined ? null : { diagnostics }),
    };
  }

  const { routeId, providerId, upstreamModel, billing } = outcome.candidate;

  return {
    ok: true,
    sourceSha256,
    rule,
    decision: { ...outcome.decision, routeId, providerId, upstreamModel, billing },
    ...(outcome.classification === undefined ? null : { classification: outcome.classification }),
    input: shown,
    diagnostics: outcome.diagnostics,
  };
}

function defaultCandidate(
  virtualModel: VirtualModel | undefined,
  candidates: ReadonlyArray<Candidate>,
): Candidate | undefined {
  if (
    virtualModel?.routing_rule_kind === "builtin" &&
    virtualModel.routing_rule_id === "select_fixed_model"
  ) {
    const { modelId } = virtualModel.routing_rule_config;

    return candidates.find(({ routeId }) => routeId === modelId) ?? candidates[0];
  }

  return candidates[0];
}

function sampleRuleRequest(
  model: string,
  { context, options }: SampleRequest = {},
): RuleInput["request"] {
  const {
    systemPrompt = "",
    tools = [],
    messages,
  } = sampleContext(context, "This is a sample message for testing a routing rule.");

  return buildRuleRequest({
    virtualModelId: model,
    messages: [
      { role: "system", content: systemPrompt, toolsAdded: [...tools], timestamp: 0 },
      ...messages,
    ],
    reasoningRequested: options?.reasoning !== undefined,
    ...(options?.maxTokens === undefined ? null : { maxOutputTokens: options.maxTokens }),
    hasSessionId: options?.sessionId !== undefined && options.sessionId !== "",
  });
}

function sampleInput(
  request: SampleRequest | undefined,
  { rule, config }: Resolved,
  {
    profile,
    virtualModels,
    registry,
  }: {
    readonly profile: VirtualModel | undefined;
    readonly virtualModels: ReadonlyArray<VirtualModel>;
    readonly registry: RouterRegistry;
  },
): Result.Result<RuleInput, string> {
  const candidates = modelCandidates(registry.getAvailable());
  const model = request?.model ?? profile?.id ?? candidates[0]?.routeId;
  const requested = virtualModels.find(({ id }) => id === model);
  const virtualModel = profile ?? requested;
  const fallback = defaultCandidate(virtualModel, candidates);

  if (model === undefined || fallback === undefined) {
    return Result.fail("No models are available.");
  }

  if (requested === undefined && !catalogOf(registry).languageModels.has(model)) {
    return Result.fail(`There is no model with the ID ${model}.`);
  }

  const rewriteRules = virtualModel?.rewrite_rules ?? [];
  return Result.succeed({
    version: 1,
    profile: {
      id: virtualModel?.id ?? model,
      ...(rewriteRules.length === 0 ? null : { contextRewritingComponents: rewriteRules }),
      routing: { componentId: rule.mode === "active" ? rule.ruleId : "inline", config },
    },
    request: sampleRuleRequest(model, request),
    candidates,
    defaultCandidateId: fallback.id,
  });
}

export async function testRule(
  body: unknown,
  { store, registry, runRule, signal }: RuleTestOptions,
): Promise<Result.Result<RuleTestResult, StoreFailure>> {
  const decoded = decodeTest(body);

  if (Result.isFailure(decoded)) {
    return Result.fail(decoded.failure);
  }

  const test = decoded.success;
  const saved = store.listModels();

  if (Result.isFailure(saved)) {
    return Result.fail(saved.failure);
  }

  const virtualModels = saved.success;
  const profile = virtualModels.find(({ id }) => id === test.profile);

  if (test.profile !== undefined && profile === undefined) {
    return cannotResolve(`There is no virtual model with the ID ${test.profile}.`);
  }

  const resolved = resolveRule(test, store, profile);

  if (Result.isFailure(resolved)) {
    return resolved.failure.kind === "rejected"
      ? Result.fail(resolved.failure.failure)
      : cannotResolve(resolved.failure.message);
  }

  const built = sampleInput(test.request, resolved.success, { profile, virtualModels, registry });

  if (Result.isFailure(built)) {
    return cannotResolve(built.failure);
  }

  const { source, configSchema, rule } = resolved.success;
  const input = built.success;

  const outcome = await runCustomRule({
    source,
    configSchema,
    input,
    runRule,
    signal,
    classify: async (request) => ({
      ...(test.classification ?? {
        ok: false,
        code: "dry_run_no_mock",
        message: "Tests don't call decision models. Send classification to simulate an answer.",
      }),
      model: test.classification?.model ?? request.model,
    }),
  });

  return Result.succeed(report(outcome, input, rule));
}
