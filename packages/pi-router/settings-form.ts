import { isDeepStrictEqual } from "node:util";
import { DynamicBorder, getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  Container,
  replaceControlCharacters,
  SettingsList,
  Spacer,
  Text,
  truncateToWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { Component, KeybindingsManager, SettingItem, TUI } from "@earendil-works/pi-tui";
import { Result } from "effect";
import type { ConfigSchema, FieldProblem, RuleConfig } from "./contract.ts";

export type Field = ConfigSchema["fields"][number];
type FieldOf<Kind extends Field["kind"]> = Extract<Field, { readonly kind: Kind }>;
export type Value = RuleConfig[string];
export type Lines = ReadonlyArray<string>;

export type Choice = {
  readonly id: string;
  readonly label: string;
  readonly value?: string;
  readonly description?: string;
};

export type Menu = {
  readonly title: string;
  readonly note?: Lines;
  readonly choices: ReadonlyArray<Choice>;
  readonly selected?: string | undefined;
  readonly search?: boolean;
};

export type Question<Answer> = {
  readonly title: string;
  readonly note: Lines;
  readonly text: string;
  readonly read: (text: string) => Result.Result<Answer, string>;
};

export type Screens = {
  readonly terminal: boolean;
  readonly choose: (menu: Menu) => Promise<string | undefined>;
  readonly ask: <Answer>(question: Question<Answer>) => Promise<Answer | undefined>;
  readonly showText: (title: string, text: string) => Promise<void>;
};

export type ModelChoices = {
  readonly language: ReadonlyArray<Choice>;
  readonly decision: ReadonlyArray<Choice>;
};

export type FormRow<State> = Choice & {
  readonly edit: (state: State) => Promise<State | undefined>;
};

export type Form<State> = {
  readonly title: string;
  readonly initial: State;
  readonly rows: (state: State) => ReadonlyArray<FormRow<State>>;
  readonly submitLabel: string;
  readonly submit: (state: State) => Promise<Lines>;
};

const SUBMIT = "submit";
const NOT_SET = "Not set";
const MIN_ROWS = 3;
const MAX_ROWS = 14;
const ROWS_AROUND_LIST = 16;
const ROWS_AROUND_TEXT = 10;

export function clean(text: string): string {
  return replaceControlCharacters(text.replaceAll("\t", "  "));
}

function cleanLines(text: string): Lines {
  return text.split(/\r?\n/u).map((line) => clean(line));
}

function paragraph(lines: Lines): string {
  return lines
    .flatMap((line) => cleanLines(line))
    .filter((line) => line !== "")
    .join("\n");
}

function framed(theme: Theme, title: string, body: ReadonlyArray<Component>): Container {
  const border = () => new DynamicBorder((text) => theme.fg("accent", text));
  const frame = new Container();
  const parts = [border(), new Text(theme.fg("accent", theme.bold(clean(title))), 1, 0), ...body];

  for (const part of [...parts, border()]) {
    frame.addChild(part);
  }

  return frame;
}

function visibleRows(tui: TUI, rowsAround: number, limit: number): number {
  return Math.max(MIN_ROWS, Math.min(limit, tui.terminal.rows - rowsAround));
}

function menuComponent(
  menu: Menu,
  tui: TUI,
  theme: Theme,
  done: (id: string | undefined) => void,
): Component {
  const items = menu.choices.map(({ id, label, value = "", description = "" }): SettingItem => {
    const currentValue = clean(value);

    return {
      id,
      label: clean(label),
      currentValue,
      values: [currentValue],
      description: clean(description),
    };
  });

  const listTheme = getSettingsListTheme();

  const list = new SettingsList(
    items,
    visibleRows(tui, ROWS_AROUND_LIST, MAX_ROWS),
    {
      ...listTheme,
      hint: (text) =>
        listTheme.hint(
          text
            .replace("to change", "to choose")
            .replace("to cancel", "to go back")
            .replace("No matching settings", "No matches"),
        ),
    },
    done,
    () => {
      done(undefined);
    },
    { enableSearch: menu.search === true },
  );

  if (menu.selected !== undefined) {
    list.selectItem(menu.selected);
  }

  const note = paragraph(menu.note ?? []);

  const frame = framed(theme, menu.title, [
    ...(note === "" ? [] : [new Text(theme.fg("muted", note), 1, 0)]),
    new Spacer(1),
    list,
  ]);

  return {
    capturesViewportInput: true,
    render: (width) => frame.render(width),
    invalidate: () => {
      frame.invalidate();
    },
    handleInput: (data) => {
      list.handleInput(data);
      tui.requestRender();
    },
  };
}

function textComponent(
  title: string,
  text: string,
  { tui, theme, keybindings }: { tui: TUI; theme: Theme; keybindings: KeybindingsManager },
  done: () => void,
): Component {
  const lines = cleanLines(text);
  let top = 0;
  let last = 0;

  const page = () => visibleRows(tui, ROWS_AROUND_TEXT, Number.POSITIVE_INFINITY);

  const steps = [
    ["tui.select.up", () => -1],
    ["tui.select.down", () => 1],
    ["tui.select.pageUp", () => -page()],
    ["tui.select.pageDown", page],
  ] as const;

  return {
    capturesViewportInput: true,
    render: (width) => {
      const wrapped = lines.flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width - 2)));
      last = Math.max(0, wrapped.length - page());
      top = Math.min(top, last);
      const shown = wrapped.slice(top, top + page());
      const position = `Lines ${top + 1}–${top + shown.length} of ${wrapped.length}`;

      const body: Component = {
        render: () => shown.map((line) => truncateToWidth(` ${line}`, width)),
        invalidate: () => undefined,
      };

      return framed(theme, title, [
        new Spacer(1),
        body,
        new Spacer(1),
        new Text(theme.fg("dim", `${position} · Arrow keys to scroll · Esc to go back`), 1, 0),
      ]).render(width);
    },
    invalidate: () => undefined,
    handleInput: (data) => {
      if (keybindings.matches(data, "tui.select.cancel")) {
        done();

        return;
      }

      const step = steps.find(([binding]) => keybindings.matches(data, binding));
      top = Math.max(0, Math.min(last, top + (step?.[1]() ?? 0)));
      tui.requestRender();
    },
  };
}

export function screensFor({ mode, ui }: Pick<ExtensionCommandContext, "mode" | "ui">): Screens {
  const terminal = mode === "tui";

  async function choose(menu: Menu): Promise<string | undefined> {
    if (terminal) {
      return ui.custom<string | undefined>((tui, theme, _keybindings, done) =>
        menuComponent(menu, tui, theme, done),
      );
    }

    const lines = menu.choices.map(({ label, value = "" }, index) =>
      clean(`${index + 1}. ${label}${value === "" ? "" : `: ${value}`}`),
    );

    const line = await ui.select(paragraph([menu.title, ...(menu.note ?? [])]), lines);

    return line === undefined ? undefined : menu.choices[lines.indexOf(line)]?.id;
  }

  async function ask<Answer>(question: Question<Answer>): Promise<Answer | undefined> {
    const title = paragraph([question.title, ...question.note]);

    async function attempt(text: string, problem: string): Promise<Answer | undefined> {
      const entered = await ui.editor(paragraph([title, problem]), text);

      if (entered === undefined) {
        return undefined;
      }

      const answer = question.read(entered.trim());

      return Result.isFailure(answer) ? attempt(entered, answer.failure) : answer.success;
    }

    return attempt(question.text, "");
  }

  return {
    terminal,
    choose,
    ask,
    showText: async (title, text) => {
      if (terminal) {
        await ui.custom<undefined>((tui, theme, keybindings, done) =>
          textComponent(title, text, { tui, theme, keybindings }, () => {
            done(undefined);
          }),
        );
      } else {
        ui.notify([clean(title), ...cleanLines(text)].join("\n"), "info");
      }
    },
  };
}

async function discards(screens: Screens): Promise<boolean> {
  const choice = await screens.choose({
    title: "Discard your changes?",
    choices: [
      { id: "keep", label: "Keep editing" },
      { id: "discard", label: "Discard changes" },
    ],
  });

  const dialogClosed = choice === undefined && !screens.terminal;

  return choice === "discard" || dialogClosed;
}

export async function runForm<State>(
  screens: Screens,
  form: Form<State>,
): Promise<State | undefined> {
  async function show(
    state: State,
    problems: Lines,
    selected: string | undefined,
  ): Promise<State | undefined> {
    const rows = form.rows(state);

    const choice = await screens.choose({
      title: form.title,
      note: problems,
      selected,
      choices: [...rows, { id: SUBMIT, label: form.submitLabel }],
    });

    if (choice === undefined) {
      return isDeepStrictEqual(state, form.initial) || (await discards(screens))
        ? undefined
        : show(state, problems, selected);
    }

    if (choice === SUBMIT) {
      const refused = await form.submit(state);

      return refused.length === 0 ? state : show(state, refused, SUBMIT);
    }

    const changed = await rows.find(({ id }) => id === choice)?.edit(state);

    return show(changed ?? state, problems, choice);
  }

  return show(form.initial, [], undefined);
}

function itemCount(count: number): string {
  return `${count} ${count === 1 ? "item" : "items"}`;
}

function isList(value: Value | undefined): value is ReadonlyArray<Value> {
  return Array.isArray(value);
}

function listOf(value: Value | undefined): ReadonlyArray<Value> {
  return isList(value) ? value : [];
}

function configOf(value: Value | undefined): RuleConfig {
  return typeof value === "object" && value !== null && !isList(value) ? value : {};
}

function plainText(value: Value | undefined): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function shownValue(field: Field, value: Value | undefined): string {
  if (value === undefined) {
    return NOT_SET;
  }

  if (field.kind === "list") {
    return itemCount(listOf(value).length);
  }

  if (field.kind === "models") {
    const models = listOf(value).map((model) => plainText(model));

    return models.length === 0 ? "None" : models.join(", ");
  }

  return (
    (field.kind === "select"
      ? field.options.find((option) => option.value === value)?.label
      : undefined) ?? plainText(value)
  );
}

function help({ description, placeholder }: Field): Lines {
  return [
    ...(description === undefined ? [] : [description]),
    ...(placeholder === undefined ? [] : [`Example: ${placeholder}`]),
  ];
}

function readNumber(text: string): Result.Result<number, string> {
  const number = Number(text);

  return text === "" || !Number.isFinite(number)
    ? Result.fail("Enter a number, such as 5 or 0.25.")
    : Result.succeed(number);
}

function readText(text: string): Result.Result<string, string> {
  return text === "" ? Result.fail("Enter some text.") : Result.succeed(text);
}

async function pickModel(
  screens: Screens,
  field: Field,
  models: ReadonlyArray<Choice>,
  selected?: string,
): Promise<string | undefined> {
  if (models.length === 0) {
    await screens.choose({
      title: field.label,
      note: ["No model is available to choose. Add a provider with /login."],
      choices: [{ id: "back", label: "Go back" }],
    });

    return undefined;
  }

  return screens.choose({
    title: field.label,
    note: help(field),
    choices: models,
    selected,
    search: true,
  });
}

export async function editChoices(
  screens: Screens,
  field: {
    readonly title: string;
    readonly note: Lines;
    readonly noun: string;
    readonly max?: number;
  },
  choices: ReadonlyArray<Choice>,
  value: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> {
  const { title, note, noun, max = Infinity } = field;
  const unused = choices.filter(({ id }) => !value.includes(id));
  const choice = await screens.choose({
    title,
    note: [...note, `Choose a ${noun} to remove it.`],
    choices: [
      ...value.map((id) => ({
        id: `remove:${id}`,
        label: choices.find((entry) => entry.id === id)?.label ?? id,
        value: "Remove",
      })),
      ...(value.length < max && unused.length > 0 ? [{ id: "add", label: `Add a ${noun}` }] : []),
      { id: "done", label: "Done" },
    ],
    selected: "add",
  });

  if (choice === undefined || choice === "done") {
    return value;
  }

  if (choice !== "add") {
    return editChoices(
      screens,
      field,
      choices,
      value.filter((id) => `remove:${id}` !== choice),
    );
  }

  const added = await screens.choose({ title, note, choices: unused, search: true });

  return editChoices(screens, field, choices, added === undefined ? value : [...value, added]);
}

function itemLimits({ minItems = 0, maxItems }: FieldOf<"list">): Lines {
  if (maxItems !== undefined) {
    return [`Needs ${minItems} to ${itemCount(maxItems)}.`];
  }

  return minItems === 0 ? [] : [`Needs at least ${itemCount(minItems)}.`];
}

async function editItem(
  screens: Screens,
  field: FieldOf<"list">,
  models: ModelChoices,
  item: RuleConfig,
  number: number,
): Promise<RuleConfig | undefined> {
  return runForm<RuleConfig>(screens, {
    title: `${field.label} ${number}`,
    initial: item,
    rows: (values) => fieldRows(screens, field.fields, models, values),
    submitLabel: "Done",
    submit: async () => [],
  });
}

async function editList(
  screens: Screens,
  field: FieldOf<"list">,
  models: ModelChoices,
  items: ReadonlyArray<RuleConfig>,
): Promise<ReadonlyArray<RuleConfig>> {
  const full = field.maxItems !== undefined && items.length >= field.maxItems;

  const choice = await screens.choose({
    title: field.label,
    note: [...help(field), ...itemLimits(field)],
    choices: [
      ...items.map((item, index) => ({
        id: String(index),
        label: `${field.label} ${index + 1}`,
        value: field.fields.map((entry) => shownValue(entry, item[entry.key])).join(" · "),
      })),
      ...(full ? [] : [{ id: "add", label: "Add an item" }]),
      { id: "done", label: "Done" },
    ],
  });

  if (choice === undefined || choice === "done") {
    return items;
  }

  if (choice === "add") {
    const added = await editItem(screens, field, models, {}, items.length + 1);

    return editList(screens, field, models, added === undefined ? items : [...items, added]);
  }

  const index = Number(choice);
  const action = await screens.choose({
    title: `${field.label} ${index + 1}`,
    choices: [
      { id: "edit", label: "Edit" },
      { id: "remove", label: "Remove" },
    ],
  });

  if (action === "remove") {
    return editList(screens, field, models, items.toSpliced(index, 1));
  }

  const edited =
    action === "edit"
      ? await editItem(screens, field, models, items[index] ?? {}, index + 1)
      : undefined;

  return editList(screens, field, models, edited === undefined ? items : items.with(index, edited));
}

async function editValue(
  screens: Screens,
  field: Field,
  models: ModelChoices,
  value: Value | undefined,
): Promise<Value | undefined> {
  const question = { title: field.label, note: help(field), text: plainText(value) };

  switch (field.kind) {
    case "model": {
      return pickModel(screens, field, models.language, question.text);
    }
    case "classifier": {
      return pickModel(screens, field, models.decision, question.text);
    }
    case "models": {
      return editChoices(
        screens,
        { title: field.label, note: help(field), noun: "model" },
        models.language,
        listOf(value).map((id) => plainText(id)),
      );
    }
    case "number": {
      return screens.ask({ ...question, read: readNumber });
    }
    case "text": {
      return screens.ask({ ...question, read: readText });
    }
    case "select": {
      return screens.choose({
        title: field.label,
        note: help(field),
        choices: field.options.map((option) => ({ id: option.value, label: option.label })),
        selected: question.text,
      });
    }
    case "list": {
      return editList(
        screens,
        field,
        models,
        listOf(value).map((item) => configOf(item)),
      );
    }
    default: {
      return field satisfies never;
    }
  }
}

export function fieldRows(
  screens: Screens,
  fields: ReadonlyArray<Field>,
  models: ModelChoices,
  current: RuleConfig,
): ReadonlyArray<FormRow<RuleConfig>> {
  return fields.map((field) => ({
    id: `field:${field.key}`,
    label: field.label,
    value: shownValue(field, current[field.key]),
    description: help(field).join(" "),
    edit: async (values) => {
      const value = await editValue(screens, field, models, values[field.key]);

      return value === undefined ? undefined : { ...values, [field.key]: value };
    },
  }));
}

export function startingValues(
  fields: ReadonlyArray<Field>,
  saved: Readonly<Record<string, Value>>,
): RuleConfig {
  return Object.fromEntries(
    fields.flatMap(({ key, kind }) => {
      const value = Object.hasOwn(saved, key) ? saved[key] : undefined;
      const empty = kind === "list" || kind === "models" ? [[key, []] as const] : [];

      return value === undefined ? empty : [[key, value] as const];
    }),
  );
}

const PROBLEM_PATH = /^(?<key>\w+)(?:\[(?<index>\d+)\])?(?:\.(?<nested>\w+))?$/u;

export function describeProblem(
  fields: ReadonlyArray<Field>,
  { field: path, message }: FieldProblem,
): string {
  const { key, index, nested } = PROBLEM_PATH.exec(path)?.groups ?? {};
  const field = fields.find((entry) => entry.key === key);

  if (field === undefined) {
    return `${path}: ${message}`;
  }

  const inner =
    field.kind === "list" ? field.fields.find((entry) => entry.key === nested) : undefined;
  const position = index === undefined ? "" : ` ${Number(index) + 1}`;

  return `${field.label}${position}${inner === undefined ? "" : `, ${inner.label}`}: ${message}`;
}
