import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { Result, Schema } from "effect";
import { lock } from "proper-lockfile";
import { errnoCode } from "../shared/errno.ts";
import {
  RewriteRuleDraft,
  RewriteRulePriority,
  RewriteRuleSelections,
  RewriteRuleVersion,
  RuleDraft,
  RuleId,
  VirtualModel,
  thinkingCaps,
} from "./contract.ts";
import type { ConfigSchema, RewriteRuleSelection, RuleVersion } from "./contract.ts";
import type { SelectedRewriteRule } from "./rewrite.ts";
import {
  checkConfig,
  checkConfigSchema,
  isRecord,
  problemsIn,
  sourceHash,
  strict,
  withinConfigSchema,
} from "./settings.ts";
import type { Catalog, Problems } from "./settings.ts";

const FORMAT_VERSION = 2;

const LOCK_OPTIONS = {
  realpath: false,
  onCompromised: ignoreSystemError,
  retries: { retries: 40, factor: 1.3, minTimeout: 5, maxTimeout: 100, randomize: true },
};

export type StoreFailure =
  | { readonly status: 400; readonly error: "priority_required" }
  | { readonly status: 400; readonly error: "invalid_request"; readonly fields: Problems }
  | {
      readonly status: 400;
      readonly error: "invalid_routing_rule_config";
      readonly fields: Problems;
    }
  | {
      readonly status: 404;
      readonly error: "not_found";
      readonly resource: "rule" | "version" | "model";
      readonly id: string;
    }
  | { readonly status: 409; readonly error: "model_exists"; readonly id: string }
  | { readonly status: 409; readonly error: "model_changed"; readonly id: string }
  | {
      readonly status: 409;
      readonly error: "routing_rule_config_incompatible";
      readonly referencing_profiles: ReadonlyArray<{
        readonly profileId: string;
        readonly fields: Problems;
      }>;
    }
  | {
      readonly status: 409;
      readonly error: "routing_rule_in_use" | "rewrite_rule_in_use";
      readonly referencing_profiles: ReadonlyArray<string>;
    }
  | {
      readonly status: 503;
      readonly error: "store_unavailable";
      readonly reason: "corrupt" | "newer_format" | "locked" | "io";
      readonly message: string;
    };

export type Outcome<A> = Result.Result<A, StoreFailure>;

export type RuleVersionSummary = Omit<RuleVersion, "source" | "active_at"> & {
  readonly active: boolean;
};

type RewriteVersion = typeof RewriteRuleVersion.Type;
type RewriteSummary = Omit<RewriteVersion, "source" | "active_at"> & { readonly active: boolean };
type Priority = RewriteRuleSelection & { readonly priority: number };
type CustomRewrite = RewriteVersion & Extract<Priority, { kind: "custom" }>;
const BUILTIN_PRIORITIES = { compact_git_diff: 1, compact_git_status: 2, compact_grep: 3 } as const;
type BuiltinId = keyof typeof BUILTIN_PRIORITIES;
export type RouterStore = {
  readonly listRewrites: () => Outcome<ReturnType<typeof rewriteCatalog>>;
  readonly readRewrite: (id: string) => Outcome<NonNullable<ReturnType<typeof customRewrite>>>;
  readonly listRewriteVersions: (
    id: string,
  ) => Outcome<ReadonlyArray<ReturnType<typeof rewriteSummary>>>;
  readonly readRewriteVersion: (
    id: string,
    version: number,
  ) => Outcome<typeof RewriteRuleVersion.Type>;
  readonly publishRewrite: (
    draft: unknown,
    signal?: AbortSignal,
  ) => Promise<Outcome<NonNullable<ReturnType<typeof customRewrite>>>>;
  readonly updateRewritePriority: (
    kind: RewriteRuleSelection["kind"],
    id: string,
    priority: unknown,
    signal?: AbortSignal,
  ) => Promise<Outcome<void>>;
  readonly revokeRewrite: (id: string, signal?: AbortSignal) => Promise<Outcome<void>>;
  readonly resolveRewriteRules: (
    selections: ReadonlyArray<RewriteRuleSelection>,
  ) => Outcome<ReadonlyArray<SelectedRewriteRule>>;
  readonly listRules: () => Outcome<ReadonlyArray<RuleVersion>>;
  readonly readRule: (ruleId: string) => Outcome<RuleVersion>;
  readonly listVersions: (ruleId: string) => Outcome<ReadonlyArray<RuleVersionSummary>>;
  readonly readVersion: (ruleId: string, version: number) => Outcome<RuleVersion>;
  readonly publishRule: (draft: unknown, signal?: AbortSignal) => Promise<Outcome<RuleVersion>>;
  readonly revokeRule: (ruleId: string, signal?: AbortSignal) => Promise<Outcome<void>>;
  readonly listModels: () => Outcome<ReadonlyArray<VirtualModel>>;
  readonly createModel: (settings: unknown, signal?: AbortSignal) => Promise<Outcome<VirtualModel>>;
  readonly upsertModel: (
    id: string,
    settings: unknown,
    expected?: VirtualModel,
    signal?: AbortSignal,
  ) => Promise<Outcome<VirtualModel>>;
  readonly deleteModel: (id: string, signal?: AbortSignal) => Promise<Outcome<void>>;
};
const { rule_id: _ruleId, ...draftFields } = RuleDraft.fields;
const StoredVersion = Schema.Struct({ ...draftFields, created_at: Schema.NonEmptyString });
type StoredVersion = typeof StoredVersion.Type;
const ERASED = null;
const StoredRule = Schema.Struct({
  rule_id: RuleId,
  versions: Schema.Array(Schema.NullOr(StoredVersion)),
});
type StoredRule = typeof StoredRule.Type;
function modelWithoutRewrites<Model extends { readonly rewrite_rules: unknown }>({
  rewrite_rules: _rewrites,
  ...model
}: Model): Omit<Model, "rewrite_rules"> {
  return model;
}
const StoredModel = VirtualModel.mapMembers(([fixed, decision, custom]) => [
  fixed.mapFields(modelWithoutRewrites),
  decision.mapFields(modelWithoutRewrites),
  custom.mapFields(modelWithoutRewrites),
]);
const LegacyState = Schema.Struct({
  version: Schema.Literal(1),
  rules: Schema.Array(StoredRule),
  virtual_models: Schema.Array(StoredModel),
});
const StoredRewrite = Schema.Struct({
  rule_id: RuleId,
  priority: RewriteRulePriority,
  versions: Schema.Array(
    Schema.NullOr(
      Schema.Struct({
        name: RewriteRuleVersion.fields.name,
        description: RewriteRuleVersion.fields.description,
        source: RewriteRuleVersion.fields.source,
        created_at: StoredVersion.fields.created_at,
      }),
    ),
  ),
});
type StoredRewrite = typeof StoredRewrite.Type;
const BuiltinPriorities = Schema.Struct({
  compact_git_diff: RewriteRulePriority,
  compact_git_status: RewriteRulePriority,
  compact_grep: RewriteRulePriority,
});
const StoredState = Schema.Struct({
  version: Schema.Literal(FORMAT_VERSION),
  rules: LegacyState.fields.rules,
  virtual_models: Schema.Array(VirtualModel),
  rewrite_rules: Schema.Array(StoredRewrite),
  builtin_priorities: BuiltinPriorities,
});
type State = typeof StoredState.Type;
type Change<A> = { readonly state: State; readonly value: A };
const EMPTY: State = {
  version: FORMAT_VERSION,
  rules: [],
  virtual_models: [],
  rewrite_rules: [],
  builtin_priorities: BUILTIN_PRIORITIES,
};
const decodeState = Schema.decodeUnknownResult(StoredState, strict);
const decodeLegacy = Schema.decodeUnknownResult(LegacyState, strict);
const decodeRewrite = Schema.decodeUnknownResult(RewriteRuleDraft, strict);
const decodePriority = Schema.decodeUnknownResult(RewriteRulePriority);
const decodeModel = Schema.decodeUnknownResult(VirtualModel, strict);
const isVersioned = Schema.is(Schema.Struct({ version: Schema.Number }));
const decodeDraft = Schema.decodeUnknownResult(
  Schema.Struct({ ...RuleDraft.fields, config_schema: Schema.Unknown }),
  { errors: "all" },
);
const decodeModelRequest = Schema.decodeUnknownResult(
  Schema.Struct({
    id: RuleId,
    enabled: Schema.Boolean,
    rewrite_rules: RewriteRuleSelections,
    max_thinking_level: Schema.NullOr(Schema.Literals(thinkingCaps)),
    routing_rule_kind: Schema.Literals(["builtin", "custom"]),
    routing_rule_id: Schema.NonEmptyString,
    routing_rule_config: Schema.Unknown,
  }),
  { errors: "all" },
);
type ModelRequest = Result.Result.Success<ReturnType<typeof decodeModelRequest>>;
export const BUILTIN_SETTINGS = new Map<string, ConfigSchema>([
  [
    "select_fixed_model",
    { version: 1, fields: [{ key: "modelId", label: "Model", kind: "model" }] },
  ],
  [
    "classify_route",
    {
      version: 1,
      fields: [
        { key: "classifierModel", label: "Decision model", kind: "classifier" },
        {
          key: "routes",
          label: "Routes",
          kind: "list",
          minItems: 2,
          maxItems: 16,
          fields: [
            { key: "modelId", label: "Model", kind: "model" },
            { key: "criteria", label: "When to use", kind: "text" },
          ],
        },
      ],
    },
  ],
]);

export function openRouterStore(options: {
  readonly path: string;
  readonly now: () => number;
  readonly catalog: () => Catalog;
}): RouterStore {
  const { path } = options;
  const timestamp = (): string => new Date(options.now()).toISOString();

  const query = <A>(select: (state: State) => Outcome<A>): Outcome<A> => {
    const state = load(path);

    return Result.isFailure(state) ? Result.fail(state.failure) : select(state.success);
  };

  const inRule = <T, A>(
    id: string,
    findRule: (state: State, id: string) => T | undefined,
    select: (rule: T) => Outcome<A>,
  ): Outcome<A> =>
    query((state) => {
      const rule = findRule(state, id);

      return rule === undefined ? notFound("rule", id) : select(rule);
    });

  return {
    listRewrites: () => query((state) => Result.succeed(rewriteCatalog(state))),
    readRewrite: (id) =>
      inRule(id, activeRewrite, (rule) => found(customRewrite(rule), "rule", id)),
    listRewriteVersions: (id) =>
      inRule(id, activeRewrite, (rule) =>
        Result.succeed(
          rule.versions
            .flatMap((entry, index) =>
              entry === null ? [] : [rewriteSummary(rewriteView(rule, entry, index + 1))],
            )
            .toReversed(),
        ),
      ),
    readRewriteVersion: (id, version) =>
      inRule(id, activeRewrite, (rule) => {
        const entry = rule.versions[version - 1];

        const view = entry ? rewriteView(rule, entry, version) : undefined;
        return found(view, "version", `${id}@${version}`);
      }),
    publishRewrite: async (draft, signal) => {
      const checked = decodeRewrite(draft);

      return Result.isFailure(checked)
        ? invalidRequest(problemsIn(checked.failure.issue, "body"))
        : update(path, signal, (state) => publishRewrite(state, checked.success, timestamp()));
    },
    updateRewritePriority: async (kind, id, priority, signal) => {
      const checked = decodePriority(priority);

      return Result.isFailure(checked)
        ? invalidRequest(problemsIn(checked.failure.issue, "priority"))
        : update(path, signal, (state) => changePriority(state, kind, id, checked.success));
    },
    revokeRewrite: async (id, signal) => update(path, signal, (state) => revokeRewrite(state, id)),
    resolveRewriteRules: (selections) => query((state) => resolveRewrites(state, selections)),
    listRules: () =>
      query((state) => Result.succeed(state.rules.flatMap((rule) => activeVersion(rule) ?? []))),
    readRule: (ruleId) =>
      inRule(ruleId, activeRule, (rule) => found(activeVersion(rule), "rule", ruleId)),
    listVersions: (ruleId) =>
      inRule(ruleId, activeRule, (rule) =>
        Result.succeed(
          keptVersions(rule)
            .map((version) => summary(version))
            .toReversed(),
        ),
      ),
    readVersion: (ruleId, version) =>
      inRule(ruleId, activeRule, (rule) =>
        found(
          keptVersions(rule).find((entry) => entry.version === version),
          "version",
          `${ruleId}@${version}`,
        ),
      ),
    publishRule: async (draft, signal) => {
      const checked = checkDraft(draft);

      return Result.isFailure(checked)
        ? Result.fail(checked.failure)
        : update(path, signal, (state) =>
            publish(state, checked.success, timestamp(), options.catalog()),
          );
    },
    revokeRule: async (ruleId, signal) => update(path, signal, (state) => revoke(state, ruleId)),
    listModels: () => query((state) => Result.succeed(state.virtual_models)),
    createModel: async (settings, signal) =>
      update(path, signal, (state) => create(state, settings, options.catalog())),
    upsertModel: async (id, settings, expected, signal) =>
      update(path, signal, (state) =>
        expected === undefined ||
        isDeepStrictEqual(
          state.virtual_models.find((model) => model.id === id),
          expected,
        )
          ? upsert(state, id, settings, options.catalog())
          : Result.fail({ status: 409, error: "model_changed", id }),
      ),
    deleteModel: async (id, signal) =>
      update(path, signal, (state) =>
        state.virtual_models.some((model) => model.id === id)
          ? changed(
              { ...state, virtual_models: state.virtual_models.filter((model) => model.id !== id) },
              undefined,
            )
          : notFound("model", id),
      ),
  };
}

function isBuiltin(id: string): id is BuiltinId {
  return Object.hasOwn(BUILTIN_PRIORITIES, id);
}

function activeRewrite(state: State, id: string): StoredRewrite | undefined {
  return state.rewrite_rules.find((rule) => rule.rule_id === id && Boolean(rule.versions.at(-1)));
}

function rewriteView(
  rule: StoredRewrite,
  entry: NonNullable<StoredRewrite["versions"][number]>,
  version: number,
): RewriteVersion {
  return {
    ...entry,
    id: `${rule.rule_id}@${version}`,
    rule_id: rule.rule_id,
    version,
    source_sha256: sourceHash(entry.source),
    active_at: version === rule.versions.length ? entry.created_at : null,
  };
}

function rewriteSummary({
  source: _source,
  active_at,
  ...version
}: RewriteVersion): RewriteSummary {
  return { ...version, active: active_at !== null };
}

function customRewrite(rule: StoredRewrite): CustomRewrite | undefined {
  const active = rule.versions.at(-1);
  return active
    ? {
        ...rewriteView(rule, active, rule.versions.length),
        kind: "custom",
        priority: rule.priority,
      }
    : undefined;
}

function rewriteCatalog(state: State) {
  const priorities: Array<Priority> = Object.keys(BUILTIN_PRIORITIES)
    .filter((id) => isBuiltin(id))
    .map((rule_id) => ({ kind: "builtin", rule_id, priority: state.builtin_priorities[rule_id] }));
  priorities.push(
    ...state.rewrite_rules.map(({ rule_id, priority }) => ({
      kind: "custom" as const,
      rule_id,
      priority,
    })),
  );
  return { rules: state.rewrite_rules.flatMap((rule) => customRewrite(rule) ?? []), priorities };
}

function resolveRewrites(
  state: State,
  selections: ReadonlyArray<RewriteRuleSelection>,
): Outcome<ReadonlyArray<SelectedRewriteRule>> {
  return Result.all(
    selections.map((selection): Outcome<SelectedRewriteRule> => {
      if (selection.kind === "builtin") {
        return Result.succeed({
          ...selection,
          version: 1,
          priority: state.builtin_priorities[selection.rule_id],
        });
      }
      const rule = activeRewrite(state, selection.rule_id);
      const active = rule?.versions.at(-1);
      return rule && active
        ? Result.succeed({
            ...selection,
            version: rule.versions.length,
            priority: rule.priority,
            source: active.source,
          })
        : notFound("rule", selection.rule_id);
    }),
  );
}

function changePriority(
  state: State,
  kind: Priority["kind"],
  id: string,
  priority: number,
): Outcome<Change<void>> {
  if (kind === "builtin") {
    return isBuiltin(id)
      ? changed(
          { ...state, builtin_priorities: { ...state.builtin_priorities, [id]: priority } },
          undefined,
        )
      : notFound("rule", id);
  }
  const rule = state.rewrite_rules.find(({ rule_id }) => rule_id === id);
  return rule === undefined
    ? notFound("rule", id)
    : changed(replaceRewrite(state, { ...rule, priority }), undefined);
}

function replaceRewrite(state: State, rule: StoredRewrite): State {
  const index = state.rewrite_rules.findIndex(({ rule_id }) => rule_id === rule.rule_id);
  const rewrite_rules =
    index === -1 ? [...state.rewrite_rules, rule] : state.rewrite_rules.with(index, rule);
  return { ...state, rewrite_rules };
}

function publishRewrite(
  state: State,
  draft: typeof RewriteRuleDraft.Type,
  created_at: string,
): Outcome<Change<CustomRewrite>> {
  const { rule_id, priority: requested, ...body } = draft;
  const previous = state.rewrite_rules.find((rule) => rule.rule_id === rule_id);
  const priority = requested ?? previous?.priority;
  if (priority === undefined) {
    return Result.fail({ status: 400, error: "priority_required" });
  }
  const entry = { ...body, created_at };
  const rule = { rule_id, priority, versions: [...(previous?.versions ?? []), entry] };
  return changed(replaceRewrite(state, rule), {
    ...rewriteView(rule, entry, rule.versions.length),
    kind: "custom",
    priority,
  });
}

function revokeRewrite(state: State, id: string): Outcome<Change<void>> {
  const rule = activeRewrite(state, id);
  if (rule === undefined) {
    return notFound("rule", id);
  }
  const users = state.virtual_models.filter(
    (model) =>
      model.enabled &&
      model.rewrite_rules.some(({ kind, rule_id }) => kind === "custom" && rule_id === id),
  );
  if (users.length > 0) {
    return Result.fail({
      status: 409,
      error: "rewrite_rule_in_use",
      referencing_profiles: users.map(({ id: profileId }) => profileId),
    });
  }
  return changed(
    replaceRewrite(state, { ...rule, versions: [...rule.versions.slice(0, -1), ERASED] }),
    undefined,
  );
}

function checkDraft(draft: unknown): Outcome<RuleDraft> {
  const decoded = decodeDraft(draft);

  if (Result.isFailure(decoded)) {
    return invalidRequest(problemsIn(decoded.failure.issue, "body"));
  }

  const schema = checkConfigSchema(decoded.success.config_schema);

  return Result.isFailure(schema)
    ? invalidRequest(withinConfigSchema(schema.failure))
    : Result.succeed({ ...decoded.success, config_schema: schema.success });
}

function publish(
  state: State,
  draft: RuleDraft,
  now: string,
  catalog: Catalog,
): Outcome<Change<RuleVersion>> {
  const incompatible = customModels(state, draft.rule_id).flatMap((model) => {
    const fields = checkConfig(draft.config_schema, model.routing_rule_config, catalog);

    return fields.length === 0 ? [] : [{ profileId: model.id, fields }];
  });

  if (incompatible.length > 0) {
    return Result.fail({
      status: 409,
      error: "routing_rule_config_incompatible",
      referencing_profiles: incompatible,
    });
  }

  const previous = state.rules.find((rule) => rule.rule_id === draft.rule_id);
  const { rule_id, ...content } = draft;
  const version: StoredVersion = { ...content, created_at: now };
  const rule: StoredRule = { rule_id, versions: [...(previous?.versions ?? []), version] };

  const rules =
    previous === undefined
      ? [...state.rules, rule]
      : state.rules.map((entry) => (entry === previous ? rule : entry));

  return changed({ ...state, rules }, versionView(rule, version, rule.versions.length));
}

function revoke(state: State, ruleId: string): Outcome<Change<void>> {
  const rule = activeRule(state, ruleId);

  if (rule === undefined) {
    return notFound("rule", ruleId);
  }

  const users = customModels(state, ruleId).filter((model) => model.enabled);

  if (users.length > 0) {
    return Result.fail({
      status: 409,
      error: "routing_rule_in_use",
      referencing_profiles: users.map((model) => model.id),
    });
  }

  const versions = [...rule.versions.slice(0, -1), ERASED];

  return changed(
    {
      ...state,
      rules: state.rules.map((entry) => (entry === rule ? { ...rule, versions } : entry)),
    },
    undefined,
  );
}

function create(state: State, settings: unknown, catalog: Catalog): Outcome<Change<VirtualModel>> {
  const request = modelRequest(settings, {});

  if (Result.isFailure(request)) {
    return Result.fail(request.failure);
  }

  return idInUse(state, request.success.id, catalog)
    ? modelExists(request.success.id)
    : saveModel(state, undefined, request.success, catalog);
}

function upsert(
  state: State,
  id: string,
  settings: unknown,
  catalog: Catalog,
): Outcome<Change<VirtualModel>> {
  const existing = state.virtual_models.find((model) => model.id === id);
  const request = modelRequest(settings, { ...existing, id });

  if (Result.isFailure(request)) {
    return Result.fail(request.failure);
  }

  const renamed = request.success.id !== id;

  if (renamed && existing === undefined) {
    return notFound("model", id);
  }

  return (renamed || existing === undefined) && idInUse(state, request.success.id, catalog)
    ? modelExists(request.success.id)
    : saveModel(state, existing, request.success, catalog);
}

function modelRequest(
  settings: unknown,
  saved: Partial<Pick<VirtualModel, "id" | "max_thinking_level" | "rewrite_rules">>,
): Outcome<ModelRequest> {
  const { id, max_thinking_level = null, rewrite_rules = [] } = saved;

  const decoded = decodeModelRequest(
    isRecord(settings)
      ? {
          ...settings,
          ...(settings.rewrite_rules === undefined ? { rewrite_rules } : null),
          ...(settings.id === undefined && id !== undefined ? { id } : null),
          ...(settings.max_thinking_level === undefined ? { max_thinking_level } : null),
        }
      : settings,
  );

  return Result.isFailure(decoded)
    ? invalidRequest(problemsIn(decoded.failure.issue, "body"))
    : Result.succeed(decoded.success);
}

function saveModel(
  state: State,
  existing: VirtualModel | undefined,
  request: ModelRequest,
  catalog: Catalog,
): Outcome<Change<VirtualModel>> {
  const missing = request.rewrite_rules.filter(
    ({ kind, rule_id }) => kind === "custom" && activeRewrite(state, rule_id) === undefined,
  );

  if (
    missing.length > 0 &&
    (request.enabled || !isDeepStrictEqual(existing?.rewrite_rules, request.rewrite_rules))
  ) {
    return invalidRequest(
      missing.map(({ rule_id }) => ({
        field: "rewrite_rules",
        message: `There is no active rewrite rule with the ID ${rule_id}.`,
      })),
    );
  }

  const checked = checkModel(
    state,
    request,
    existing !== undefined && (!request.enabled || existing.enabled) && keepsRule(existing, request)
      ? undefined
      : catalog,
  );

  if (Result.isFailure(checked)) {
    return Result.fail(checked.failure);
  }

  const model = checked.success;

  const virtual_models =
    existing === undefined
      ? [...state.virtual_models, model]
      : state.virtual_models.map((entry) => (entry === existing ? model : entry));

  return changed({ ...state, virtual_models }, model);
}

function keepsRule(existing: VirtualModel, request: ModelRequest): boolean {
  return (
    existing.routing_rule_kind === request.routing_rule_kind &&
    existing.routing_rule_id === request.routing_rule_id &&
    isDeepStrictEqual(existing.routing_rule_config, request.routing_rule_config)
  );
}

function checkModel(
  state: State,
  request: ModelRequest,
  catalog: Catalog | undefined,
): Outcome<VirtualModel> {
  const schema = settingsSchema(state, request);

  if (Result.isFailure(schema)) {
    return Result.fail(schema.failure);
  }

  const problems = checkConfig(schema.success, request.routing_rule_config, catalog);

  if (problems.length > 0) {
    return invalidConfig(problems);
  }

  const model = decodeModel(request);

  return Result.isFailure(model)
    ? invalidConfig(problemsIn(model.failure.issue, "config", 1))
    : Result.succeed(model.success);
}

function settingsSchema(state: State, request: ModelRequest): Outcome<ConfigSchema> {
  const ruleId = request.routing_rule_id;

  if (request.routing_rule_kind === "custom") {
    const rule = activeRule(state, ruleId);

    return found(
      rule === undefined ? undefined : activeVersion(rule)?.config_schema,
      "rule",
      ruleId,
    );
  }

  const builtin = BUILTIN_SETTINGS.get(ruleId);

  return builtin === undefined
    ? invalidRequest([
        {
          field: "routing_rule_id",
          message: `Expected one of: ${[...BUILTIN_SETTINGS.keys()].join(", ")}.`,
        },
      ])
    : Result.succeed(builtin);
}

function idInUse(state: State, id: string, catalog: Catalog): boolean {
  return (
    state.virtual_models.some((model) => model.id === id) ||
    [...catalog.languageModels, ...catalog.decisionModels].some(
      (model) => model === id || model.startsWith(`${id}/`),
    )
  );
}

function customModels(state: State, ruleId: string): ReadonlyArray<VirtualModel> {
  return state.virtual_models.filter(
    (model) => model.routing_rule_kind === "custom" && model.routing_rule_id === ruleId,
  );
}

function activeRule(state: State, ruleId: string): StoredRule | undefined {
  return state.rules.find((rule) => rule.rule_id === ruleId && Boolean(rule.versions.at(-1)));
}

function activeVersion(rule: StoredRule): RuleVersion | undefined {
  const version = rule.versions.at(-1);

  return version ? versionView(rule, version, rule.versions.length) : undefined;
}

function keptVersions(rule: StoredRule): ReadonlyArray<RuleVersion> {
  return rule.versions.flatMap((version, index) =>
    version === ERASED ? [] : [versionView(rule, version, index + 1)],
  );
}

function versionView(rule: StoredRule, stored: StoredVersion, version: number): RuleVersion {
  const { created_at, ...content } = stored;

  return {
    rule_id: rule.rule_id,
    ...content,
    id: `${rule.rule_id}@${version}`,
    version,
    source_sha256: sourceHash(content.source),
    created_at,
    active_at: version === rule.versions.length ? created_at : null,
  };
}

function summary({ source: _source, active_at, ...rest }: RuleVersion): RuleVersionSummary {
  return { ...rest, active: active_at !== null };
}

function found<A>(
  value: A | undefined,
  resource: "rule" | "version" | "model",
  id: string,
): Outcome<A> {
  return value === undefined ? notFound(resource, id) : Result.succeed(value);
}

function notFound(resource: "rule" | "version" | "model", id: string): Outcome<never> {
  return Result.fail({ status: 404, error: "not_found", resource, id });
}

function invalidRequest(fields: Problems): Outcome<never> {
  return Result.fail({ status: 400, error: "invalid_request", fields });
}

function invalidConfig(fields: Problems): Outcome<never> {
  return Result.fail({ status: 400, error: "invalid_routing_rule_config", fields });
}

function modelExists(id: string): Outcome<never> {
  return Result.fail({ status: 409, error: "model_exists", id });
}

function changed<A>(state: State, value: A): Outcome<Change<A>> {
  return Result.succeed({ state, value });
}

async function update<A>(
  path: string,
  signal: AbortSignal | undefined,
  change: (state: State) => Outcome<Change<A>>,
): Promise<Outcome<A>> {
  signal?.throwIfAborted();
  try {
    mkdirSync(dirname(path), { recursive: true });
    const target = followLinks(path);
    return await withFileMutationQueue(target, async () => {
      const release = await lock(target, LOCK_OPTIONS);
      try {
        signal?.throwIfAborted();
        return changeLocked(target, change);
      } finally {
        await release().catch(ignoreSystemError);
      }
    });
  } catch (error) {
    signal?.throwIfAborted();
    return ioFailure("save", path, error);
  }
}

function changeLocked<A>(target: string, change: (state: State) => Outcome<Change<A>>): Outcome<A> {
  const state = load(target);

  if (Result.isFailure(state)) {
    return Result.fail(state.failure);
  }

  const result = change(state.success);

  if (Result.isFailure(result)) {
    return Result.fail(result.failure);
  }

  try {
    replaceFile(target, `${JSON.stringify(result.success.state, null, 2)}\n`);
  } catch (error) {
    return ioFailure("save", target, error);
  }

  return Result.succeed(result.success.value);
}

function followLinks(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") {
      throw error;
    }
  }

  const isDanglingLink = lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;

  return isDanglingLink
    ? followLinks(resolve(realpathSync(dirname(path)), readlinkSync(path)))
    : path;
}

function replaceFile(path: string, content: string): void {
  const temporaryPath = `${path}.${randomUUID()}.tmp`;

  try {
    writeFileSync(temporaryPath, content, { mode: 0o600 });
    renameSync(temporaryPath, path);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}

function load(path: string): Outcome<State> {
  let content: string;

  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    return errnoCode(error) === "ENOENT" ? Result.succeed(EMPTY) : ioFailure("read", path, error);
  }

  return parseState(path, content);
}

function parseState(path: string, content: string): Outcome<State> {
  let document: unknown;

  try {
    document = JSON.parse(content);
  } catch {
    return corrupt(path, "it isn't valid JSON");
  }

  const version = isVersioned(document) ? document.version : 0;
  if (version > FORMAT_VERSION) {
    return unavailable(
      "newer_format",
      `The router data at ${path} was saved by a newer pi-router (format ${version}; this one reads format ${FORMAT_VERSION}). Update pi-router.`,
    );
  }

  const state =
    version === 1
      ? Result.map(decodeLegacy(document), ({ rules, virtual_models }) => ({
          ...EMPTY,
          rules,
          virtual_models: virtual_models.map((model) => ({ ...model, rewrite_rules: [] })),
        }))
      : decodeState(document);

  if (Result.isFailure(state)) {
    const [{ field, message } = { field: "body", message: "unexpected value" }] = problemsIn(
      state.failure.issue,
      "body",
    );

    return corrupt(path, `${field}: ${message}`);
  }

  return hasUniqueIds(state.success)
    ? Result.succeed(state.success)
    : corrupt(path, "an ID is used twice");
}

function hasUniqueIds(state: State): boolean {
  return (
    allUnique(state.rewrite_rules.map((rule) => rule.rule_id)) &&
    allUnique(state.rules.map((rule) => rule.rule_id)) &&
    allUnique(state.virtual_models.map((model) => model.id))
  );
}

function allUnique(values: ReadonlyArray<string>): boolean {
  return new Set(values).size === values.length;
}

function corrupt(path: string, detail: string): Outcome<never> {
  return unavailable(
    "corrupt",
    `The router data at ${path} is damaged: ${detail}. Nothing was changed. Fix the file, or move it away to start again.`,
  );
}

function ioFailure(action: "read" | "save", path: string, error: unknown): Outcome<never> {
  const code = errnoCode(error);

  if (!(error instanceof Error) || code === undefined) {
    throw error;
  }

  return code === "ELOCKED"
    ? unavailable("locked", `Another Pi session is saving the router data at ${path}. Try again.`)
    : unavailable("io", `Could not ${action} the router data at ${path}: ${error.message}`);
}

function unavailable(
  reason: "corrupt" | "newer_format" | "locked" | "io",
  message: string,
): Outcome<never> {
  return Result.fail({ status: 503, error: "store_unavailable", reason, message });
}

function ignoreSystemError(error: unknown): void {
  if (errnoCode(error) === undefined) {
    throw error;
  }
}
