import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Result, Schema } from "effect";
import { RewriteRulePriority, thinkingCaps } from "./contract.ts";
import type {
  ConfigSchema,
  Decision,
  RewriteRuleSelection,
  RuleConfig,
  RuleVersion,
  VirtualModel,
} from "./contract.ts";
import { builtinRules, listModels, listRewriteRules } from "./operations.ts";
import type { BuiltinRule, ListedModel, OperationContext } from "./operations.ts";
import {
  clean,
  describeProblem,
  editChoices,
  fieldRows,
  runForm,
  screensFor,
  startingValues,
} from "./settings-form.ts";
import type { Choice, FormRow, ModelChoices, Screens } from "./settings-form.ts";
import type { Outcome, StoreFailure } from "./store.ts";
import type { OperationHost } from "./tools.ts";
import { lastDecision } from "./turn-cache.ts";

const DEFAULT_DECISION_MODEL = "typesafe/jev-latest";
const NO_LIMIT = "none";
const NOT_SAVED = "Not saved. Fix these, then save again:";
const ID_RULES =
  "Use up to 64 lowercase letters, digits and hyphens. Start and end with a letter or digit.";

type Fields = ConfigSchema["fields"];
type Lines = ReadonlyArray<string>;
type VirtualProfile = Extract<ListedModel, { readonly built_in: false }>;

type Rule = {
  readonly id: string;
  readonly kind: VirtualModel["routing_rule_kind"];
  readonly name: string;
  readonly description: string;
  readonly source: string;
  readonly fields: Fields;
  readonly version?: number;
};

type Rewrite = Result.Result.Success<ReturnType<typeof listRewriteRules>>["rules"][number];

type Snapshot = {
  readonly rewrites: ReadonlyArray<Rewrite>;
  readonly virtualModels: ReadonlyArray<VirtualProfile>;
  readonly models: ModelChoices;
  readonly rules: ReadonlyArray<Rule>;
};

type Draft = {
  readonly id: string;
  readonly ruleId: string | undefined;
  readonly configs: Readonly<Record<string, RuleConfig>>;
  readonly rewrites: ReadonlyArray<RewriteRuleSelection>;
  readonly cap: VirtualModel["max_thinking_level"];
};

type Session = {
  readonly screens: Screens;
  readonly ui: ExtensionCommandContext["ui"];
  readonly context: OperationContext;
  readonly modelsChanged: () => void;
  readonly lastRewrite: Lines;
  readonly lastDecision: (virtualModelId: string) => Decision | undefined;
};

async function write(
  { modelsChanged }: Session,
  change: Promise<Outcome<unknown>>,
): Promise<StoreFailure | undefined> {
  const result = await change;

  if (Result.isFailure(result)) {
    return result.failure;
  }

  modelsChanged();

  return undefined;
}

async function changeModel(
  session: Session,
  shown: VirtualProfile,
  changes: object,
): Promise<StoreFailure | undefined> {
  const {
    name: _name,
    type: _type,
    built_in: _builtIn,
    available: _available,
    configured_rewrite_rules: _configuredRewrites,
    ...expected
  } = shown;

  return write(
    session,
    session.context.store.upsertModel(shown.id, { ...expected, ...changes }, expected),
  );
}

function choices(
  listed: ReadonlyArray<ListedModel>,
  kind: ListedModel["type"],
  value: string,
): ReadonlyArray<Choice> {
  return listed.flatMap(({ id, type }) => (type === kind ? [{ id, label: id, value }] : []));
}

function modelChoices(profiles: ReadonlyArray<ListedModel>): ModelChoices {
  const physical = profiles.filter((profile) => profile.built_in);
  const usable = physical.filter((profile) => profile.available);
  const unusable = physical.filter((profile) => !profile.available);

  return {
    language: [
      ...choices(usable, "chat", "Available"),
      ...choices(unusable, "chat", "Not available"),
    ],
    decision: choices(usable, "classifier", "Available"),
  };
}

function ruleOf(rule: RuleVersion | BuiltinRule): Rule {
  return {
    id: rule.rule_id,
    kind: "version" in rule ? "custom" : "builtin",
    name: clean(rule.name),
    description: rule.description,
    source: rule.source,
    fields: rule.config_schema?.fields ?? [],
    ...("version" in rule ? { version: rule.version } : null),
  };
}

function load(context: OperationContext): Outcome<Snapshot> {
  return Result.all([
    listModels(context),
    context.store.listRules(),
    listRewriteRules(context.store),
  ]).pipe(
    Result.map(([listed, customRules, { rules: rewrites }]) => ({
      rewrites,
      virtualModels: listed.flatMap((profile) => (profile.built_in ? [] : [profile])),
      models: modelChoices(listed),
      rules: [...builtinRules(), ...customRules].map((rule) => ruleOf(rule)),
    })),
  );
}

function explain(failure: StoreFailure, fields: Fields = []): Lines {
  switch (failure.error) {
    case "invalid_request":
    case "invalid_routing_rule_config": {
      return failure.fields.map((problem) =>
        problem.field === "id" && failure.error === "invalid_request"
          ? `ID: ${ID_RULES}`
          : describeProblem(fields, problem),
      );
    }
    case "not_found": {
      return failure.resource === "rule"
        ? [`The routing rule ${failure.id} no longer exists. Choose another rule.`]
        : [`The ${failure.resource} ${failure.id} no longer exists.`];
    }
    case "model_exists": {
      return [`The ID ${failure.id} is already in use. Choose another ID.`];
    }
    case "model_changed": {
      return [
        `${failure.id} was changed or deleted in another Pi session. Open it again to see the change.`,
      ];
    }
    case "priority_required": {
      return ["The first version of a rewrite rule needs a priority."];
    }
    case "rewrite_rule_in_use":
    case "routing_rule_in_use": {
      return [
        `This rule can't be deleted yet. Enabled virtual models use it: ${failure.referencing_profiles.join(", ")}.`,
        "Disable them or give them another rule first.",
      ];
    }
    case "routing_rule_config_incompatible": {
      return failure.referencing_profiles.flatMap(({ profileId, fields: problems }) =>
        problems.map((problem) => `${profileId}: ${describeProblem(fields, problem)}`),
      );
    }
    case "store_unavailable": {
      return [failure.message];
    }
    default: {
      return failure satisfies never;
    }
  }
}

function loadOrNotify({ context, ui }: Session): Snapshot | undefined {
  const loaded = load(context);

  if (Result.isFailure(loaded)) {
    ui.notify(explain(loaded.failure).join("\n"), "error");

    return undefined;
  }

  return loaded.success;
}

function ruleFor({ rules }: Snapshot, model: VirtualModel): Rule | undefined {
  return rules.find(({ id }) => id === model.routing_rule_id);
}

function ruleTitle({ id, kind, name }: Rule): string {
  return kind === "custom" ? `${name} (${id})` : name;
}

function ruleName(snapshot: Snapshot, model: VirtualModel): string {
  const rule = ruleFor(snapshot, model);

  return rule === undefined ? `${model.routing_rule_id} (deleted rule)` : ruleTitle(rule);
}

function status(model: VirtualProfile): string {
  return `${model.enabled ? "Enabled" : "Disabled"} · ${model.available ? "Available" : "Not available"}`;
}

function lastChoiceLines(decision: Decision | undefined): Lines {
  return decision === undefined
    ? []
    : [
        `Last choice in this session: ${clean(decision.candidateId)}`,
        ...(decision.reason === undefined ? [] : [`Reason: ${clean(decision.reason)}`]),
      ];
}

function usersOf({ virtualModels }: Snapshot, rule: Rule): string {
  const users = virtualModels.filter((model) => model.routing_rule_id === rule.id);

  return users.length === 0
    ? "Not used"
    : `Used by ${users.map(({ id, enabled }) => (enabled ? id : `${id} (disabled)`)).join(", ")}`;
}

function summary(snapshot: Snapshot): Lines {
  const { virtualModels, rules } = snapshot;

  return [
    "Virtual models:",
    ...(virtualModels.length === 0
      ? ["  None yet."]
      : virtualModels.map(
          (model) => `  ${model.id}: ${ruleName(snapshot, model)} · ${status(model)}`,
        )),
    "Routing rules:",
    ...rules.map((rule) => `  ${ruleTitle(rule)}: ${usersOf(snapshot, rule)}`),
    "Run /router in interactive Pi to change them.",
  ];
}

function newConfig(rule: Rule, models: ModelChoices): RuleConfig {
  const suggestsDecisionModel =
    rule.id === "classify_route" && models.decision.some(({ id }) => id === DEFAULT_DECISION_MODEL);

  return startingValues(
    rule.fields,
    suggestsDecisionModel ? { classifierModel: DEFAULT_DECISION_MODEL } : {},
  );
}

function draftRule({ rules }: Snapshot, draft: Draft): Rule | undefined {
  return rules.find(({ id }) => id === draft.ruleId);
}

function draftRows(
  { screens }: Session,
  snapshot: Snapshot,
  draft: Draft,
  isNew: boolean,
): ReadonlyArray<FormRow<Draft>> {
  const rule = draftRule(snapshot, draft);

  const idRow: FormRow<Draft> = {
    id: "id",
    label: "ID",
    value: draft.id === "" ? "Not set" : draft.id,
    description: ID_RULES,
    edit: async (state) => {
      const id = await askId(screens, "ID", state.id);

      return id === undefined ? undefined : { ...state, id };
    },
  };

  const ruleRow: FormRow<Draft> = {
    id: "rule",
    label: "Routing rule",
    value: rule === undefined ? (draft.ruleId ?? "Not set") : ruleTitle(rule),
    description: "Decides which model answers each message.",
    edit: async (state) => {
      const ruleId = await screens.choose({
        title: "Routing rule",
        selected: state.ruleId,
        choices: snapshot.rules.map((entry) => ({
          id: entry.id,
          label: ruleTitle(entry),
          description: entry.description,
        })),
      });
      const chosen = snapshot.rules.find(({ id }) => id === ruleId);

      return (
        chosen && {
          ...state,
          ruleId: chosen.id,
          configs: {
            ...state.configs,
            [chosen.id]: state.configs[chosen.id] ?? newConfig(chosen, snapshot.models),
          },
        }
      );
    },
  };

  const settings =
    rule === undefined
      ? []
      : fieldRows(screens, rule.fields, snapshot.models, draft.configs[rule.id] ?? {}).map(
          (row): FormRow<Draft> => ({
            ...row,
            edit: async (state) => {
              const config = await row.edit(state.configs[rule.id] ?? {});

              return config && { ...state, configs: { ...state.configs, [rule.id]: config } };
            },
          }),
        );

  const capRow: FormRow<Draft> = {
    id: "cap",
    label: "Maximum thinking level",
    value: draft.cap ?? "No limit",
    description: "Higher requests are lowered to this level.",
    edit: async (state) => {
      const choice = await screens.choose({
        title: "Maximum thinking level",
        selected: state.cap ?? NO_LIMIT,
        choices: [
          { id: NO_LIMIT, label: "No limit" },
          ...thinkingCaps.map((level) => ({ id: level, label: level })),
        ],
      });

      return choice === undefined
        ? undefined
        : { ...state, cap: thinkingCaps.find((level) => level === choice) ?? null };
    },
  };

  const rewriteRow: FormRow<Draft> = {
    id: "rewrites",
    label: "Rewrite rules",
    value: rewriteSelection(draft.rewrites),
    description: "Run before routing, in priority order.",
    edit: async (state) => {
      const selected = state.rewrites.map(({ rule_id }) => rule_id);
      const ids = await editChoices(
        screens,
        {
          title: "Rewrite rules",
          note: ["Select up to 8 rules. Lower priorities run first."],
          noun: "rule",
          max: 8,
        },
        snapshot.rewrites.map(rewriteChoice),
        selected,
      );
      const rewrites = ids.flatMap((id): ReadonlyArray<RewriteRuleSelection> => {
        const entry =
          snapshot.rewrites.find(({ rule_id }) => rule_id === id) ??
          state.rewrites.find(({ rule_id }) => rule_id === id);

        if (entry === undefined) {
          return [];
        }

        return entry.kind === "builtin"
          ? [{ kind: "builtin", rule_id: entry.rule_id }]
          : [{ kind: "custom", rule_id: entry.rule_id }];
      });

      return { ...state, rewrites };
    },
  };

  return [...(isNew ? [idRow] : []), ruleRow, ...settings, capRow, rewriteRow];
}

async function askId(screens: Screens, title: string, text: string): Promise<string | undefined> {
  return screens.ask({
    title,
    note: [ID_RULES],
    text,
    read: (id) => (id === "" ? Result.fail("Enter an ID.") : Result.succeed(id)),
  });
}

async function editVirtualModel(
  session: Session,
  snapshot: Snapshot,
  existing: VirtualProfile | undefined,
): Promise<string | undefined> {
  const savedRule = existing && ruleFor(snapshot, existing);

  const saved = await runForm<Draft>(session.screens, {
    title: existing === undefined ? "New virtual model" : `Edit ${existing.id}`,
    initial: {
      id: existing?.id ?? "",
      ruleId: existing?.routing_rule_id,
      configs:
        existing === undefined || savedRule === undefined
          ? {}
          : { [savedRule.id]: startingValues(savedRule.fields, existing.routing_rule_config) },
      cap: existing?.max_thinking_level ?? null,
      rewrites: existing?.rewrite_rules ?? [],
    },
    rows: (draft) => draftRows(session, snapshot, draft, existing === undefined),
    submitLabel: "Save",
    submit: async (draft) => {
      const rule = draftRule(snapshot, draft);

      if (draft.id === "" || rule === undefined) {
        return [
          NOT_SAVED,
          ...(draft.id === "" ? ["ID: Enter an ID."] : []),
          ...(rule === undefined ? ["Routing rule: Choose a rule."] : []),
        ];
      }

      const settings = {
        enabled: existing?.enabled ?? true,
        max_thinking_level: draft.cap,
        rewrite_rules: draft.rewrites,
        routing_rule_kind: rule.kind,
        routing_rule_id: rule.id,
        routing_rule_config: draft.configs[rule.id] ?? {},
      };

      const failure = await (existing === undefined
        ? write(session, session.context.store.createModel({ id: draft.id, ...settings }))
        : changeModel(session, existing, settings));

      return failure === undefined ? [] : [NOT_SAVED, ...explain(failure, rule.fields)];
    },
  });

  if (saved === undefined) {
    return undefined;
  }

  session.ui.notify(`Saved ${saved.id}.`, "info");

  return saved.id;
}

async function renameVirtualModel(
  session: Session,
  model: VirtualProfile,
  fields: Fields,
): Promise<string> {
  async function attempt(text: string, problems: Lines): Promise<string> {
    const id = await askId(session.screens, [`Rename ${model.id}`, ...problems].join("\n"), text);

    if (id === undefined || id === model.id) {
      return model.id;
    }

    const failure = await changeModel(session, model, { id });

    if (failure !== undefined) {
      return attempt(id, explain(failure, fields));
    }

    session.ui.notify(`Renamed ${model.id} to ${id}.`, "info");

    return id;
  }

  return attempt(model.id, []);
}

async function virtualModelPage(
  session: Session,
  id: string,
  problems: Lines = [],
  selected?: string,
): Promise<void> {
  const snapshot = loadOrNotify(session);

  if (snapshot === undefined) {
    return;
  }

  const model = snapshot.virtualModels.find((entry) => entry.id === id);

  if (model === undefined) {
    if (problems.length > 0) {
      session.ui.notify(problems.join("\n"), "warning");
    }

    return;
  }

  const rule = ruleFor(snapshot, model);
  const fields = rule?.fields ?? [];

  const action = await session.screens.choose({
    title: id,
    note: [
      `Rule: ${ruleName(snapshot, model)}`,
      `Rewrite rules: ${rewriteSelection(model.rewrite_rules)}`,
      status(model),
      ...lastChoiceLines(session.lastDecision(id)),
      ...problems,
    ],
    selected,
    choices: [
      { id: "edit", label: "Edit" },
      { id: "toggle", label: model.enabled ? "Disable" : "Enable" },
      { id: "rename", label: "Rename" },
      { id: "delete", label: "Delete" },
    ],
  });

  if (action === undefined) {
    return;
  }

  switch (action) {
    case "edit": {
      await editVirtualModel(session, snapshot, model);

      return virtualModelPage(session, id, [], action);
    }
    case "toggle": {
      const failure = await changeModel(session, model, { enabled: !model.enabled });

      return virtualModelPage(
        session,
        id,
        failure === undefined ? [] : ["Nothing was changed.", ...explain(failure, fields)],
        action,
      );
    }
    case "rename": {
      return virtualModelPage(
        session,
        await renameVirtualModel(session, model, fields),
        [],
        action,
      );
    }
    case "delete": {
      if (!(await session.ui.confirm(`Delete ${id}?`, "This can't be undone."))) {
        return virtualModelPage(session, id, [], action);
      }

      const failure = await write(session, session.context.store.deleteModel(id));

      if (failure !== undefined) {
        return virtualModelPage(session, id, explain(failure), action);
      }

      session.ui.notify(`Deleted ${id}.`, "info");

      return undefined;
    }
    default: {
      return undefined;
    }
  }
}

function settingLines(fields: Fields, indent = "  "): Lines {
  return fields.flatMap((field) => [
    `${indent}${field.label} (${field.key}): ${field.kind}${
      field.kind === "select"
        ? `, one of ${field.options.map(({ label }) => label).join(", ")}`
        : ""
    }`,
    ...(field.kind === "list" ? settingLines(field.fields, `${indent}  `) : []),
  ]);
}

async function versionsPage(
  session: Session,
  rule: Pick<Rule, "id" | "name">,
  rewrite = false,
  selected?: string,
): Promise<void> {
  const { store } = session.context;
  const listed = rewrite ? store.listRewriteVersions(rule.id) : store.listVersions(rule.id);

  if (Result.isFailure(listed)) {
    session.ui.notify(explain(listed.failure).join("\n"), "error");

    return;
  }

  const earlier = listed.success.filter(({ active }) => !active);

  if (earlier.length === 0) {
    session.ui.notify("This rule has no earlier versions.", "info");

    return;
  }

  const choice = await session.screens.choose({
    title: `${rule.name}: earlier versions`,
    note: ["To go back to one, ask Pi to publish its source as a new version."],
    selected,
    choices: earlier.map(({ version, created_at: created }) => ({
      id: String(version),
      label: `Version ${version}`,
      value: `Published ${created}`,
    })),
  });

  if (choice === undefined) {
    return;
  }

  const found = rewrite
    ? store.readRewriteVersion(rule.id, Number(choice))
    : store.readVersion(rule.id, Number(choice));

  if (Result.isFailure(found)) {
    session.ui.notify(explain(found.failure).join("\n"), "error");
  } else {
    await session.screens.showText(`${rule.name}, version ${choice}`, found.success.source);
  }

  return versionsPage(session, rule, rewrite, choice);
}

async function rulePage(
  session: Session,
  snapshot: Snapshot,
  rule: Rule,
  problems: Lines = [],
  selected?: string,
): Promise<void> {
  const settings = settingLines(rule.fields);
  const custom = rule.version !== undefined;

  const action = await session.screens.choose({
    title: ruleTitle(rule),
    note: [
      rule.description,
      custom ? `Version ${rule.version}` : "Built in",
      usersOf(snapshot, rule),
      ...(settings.length === 0 ? ["No settings"] : ["Settings:", ...settings]),
      ...problems,
    ],
    selected,
    choices: [
      { id: "source", label: "View source" },
      ...(custom
        ? [
            ...(rule.version > 1 ? [{ id: "versions", label: "Earlier versions" }] : []),
            { id: "delete", label: "Delete" },
          ]
        : []),
    ],
  });

  if (action === "source") {
    await session.screens.showText(ruleTitle(rule), rule.source);
  } else if (action === "versions") {
    await versionsPage(session, rule);
  } else if (action === "delete") {
    if (await session.ui.confirm(`Delete ${rule.name}?`, "This can't be undone.")) {
      const failure = await write(session, session.context.store.revokeRule(rule.id));

      if (failure === undefined) {
        session.ui.notify(`Deleted ${rule.name}.`, "info");

        return;
      }

      return rulePage(session, snapshot, rule, explain(failure), action);
    }
  } else {
    return;
  }

  return rulePage(session, snapshot, rule, [], action);
}

async function rulesPage(session: Session, selected?: string): Promise<void> {
  const snapshot = loadOrNotify(session);

  if (snapshot === undefined) {
    return;
  }

  const choice = await session.screens.choose({
    title: "Routing rules",
    note: ["To add or change a custom rule, ask Pi."],
    selected,
    choices: snapshot.rules.map((rule) => ({
      id: rule.id,
      label: ruleTitle(rule),
      value: usersOf(snapshot, rule),
      description: rule.description,
    })),
  });
  const rule = snapshot.rules.find(({ id }) => id === choice);

  if (rule === undefined) {
    return;
  }

  await rulePage(session, snapshot, rule);

  return rulesPage(session, rule.id);
}

function rewriteSelection(selected: ReadonlyArray<RewriteRuleSelection>): string {
  return selected.length === 0 ? "None" : selected.map(({ rule_id }) => rule_id).join(", ");
}

function rewriteChoice(rule: Rewrite): Choice {
  return {
    id: rule.rule_id,
    label: clean(rule.name),
    value: `Priority ${rule.priority}`,
    description: rule.description,
  };
}

const isPriority = Schema.is(RewriteRulePriority);

function readPriority(text: string): Result.Result<number, string> {
  const priority = Number(text);

  return /^[+-]?\d+$/u.test(text) && isPriority(priority)
    ? Result.succeed(priority)
    : Result.fail("Enter a whole number from -2147483648 to 2147483647.");
}

async function editRewritePriority(
  session: Session,
  rule: Rewrite,
): Promise<StoreFailure | undefined> {
  const priority = await session.screens.ask({
    title: "Priority",
    note: ["Lower numbers run first. Rule IDs break ties."],
    text: String(rule.priority),
    read: readPriority,
  });

  return priority === undefined
    ? undefined
    : write(
        session,
        session.context.store.updateRewritePriority(rule.kind, rule.rule_id, priority),
      );
}

async function deleteRewriteRule(
  session: Session,
  rule: Rewrite,
): Promise<StoreFailure | "deleted" | undefined> {
  if (!(await session.ui.confirm(`Delete ${clean(rule.name)}?`, "This can't be undone."))) {
    return undefined;
  }
  const failure = await write(session, session.context.store.revokeRewrite(rule.rule_id));
  if (failure !== undefined) {
    return failure;
  }
  session.ui.notify(`Deleted ${clean(rule.name)}.`, "info");

  return "deleted";
}

async function rewritePage(
  session: Session,
  id: string,
  selected?: string,
  problems: Lines = [],
): Promise<void> {
  const snapshot = loadOrNotify(session);
  const rule = snapshot?.rewrites.find(({ rule_id }) => rule_id === id);
  if (!snapshot || !rule) {
    return;
  }
  const users = snapshot.virtualModels.filter(({ rewrite_rules }) =>
    rewrite_rules.some((selection) => selection.rule_id === id),
  );
  const action = await session.screens.choose({
    title: clean(rule.name),
    note: [
      rule.description,
      `ID: ${id}`,
      `Priority ${rule.priority}`,
      `Used by: ${users.map((model) => model.id).join(", ") || "None"}`,
      ...problems,
    ],
    selected,
    choices: rewriteActions(rule),
  });
  if (action === undefined) {
    return;
  }
  const failure = await rewriteAction(session, rule, action);
  if (failure === "deleted") {
    return;
  }

  return rewritePage(session, id, action, failure === undefined ? [] : explain(failure));
}

function rewriteActions(rule: Rewrite): ReadonlyArray<Choice> {
  return [
    { id: "source", label: "View source" },
    { id: "priority", label: "Change priority" },
    ...(rule.kind === "custom"
      ? [
          ...(rule.version > 1 ? [{ id: "versions", label: "Earlier versions" }] : []),
          { id: "delete", label: "Delete" },
        ]
      : []),
  ];
}

async function rewriteAction(
  session: Session,
  rule: Rewrite,
  action: string,
): Promise<StoreFailure | "deleted" | undefined> {
  switch (action) {
    case "source": {
      await session.screens.showText(clean(rule.name), rule.source);
      return undefined;
    }
    case "versions": {
      await versionsPage(session, { id: rule.rule_id, name: clean(rule.name) }, true);
      return undefined;
    }
    case "priority": {
      return editRewritePriority(session, rule);
    }
    case "delete": {
      return deleteRewriteRule(session, rule);
    }
    default: {
      return undefined;
    }
  }
}

async function rewritesPage(session: Session, selected?: string): Promise<void> {
  const snapshot = loadOrNotify(session);
  if (snapshot === undefined) {
    return;
  }
  const id = await session.screens.choose({
    title: "Rewrite rules",
    note: ["Rules run in priority order. To publish a custom rule, ask Pi."],
    selected,
    choices: snapshot.rewrites.map(rewriteChoice),
  });
  if (id === undefined) {
    return;
  }
  await rewritePage(session, id);

  return rewritesPage(session, id);
}

function lastRewriteLines(
  branch: ReturnType<ExtensionCommandContext["sessionManager"]["getBranch"]>,
): Lines {
  const recent = branch
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "assistant"
        ? (entry.message.diagnostics ?? [])
        : [],
    )
    .findLast(({ type }) => type === "pi_messages_rewrite");
  const tokens = recent?.details?.tokenCountChange;
  const messages = recent?.details?.messageCountChange;

  return typeof tokens === "number" && typeof messages === "number"
    ? [
        `Last rewrite in this session: ${tokens} estimated input tokens, ${messages} messages (change).`,
      ]
    : [];
}

async function mainPage(session: Session, selected?: string): Promise<void> {
  const snapshot = loadOrNotify(session);

  if (snapshot === undefined) {
    return;
  }

  const choice = await session.screens.choose({
    title: "Router",
    note: [
      "A virtual model picks a model for each message. Select one with /model.",
      ...session.lastRewrite,
    ],
    selected,
    choices: [
      ...snapshot.virtualModels.map((model) => ({
        id: `model:${model.id}`,
        label: model.id,
        value: `${ruleName(snapshot, model)} · ${status(model)}`,
      })),
      { id: "new", label: "New virtual model" },
      { id: "rules", label: "Routing rules" },
      { id: "rewrites", label: "Rewrite rules" },
    ],
  });

  if (choice === undefined) {
    return;
  }

  if (choice === "new") {
    const id = await editVirtualModel(session, snapshot, undefined);

    return mainPage(session, id === undefined ? choice : `model:${id}`);
  }

  if (choice === "rewrites") {
    await rewritesPage(session);
  } else if (choice === "rules") {
    await rulesPage(session);
  } else {
    await virtualModelPage(session, choice.slice("model:".length));
  }

  return mainPage(session, choice);
}

export function registerRouterCommand(
  pi: Pick<ExtensionAPI, "registerCommand">,
  host: OperationHost,
): void {
  pi.registerCommand("router", {
    description: "Manage virtual models, routing rules and rewrite rules",
    handler: async (args, ctx) => {
      const context = host.contextFor(ctx);

      if (!ctx.hasUI) {
        const loaded = load(context);
        const lines = Result.isFailure(loaded) ? explain(loaded.failure) : summary(loaded.success);
        process.stderr.write(`${lines.join("\n")}\n`);
      } else if (args.trim() === "") {
        await mainPage({
          screens: screensFor(ctx),
          ui: ctx.ui,
          context,
          modelsChanged: host.modelsChanged,
          lastRewrite: lastRewriteLines(ctx.sessionManager.getBranch()),
          lastDecision: (id) => lastDecision(ctx.sessionManager.getBranch(), id),
        });
      } else {
        ctx.ui.notify("Usage: /router", "warning");
      }
    },
  });
}
