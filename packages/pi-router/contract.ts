import type { CacheRetention, Message, Tool } from "@earendil-works/pi-ai";
import { Schema } from "effect";

export const PROVIDER = "router";
export const REWRITE_PROVIDER = "router-rewrite";
export const STAND_IN_MODEL = Symbol.for("pi-router.stand-in-model");
export const CONTENT_LIMIT = 64_000;
export const ANSWER_ROOM_TOKENS = 8192;
export const LARGEST_CONTEXT_WINDOW = 10_000_000;
export const CLASSIFY_LIMIT_BYTES = 64 * 1024;
const RULE_SOURCE_LIMIT_BYTES = 256 * 1024;
export const RULE_CPU_MS = 50;
export const RULE_WALL_MS = 1000;
export const DECISION_TIMEOUT_MS = 2000;
export const CHOICE_LIFETIME_MS = 60 * 60 * 1000;

const text = (max: number) => Schema.NonEmptyString.check(Schema.isMaxLength(max));

export const RuleId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u),
);

export const RuleSource = Schema.NonEmptyString.check(
  Schema.makeFilter(
    (source) =>
      Buffer.byteLength(source) <= RULE_SOURCE_LIMIT_BYTES ||
      `The source is larger than ${RULE_SOURCE_LIMIT_BYTES} bytes.`,
  ),
);

export const thinkingCaps = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

const fieldBase = {
  key: Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_]*$/u)),
  label: Schema.NonEmptyString,
  description: Schema.optionalKey(text(300)),
  placeholder: Schema.optionalKey(text(200)),
};

const scalarFields = [
  Schema.Struct({ ...fieldBase, kind: Schema.Literal("model") }),
  Schema.Struct({ ...fieldBase, kind: Schema.Literal("classifier") }),
  Schema.Struct({ ...fieldBase, kind: Schema.Literal("number") }),
  Schema.Struct({ ...fieldBase, kind: Schema.Literal("text") }),
  Schema.Struct({
    ...fieldBase,
    kind: Schema.Literal("select"),
    options: Schema.Array(
      Schema.Struct({ value: Schema.NonEmptyString, label: Schema.NonEmptyString }),
    ),
  }),
] as const;

const ScalarField = Schema.Union(scalarFields).annotate({
  expected: "an object whose kind is one of: model, classifier, number, text, select",
});

const ConfigField = Schema.Union([
  ...scalarFields,
  Schema.Struct({ ...fieldBase, kind: Schema.Literal("models") }),
  Schema.Struct({
    ...fieldBase,
    kind: Schema.Literal("list"),
    minItems: Schema.optionalKey(Schema.Int),
    maxItems: Schema.optionalKey(Schema.Int),
    fields: Schema.Array(ScalarField),
  }),
]).annotate({
  expected: "an object whose kind is one of: model, classifier, number, text, select, models, list",
});

export const ConfigSchema = Schema.Struct({
  version: Schema.Literal(1),
  fields: Schema.Array(ConfigField),
});

export type ConfigSchema = typeof ConfigSchema.Type;

const RuleConfig = Schema.Record(Schema.String, Schema.Json);

export type RuleConfig = typeof RuleConfig.Type;

const ruleSourceFields = {
  rule_id: RuleId,
  name: text(120),
  description: text(2000),
  source: RuleSource,
};

export const RuleDraft = Schema.Struct({
  ...ruleSourceFields,
  config_schema: ConfigSchema,
});

export type RuleDraft = typeof RuleDraft.Type;

export type RuleVersion = RuleDraft & {
  readonly id: string;
  readonly version: number;
  readonly source_sha256: string;
  readonly created_at: string;
  readonly active_at: string | null;
};

const RewriteRuleSelection = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("builtin"),
    rule_id: Schema.Literals(["compact_git_diff", "compact_git_status", "compact_grep"]),
  }),
  Schema.Struct({ kind: Schema.Literal("custom"), rule_id: RuleId }),
]);

export type RewriteRuleSelection = typeof RewriteRuleSelection.Type;

export const RewriteRuleSelections = Schema.Array(RewriteRuleSelection).check(
  Schema.isMaxLength(8),
  Schema.isUnique(),
);

export const RewriteRulePriority = Schema.Number.check(Schema.isInt32());

export const RewriteRuleDraft = Schema.Struct({
  ...ruleSourceFields,
  priority: Schema.optionalKey(RewriteRulePriority),
});

export const RewriteRuleVersion = Schema.Struct({
  ...ruleSourceFields,
  id: Schema.String,
  version: Schema.Int.check(Schema.isGreaterThan(0)),
  source_sha256: Schema.String,
  created_at: Schema.String,
  active_at: Schema.NullOr(Schema.String),
});

const virtualModelBase = {
  id: RuleId,
  enabled: Schema.Boolean,
  rewrite_rules: RewriteRuleSelections,
  max_thinking_level: Schema.NullOr(Schema.Literals(thinkingCaps)),
};

export const VirtualModel = Schema.Union([
  Schema.Struct({
    ...virtualModelBase,
    routing_rule_kind: Schema.Literal("builtin"),
    routing_rule_id: Schema.Literal("select_fixed_model"),
    routing_rule_config: Schema.Struct({ modelId: Schema.NonEmptyString }),
  }),
  Schema.Struct({
    ...virtualModelBase,
    routing_rule_kind: Schema.Literal("builtin"),
    routing_rule_id: Schema.Literal("classify_route"),
    routing_rule_config: Schema.Struct({
      classifierModel: Schema.NonEmptyString,
      routes: Schema.Array(
        Schema.Struct({ modelId: Schema.NonEmptyString, criteria: text(1000) }),
      ).check(Schema.isMinLength(2), Schema.isMaxLength(16)),
    }),
  }),
  Schema.Struct({
    ...virtualModelBase,
    routing_rule_kind: Schema.Literal("custom"),
    routing_rule_id: RuleId,
    routing_rule_config: RuleConfig,
  }),
]);

export type VirtualModel = typeof VirtualModel.Type;

export type FieldProblem = { readonly field: string; readonly message: string };

export type Candidate = {
  readonly id: string;
  readonly routeId: string;
  readonly providerId: string;
  readonly upstreamModel: string;
  readonly billing: "credits" | "byok";
  readonly api: string;
  readonly name: string;
  readonly reasoning: boolean;
  readonly input: ReadonlyArray<"text" | "image">;
  readonly supportsImages: boolean;
  readonly supportsReasoning: boolean;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly cost: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
  };
};

export type ContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly mimeType?: string; readonly omittedData: true }
  | { readonly type: "thinking"; readonly text: string; readonly redacted?: boolean }
  | { readonly type: "toolCall"; readonly name: string; readonly id?: string };

export type RuleMessage =
  | {
      readonly role: "user";
      readonly content: string | ReadonlyArray<ContentBlock>;
      readonly timestamp?: number;
    }
  | {
      readonly role: "assistant";
      readonly content: ReadonlyArray<ContentBlock>;
      readonly model?: string;
      readonly timestamp?: number;
    }
  | {
      readonly role: "toolResult";
      readonly content: ReadonlyArray<ContentBlock>;
      readonly toolCallId?: string;
      readonly toolName?: string;
      readonly isError?: boolean;
      readonly timestamp?: number;
    };

export type RuleRequest = {
  readonly model: string;
  readonly estimatedInputTokens: number;
  readonly messageCount: number;
  readonly hasImages: boolean;
  readonly hasTools: boolean;
  readonly toolNames: ReadonlyArray<string>;
  readonly reasoningRequested: boolean;
  readonly maxOutputTokens?: number;
  readonly hasSessionId: boolean;
  readonly lastUserText?: string;
  readonly context: {
    readonly systemPrompt?: string;
    readonly messages: ReadonlyArray<RuleMessage>;
    readonly tools?: ReadonlyArray<{ readonly name: string; readonly description?: string }>;
  };
};

export type RuleInput = {
  readonly version: 1;
  readonly profile: {
    readonly id: string;
    readonly routing: { readonly componentId: string; readonly config: RuleConfig };
    readonly contextRewritingComponents?: ReadonlyArray<RewriteRuleSelection>;
  };
  readonly request: RuleRequest;
  readonly candidates: ReadonlyArray<Candidate>;
  readonly defaultCandidateId: string;
};

export const Decision = Schema.Struct({
  candidateId: Schema.NonEmptyString,
  reason: Schema.optionalKey(Schema.String),
});

export type Decision = typeof Decision.Type;

const Question = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("choice"),
    instructions: Schema.String,
    criteria: Schema.Record(Schema.String, Schema.String).check(Schema.isMinProperties(2)),
  }),
  Schema.Struct({
    type: Schema.Literal("score"),
    instructions: Schema.String,
    criteria: Schema.mutable(Schema.Array(Schema.String)).check(Schema.isMinLength(2)),
  }),
  Schema.Struct({
    type: Schema.Literal("bool"),
    instructions: Schema.String,
    criteria: Schema.Struct({ true: Schema.String, false: Schema.String }),
  }),
]);

export const ClassifyRequest = Schema.Struct({
  classify: Schema.Struct({
    model: Schema.NonEmptyString,
    context: Schema.Struct({
      state: Schema.Record(Schema.String, Schema.Json),
      questions: Schema.Record(Schema.String, Question),
    }),
  }),
});

export type ClassifyRequest = typeof ClassifyRequest.Type;

const Answer = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("choice"),
    choice: Schema.String,
    probabilities: Schema.Record(Schema.String, Schema.Number),
    confidence: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("score"),
    score: Schema.Number,
    confidence: Schema.Number,
  }),
  Schema.Struct({ type: Schema.Literal("bool"), probability: Schema.Number }),
]);

export const Classification = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    model: Schema.String,
    answers: Schema.Record(Schema.String, Answer),
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    model: Schema.String,
    code: Schema.String,
    message: Schema.String,
  }),
]);

export type Classification = typeof Classification.Type;

export type RewriteInput = {
  readonly request: {
    readonly model: string;
    readonly context: {
      systemPrompt?: string;
      messages: Array<Exclude<Message, { readonly role: "system" }>>;
      readonly tools?: ReadonlyArray<Tool>;
    };
    readonly options: {
      readonly reasoning?: true | (typeof thinkingCaps)[number];
      readonly maxTokens?: number;
      readonly sessionId?: string;
      readonly cacheRetention?: CacheRetention;
    };
  };
  readonly profile?: {
    readonly id: string;
    readonly maxThinkingLevel: VirtualModel["max_thinking_level"];
    readonly contextRewritingComponents: ReadonlyArray<RewriteRuleSelection>;
  };
};

export type RuleCall =
  | { readonly method: "route"; readonly input: RuleInput }
  | {
      readonly method: "afterClassify";
      readonly input: RuleInput;
      readonly classification: Classification;
    }
  | { readonly method: "rewrite"; readonly input: RewriteInput };

export type RuleRun =
  | {
      readonly ok: true;
      readonly value: unknown;
      readonly loadMs: number;
      readonly runMs: number;
    }
  | {
      readonly ok: false;
      readonly phase: "setup" | "load" | "execute" | "aborted";
      readonly message: string;
    };

export type RunRule = (source: string, call: RuleCall, signal?: AbortSignal) => Promise<RuleRun>;
