import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Result, Schema } from "effect";
import type { SchemaIssue } from "effect";
import { lock } from "proper-lockfile";
import { errnoCode } from "../shared/errno.ts";
import { RuleDraft, RuleId, RuleVersion, VirtualModel, thinkingCaps } from "./contract.ts";
import type { ConfigSchema } from "./contract.ts";
import { checkConfig, checkConfigSchema, fieldPath, isRecord, issuePaths } from "./settings.ts";
import type { Catalog, Problems } from "./settings.ts";

const FORMAT_VERSION = 1;

const LOCK_OPTIONS = {
  realpath: false,
  onCompromised: ignoreSystemError,
  retries: { retries: 40, factor: 1.3, minTimeout: 5, maxTimeout: 100, randomize: true },
};

export type StoreFailure =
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
      readonly error: "routing_rule_in_use";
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

export type RouterStore = {
  readonly listRules: () => Outcome<ReadonlyArray<RuleVersion>>;
  readonly readRule: (ruleId: string) => Outcome<RuleVersion>;
  readonly listVersions: (ruleId: string) => Outcome<ReadonlyArray<RuleVersionSummary>>;
  readonly readVersion: (ruleId: string, version: number) => Outcome<RuleVersion>;
  readonly publishRule: (draft: unknown) => Promise<Outcome<RuleVersion>>;
  readonly revokeRule: (ruleId: string) => Promise<Outcome<void>>;
  readonly listModels: () => Outcome<ReadonlyArray<VirtualModel>>;
  readonly createModel: (settings: unknown) => Promise<Outcome<VirtualModel>>;
  readonly upsertModel: (
    id: string,
    settings: unknown,
    expected?: VirtualModel,
  ) => Promise<Outcome<VirtualModel>>;
  readonly deleteModel: (id: string) => Promise<Outcome<void>>;
};

const { active_at: _activeAt, ...immutableVersionFields } = RuleVersion.fields;

const StoredVersion = Schema.Struct(immutableVersionFields);

type StoredVersion = typeof StoredVersion.Type;

const StoredRule = Schema.Struct({
  rule_id: RuleId,
  active: Schema.NullOr(Schema.Struct({ version: Schema.Int, active_at: Schema.NonEmptyString })),
  revoked: Schema.Array(Schema.Struct({ version: Schema.Int, revoked_at: Schema.NonEmptyString })),
  versions: Schema.Array(StoredVersion),
});

type StoredRule = typeof StoredRule.Type;

const State = Schema.Struct({
  version: Schema.Literal(FORMAT_VERSION),
  rules: Schema.Array(StoredRule),
  virtual_models: Schema.Array(VirtualModel),
});

type State = typeof State.Type;

type Change<A> = { readonly state: State; readonly value: A };

const EMPTY: State = { version: FORMAT_VERSION, rules: [], virtual_models: [] };

const strict = { onExcessProperty: "error", errors: "all" } as const;
const decodeState = Schema.decodeUnknownResult(State, strict);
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

  const inRule = <A>(ruleId: string, select: (rule: StoredRule) => Outcome<A>): Outcome<A> =>
    query((state) => {
      const rule = activeRule(state, ruleId);

      return rule === undefined ? notFound("rule", ruleId) : select(rule);
    });

  return {
    listRules: () =>
      query((state) => Result.succeed(state.rules.flatMap((rule) => activeVersion(rule) ?? []))),
    readRule: (ruleId) => inRule(ruleId, (rule) => found(activeVersion(rule), "rule", ruleId)),
    listVersions: (ruleId) =>
      inRule(ruleId, (rule) =>
        Result.succeed(
          visibleVersions(rule)
            .map((version) => summary(rule, version))
            .toReversed(),
        ),
      ),
    readVersion: (ruleId, version) =>
      inRule(ruleId, (rule) => {
        const stored = visibleVersions(rule).find((entry) => entry.version === version);

        return found(
          stored === undefined ? undefined : versionView(rule, stored),
          "version",
          `${ruleId}@${version}`,
        );
      }),
    publishRule: async (draft) => {
      const checked = checkDraft(draft);

      return Result.isFailure(checked)
        ? Result.fail(checked.failure)
        : update(path, (state) => publish(state, checked.success, timestamp(), options.catalog()));
    },
    revokeRule: async (ruleId) => update(path, (state) => revoke(state, ruleId, timestamp())),
    listModels: () => query((state) => Result.succeed(state.virtual_models)),
    createModel: async (settings) =>
      update(path, (state) => create(state, settings, options.catalog())),
    upsertModel: async (id, settings, expected) =>
      update(path, (state) =>
        expected === undefined ||
        isDeepStrictEqual(
          state.virtual_models.find((model) => model.id === id),
          expected,
        )
          ? upsert(state, id, settings, options.catalog())
          : Result.fail({ status: 409, error: "model_changed", id }),
      ),
    deleteModel: async (id) =>
      update(path, (state) =>
        state.virtual_models.some((model) => model.id === id)
          ? changed(
              { ...state, virtual_models: state.virtual_models.filter((model) => model.id !== id) },
              undefined,
            )
          : notFound("model", id),
      ),
  };
}

function checkDraft(draft: unknown): Outcome<RuleDraft> {
  const decoded = decodeDraft(draft);

  if (Result.isFailure(decoded)) {
    return invalidRequest(requestProblems(decoded.failure.issue));
  }

  const schema = checkConfigSchema(decoded.success.config_schema);

  return Result.isFailure(schema)
    ? invalidRequest(
        schema.failure.map(({ field, message }) => ({
          field: field === "config_schema" ? field : `config_schema.${field}`,
          message,
        })),
      )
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
  const number = (previous?.versions.length ?? 0) + 1;

  const version: StoredVersion = {
    ...draft,
    id: `${draft.rule_id}@${number}`,
    version: number,
    source_sha256: createHash("sha256").update(draft.source).digest("hex"),
    created_at: now,
  };

  const rule: StoredRule = {
    rule_id: draft.rule_id,
    active: { version: number, active_at: now },
    revoked: previous?.revoked ?? [],
    versions: [...(previous?.versions ?? []), version],
  };

  const rules =
    previous === undefined
      ? [...state.rules, rule]
      : state.rules.map((entry) => (entry === previous ? rule : entry));

  return changed({ ...state, rules }, versionView(rule, version));
}

function revoke(state: State, ruleId: string, now: string): Outcome<Change<void>> {
  const rule = activeRule(state, ruleId);

  if (rule === undefined || rule.active === null) {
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

  const revoked = [...rule.revoked, { version: rule.active.version, revoked_at: now }];

  return changed(
    {
      ...state,
      rules: state.rules.map((entry) =>
        entry === rule ? { ...rule, active: null, revoked } : entry,
      ),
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
  saved: { readonly id?: string; readonly max_thinking_level?: VirtualModel["max_thinking_level"] },
): Outcome<ModelRequest> {
  const { id, max_thinking_level = null } = saved;

  const decoded = decodeModelRequest(
    isRecord(settings)
      ? {
          ...settings,
          ...(settings.id === undefined && id !== undefined ? { id } : null),
          ...(settings.max_thinking_level === undefined ? { max_thinking_level } : null),
        }
      : settings,
  );

  return Result.isFailure(decoded)
    ? invalidRequest(requestProblems(decoded.failure.issue))
    : Result.succeed(decoded.success);
}

function saveModel(
  state: State,
  existing: VirtualModel | undefined,
  request: ModelRequest,
  catalog: Catalog,
): Outcome<Change<VirtualModel>> {
  const checked = checkModel(
    state,
    request,
    existing !== undefined && keepsRule(existing, request) ? undefined : catalog,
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
    ? invalidConfig(
        issuePaths(model.failure.issue).map(({ path, message }) => ({
          field: fieldPath(path.slice(1), "config"),
          message,
        })),
      )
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
  return state.rules.find((rule) => rule.rule_id === ruleId && rule.active !== null);
}

function activeVersion(rule: StoredRule): RuleVersion | undefined {
  const version = rule.versions.find((entry) => entry.version === rule.active?.version);

  return version === undefined ? undefined : versionView(rule, version);
}

function visibleVersions(rule: StoredRule): ReadonlyArray<StoredVersion> {
  return rule.versions.filter(
    ({ version }) => !rule.revoked.some((entry) => entry.version === version),
  );
}

function versionView(rule: StoredRule, version: StoredVersion): RuleVersion {
  return {
    ...version,
    active_at: rule.active?.version === version.version ? rule.active.active_at : null,
  };
}

function summary(rule: StoredRule, version: StoredVersion): RuleVersionSummary {
  const { source: _source, ...rest } = version;

  return { ...rest, active: rule.active?.version === version.version };
}

function requestProblems(issue: SchemaIssue.Issue): Problems {
  return issuePaths(issue).map(({ path, message }) => ({
    field: fieldPath(path, "body"),
    message,
  }));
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
  change: (state: State) => Outcome<Change<A>>,
): Promise<Outcome<A>> {
  let release: () => Promise<void>;

  try {
    mkdirSync(dirname(path), { recursive: true });
    release = await lock(path, LOCK_OPTIONS);
  } catch (error) {
    return ioFailure("save", path, error);
  }

  try {
    return changeLocked(path, change);
  } finally {
    await release().catch(ignoreSystemError);
  }
}

function changeLocked<A>(path: string, change: (state: State) => Outcome<Change<A>>): Outcome<A> {
  const state = load(path);

  if (Result.isFailure(state)) {
    return Result.fail(state.failure);
  }

  const result = change(state.success);

  if (Result.isFailure(result)) {
    return Result.fail(result.failure);
  }

  try {
    replaceFile(path, `${JSON.stringify(result.success.state, null, 2)}\n`);
  } catch (error) {
    return ioFailure("save", path, error);
  }

  return Result.succeed(result.success.value);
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

  if (isVersioned(document) && document.version > FORMAT_VERSION) {
    return unavailable(
      "newer_format",
      `The router data at ${path} was saved by a newer pi-router (format ${document.version}; this one reads format ${FORMAT_VERSION}). Update pi-router.`,
    );
  }

  const state = decodeState(document);

  if (Result.isFailure(state)) {
    const [problem] = requestProblems(state.failure.issue);

    return corrupt(path, `${problem?.field ?? "body"}: ${problem?.message ?? "unexpected value"}`);
  }

  return isConsistent(state.success)
    ? Result.succeed(state.success)
    : corrupt(path, "its IDs or version numbers contradict each other");
}

function isConsistent(state: State): boolean {
  return (
    allUnique(state.rules.map((rule) => rule.rule_id)) &&
    allUnique(state.virtual_models.map((model) => model.id)) &&
    state.rules.every((rule) => hasConsistentVersions(rule))
  );
}

function hasConsistentVersions(rule: StoredRule): boolean {
  const { active } = rule;

  return (
    rule.versions.every(
      (entry, index) => entry.version === index + 1 && entry.rule_id === rule.rule_id,
    ) &&
    (active === null || visibleVersions(rule).some((entry) => entry.version === active.version))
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
