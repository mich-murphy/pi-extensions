import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Result } from "effect";
import { thinkingCaps } from "./contract.ts";
import type { ConfigSchema, RuleConfig, VirtualModel } from "./contract.ts";
import { operations } from "./operations.ts";
import type { OperationContext, OperationName, OperationValue } from "./operations.ts";
import {
  clean,
  describeProblem,
  fieldRows,
  runForm,
  screensFor,
  startingValues,
} from "./settings-form.ts";
import type { Choice, FormRow, ModelChoices, Screens } from "./settings-form.ts";
import type { StoreFailure } from "./store.ts";
import type { OperationHost } from "./tools.ts";

const DEFAULT_DECISION_MODEL = "typesafe/jev-latest";
const NO_LIMIT = "none";
const NOT_SAVED = "Not saved. Fix these, then save again:";
const ID_RULES =
  "Use up to 64 lowercase letters, digits and hyphens. Start and end with a letter or digit.";

type Fields = ConfigSchema["fields"];
type Lines = ReadonlyArray<string>;
type Listed = Extract<OperationValue, { readonly profiles: unknown }>["profiles"][number];
type VirtualProfile = Extract<Listed, { readonly built_in: false }>;

type Rule = {
  readonly id: string;
  readonly kind: VirtualModel["routing_rule_kind"];
  readonly name: string;
  readonly description: string;
  readonly source: string;
  readonly fields: Fields;
  readonly version?: number;
};

type Snapshot = {
  readonly virtualModels: ReadonlyArray<VirtualProfile>;
  readonly models: ModelChoices;
  readonly rules: ReadonlyArray<Rule>;
};

type Draft = {
  readonly id: string;
  readonly ruleId: string | undefined;
  readonly configs: Readonly<Record<string, RuleConfig>>;
  readonly cap: VirtualModel["max_thinking_level"];
};

type Session = {
  readonly screens: Screens;
  readonly ui: ExtensionCommandContext["ui"];
  readonly context: OperationContext;
  readonly modelsChanged: () => void;
};

type Outcome<A> = Result.Result<A, StoreFailure>;

async function read<A>(
  context: OperationContext,
  name: OperationName,
  params: object,
  select: (value: OperationValue) => A,
): Promise<Outcome<A>> {
  return Result.map(await operations[name](params, context), select);
}

async function write(
  { context, modelsChanged }: Session,
  name: "models.create" | "models.delete" | "routingRules.revoke",
  params: object,
): Promise<StoreFailure | undefined> {
  const result = await operations[name](params, context);

  if (Result.isFailure(result)) {
    return result.failure;
  }

  modelsChanged();

  return undefined;
}

async function changeModel(
  { context, modelsChanged }: Session,
  shown: VirtualProfile,
  changes: object,
): Promise<StoreFailure | undefined> {
  const {
    name: _name,
    type: _type,
    built_in: _builtIn,
    available: _available,
    ...expected
  } = shown;
  const result = await context.store.upsertModel(shown.id, { ...expected, ...changes }, expected);

  if (Result.isFailure(result)) {
    return result.failure;
  }

  modelsChanged();

  return undefined;
}

function modelChoices(profiles: ReadonlyArray<Listed>): ModelChoices {
  const physical = profiles.filter((profile) => profile.built_in);
  const usable = physical.filter((profile) => profile.available);
  const unusable = physical.filter((profile) => !profile.available);

  const choices = (
    listed: ReadonlyArray<Listed>,
    kind: Listed["type"],
    value: string,
  ): ReadonlyArray<Choice> =>
    listed.flatMap(({ id, type }) => (type === kind ? [{ id, label: id, value }] : []));

  return {
    language: [
      ...choices(usable, "chat", "Available"),
      ...choices(unusable, "chat", "Not available"),
    ],
    decision: choices(usable, "classifier", "Available"),
  };
}

function rulesIn(value: OperationValue): ReadonlyArray<Rule> {
  return "rules" in value
    ? value.rules.map((rule) => ({
        id: rule.rule_id,
        kind: "version" in rule ? "custom" : "builtin",
        name: clean(rule.name),
        description: rule.description,
        source: rule.source,
        fields: rule.config_schema?.fields ?? [],
        ...("version" in rule ? { version: rule.version } : null),
      }))
    : [];
}

async function load(context: OperationContext): Promise<Outcome<Snapshot>> {
  const profiles = await read(context, "models.list", {}, (value) =>
    "profiles" in value ? value.profiles : [],
  );
  const builtin = await read(context, "routingRules.builtins.list", {}, rulesIn);
  const custom = await read(context, "routingRules.list", {}, rulesIn);

  return Result.all([profiles, builtin, custom]).pipe(
    Result.map(([listed, builtinRules, customRules]) => ({
      virtualModels: listed.flatMap((profile) => (profile.built_in ? [] : [profile])),
      models: modelChoices(listed),
      rules: [...builtinRules, ...customRules],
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

async function loadOrNotify({ context, ui }: Session): Promise<Snapshot | undefined> {
  const loaded = await load(context);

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

  return [...(isNew ? [idRow] : []), ruleRow, ...settings, capRow];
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
        routing_rule_kind: rule.kind,
        routing_rule_id: rule.id,
        routing_rule_config: draft.configs[rule.id] ?? {},
      };

      const failure = await (existing === undefined
        ? write(session, "models.create", { id: draft.id, ...settings })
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
  const snapshot = await loadOrNotify(session);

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
    note: [`Rule: ${ruleName(snapshot, model)}`, status(model), ...problems],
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

      const failure = await write(session, "models.delete", { name: id });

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

async function versionsPage(session: Session, rule: Rule, selected?: string): Promise<void> {
  const listed = await read(
    session.context,
    "routingRules.versions.list",
    { ruleId: rule.id },
    (value) => ("versions" in value ? value.versions.filter(({ active }) => !active) : []),
  );

  if (Result.isFailure(listed)) {
    session.ui.notify(explain(listed.failure).join("\n"), "error");

    return;
  }

  if (listed.success.length === 0) {
    session.ui.notify("This rule has no earlier versions.", "info");

    return;
  }

  const choice = await session.screens.choose({
    title: `${rule.name}: earlier versions`,
    note: ["To go back to one, ask Pi to publish its source as a new version."],
    selected,
    choices: listed.success.map(({ version, created_at: created }) => ({
      id: String(version),
      label: `Version ${version}`,
      value: `Published ${created}`,
    })),
  });

  if (choice === undefined) {
    return;
  }

  const found = await read(
    session.context,
    "routingRules.versions.read",
    { ruleId: rule.id, version: Number(choice) },
    (value) => ("version" in value ? value.version.source : ""),
  );

  if (Result.isFailure(found)) {
    session.ui.notify(explain(found.failure).join("\n"), "error");
  } else {
    await session.screens.showText(`${rule.name}, version ${choice}`, found.success);
  }

  return versionsPage(session, rule, choice);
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
      const failure = await write(session, "routingRules.revoke", { ruleId: rule.id });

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
  const snapshot = await loadOrNotify(session);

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

async function mainPage(session: Session, selected?: string): Promise<void> {
  const snapshot = await loadOrNotify(session);

  if (snapshot === undefined) {
    return;
  }

  const choice = await session.screens.choose({
    title: "Router",
    note: ["A virtual model picks a model for each message. Select one with /model."],
    selected,
    choices: [
      ...snapshot.virtualModels.map((model) => ({
        id: `model:${model.id}`,
        label: model.id,
        value: `${ruleName(snapshot, model)} · ${status(model)}`,
      })),
      { id: "new", label: "New virtual model" },
      { id: "rules", label: "Routing rules" },
    ],
  });

  if (choice === undefined) {
    return;
  }

  if (choice === "new") {
    const id = await editVirtualModel(session, snapshot, undefined);

    return mainPage(session, id === undefined ? choice : `model:${id}`);
  }

  await (choice === "rules"
    ? rulesPage(session)
    : virtualModelPage(session, choice.slice("model:".length)));

  return mainPage(session, choice);
}

export function registerRouterCommand(
  pi: Pick<ExtensionAPI, "registerCommand">,
  host: OperationHost,
): void {
  pi.registerCommand("router", {
    description: "Manage virtual models and routing rules",
    handler: async (args, ctx) => {
      const context = host.contextFor(ctx);

      if (!ctx.hasUI) {
        const loaded = await load(context);
        const lines = Result.isFailure(loaded) ? explain(loaded.failure) : summary(loaded.success);
        process.stderr.write(`${lines.join("\n")}\n`);
      } else if (args.trim() === "") {
        await mainPage({
          screens: screensFor(ctx),
          ui: ctx.ui,
          context,
          modelsChanged: host.modelsChanged,
        });
      } else {
        ctx.ui.notify("Usage: /router", "warning");
      }
    },
  });
}
