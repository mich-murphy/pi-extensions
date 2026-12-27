import { Result, Schema, SchemaIssue } from "effect";
import { ConfigSchema } from "./contract.ts";
import type { FieldProblem } from "./contract.ts";

const MAX_ITEMS = 64;

export type Catalog = {
  readonly languageModels: ReadonlySet<string>;
  readonly decisionModels: ReadonlySet<string>;
};

type ConfigField = ConfigSchema["fields"][number];
type ListField = Extract<ConfigField, { readonly kind: "list" }>;
type SelectField = Extract<ConfigField, { readonly kind: "select" }>;
export type Problems = ReadonlyArray<FieldProblem>;
export type Path = ReadonlyArray<PropertyKey>;

const SCALAR_KINDS = ["model", "classifier", "number", "text", "select"];
const FIELD_KINDS = [...SCALAR_KINDS, "models", "list"];
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const PROPERTIES_OF_KIND = new Map([
  ["select", new Set<PropertyKey>(["options"])],
  ["list", new Set<PropertyKey>(["minItems", "maxItems", "fields"])],
]);

const EXCESS_PROPERTY = "Unknown property.";

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();

const decodeConfigSchema = Schema.decodeUnknownResult(ConfigSchema, {
  onExcessProperty: "error",
  errors: "all",
});

export const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

export function issuePaths(
  issue: SchemaIssue.Issue,
): ReadonlyArray<{ readonly path: Path; readonly message: string }> {
  return formatIssue(issue).issues.map(({ path, message }) => ({
    path: (path ?? []).map((segment) => (typeof segment === "object" ? segment.key : segment)),
    message: message === "Expected no excess property" ? EXCESS_PROPERTY : message,
  }));
}

export function fieldPath(path: Path, root: string): string {
  const joined = path
    .map((segment) => (typeof segment === "number" ? `[${segment}]` : `.${String(segment)}`))
    .join("");

  return joined === "" ? root : joined.replace(/^\./u, "");
}

export function checkConfigSchema(value: unknown): Result.Result<ConfigSchema, Problems> {
  const decoded = decodeConfigSchema(value);

  if (Result.isFailure(decoded)) {
    return Result.fail(shapeProblems(value, decoded.failure.issue));
  }

  const problems = fieldListProblems(decoded.success.fields, "fields");

  return problems.length === 0 ? Result.succeed(decoded.success) : Result.fail(problems);
}

function shapeProblems(value: unknown, issue: SchemaIssue.Issue): Problems {
  const issues = issuePaths(issue);
  const relevant = issues.filter(
    (entry) => !comesFromAnotherKind(value, entry.path, entry.message),
  );
  const problems = new Map<string, FieldProblem>();

  for (const { path, message } of relevant.length === 0 ? issues : relevant) {
    const field = fieldPath(path, "config_schema");
    problems.set(field, {
      field,
      message: path.at(-1) === "kind" ? `Expected one of: ${kindsAt(path).join(", ")}.` : message,
    });
  }

  return [...problems.values()];
}

function kindsAt(path: Path): ReadonlyArray<string> {
  return path.length > 3 ? SCALAR_KINDS : FIELD_KINDS;
}

function comesFromAnotherKind(value: unknown, path: Path, message: string): boolean {
  const property = path.at(-1);
  const kind = kindAt(value, path.slice(0, -1));

  if (property === undefined || kind === undefined) {
    return false;
  }

  if (property === "kind") {
    return kindsAt(path).includes(kind);
  }

  return message === EXCESS_PROPERTY && PROPERTIES_OF_KIND.get(kind)?.has(property) === true;
}

function kindAt(value: unknown, path: Path): string | undefined {
  let current = value;

  for (const segment of path) {
    if (Array.isArray(current) && typeof segment === "number") {
      current = current[segment];
    } else if (
      isRecord(current) &&
      typeof segment === "string" &&
      Object.hasOwn(current, segment)
    ) {
      current = current[segment];
    } else {
      return undefined;
    }
  }

  return isRecord(current) && typeof current.kind === "string" ? current.kind : undefined;
}

function fieldListProblems(fields: ReadonlyArray<ConfigField>, path: string): Problems {
  return [
    ...repeated(fields.map(({ key }) => key)).map((index) => ({
      field: `${path}[${index}].key`,
      message: "Another field already uses this key.",
    })),
    ...fields.flatMap((field, index) => fieldProblems(field, `${path}[${index}]`)),
  ];
}

function fieldProblems(field: ConfigField, path: string): Problems {
  return [
    ...when(RESERVED_KEYS.has(field.key), `${path}.key`, "This key is reserved."),
    ...blankLabel(field.label, path),
    ...(field.kind === "select" ? optionProblems(field, path) : []),
    ...(field.kind === "list" ? listFieldProblems(field, path) : []),
  ];
}

function optionProblems({ options }: SelectField, path: string): Problems {
  return [
    ...when(options.length === 0, `${path}.options`, "Add at least one option."),
    ...options.flatMap(({ label }, index) => blankLabel(label, `${path}.options[${index}]`)),
    ...repeated(options.map(({ value }) => value)).map((index) => ({
      field: `${path}.options[${index}].value`,
      message: "Another option already uses this value.",
    })),
  ];
}

function listFieldProblems({ minItems = 0, maxItems = 1, fields }: ListField, path: string) {
  return [
    ...when(
      minItems < 0 || minItems > MAX_ITEMS,
      `${path}.minItems`,
      `Must be between 0 and ${MAX_ITEMS}.`,
    ),
    ...when(
      maxItems < 1 || maxItems > MAX_ITEMS,
      `${path}.maxItems`,
      `Must be between 1 and ${MAX_ITEMS}.`,
    ),
    ...when(fields.length === 0, `${path}.fields`, "Add at least one field."),
    ...fieldListProblems(fields, `${path}.fields`),
  ];
}

function blankLabel(label: string, path: string): Problems {
  return when(label.trim() === "", `${path}.label`, "The label can't be blank.");
}

export function checkConfig(schema: ConfigSchema, config: unknown, catalog?: Catalog): Problems {
  return objectProblems(schema.fields, config, "", catalog);
}

function objectProblems(
  fields: ReadonlyArray<ConfigField>,
  value: unknown,
  path: string,
  catalog: Catalog | undefined,
): Problems {
  if (!isRecord(value)) {
    return [{ field: path === "" ? "config" : path, message: "Expected an object." }];
  }

  const prefix = path === "" ? "" : `${path}.`;
  const declared = new Set(fields.map(({ key }) => key));

  return [
    ...fields.flatMap((field) =>
      Object.hasOwn(value, field.key)
        ? valueProblems(field, value[field.key], `${prefix}${field.key}`, catalog)
        : [{ field: `${prefix}${field.key}`, message: "A value is required." }],
    ),
    ...Object.keys(value)
      .filter((key) => !declared.has(key))
      .map((key) => ({ field: `${prefix}${key}`, message: "The rule doesn't declare this key." })),
  ];
}

function valueProblems(
  field: ConfigField,
  value: unknown,
  path: string,
  catalog: Catalog | undefined,
): Problems {
  switch (field.kind) {
    case "model": {
      return modelProblems(value, path, catalog);
    }
    case "models": {
      return modelsProblems(value, path, catalog);
    }
    case "classifier": {
      return when(
        !isModelId(value, catalog?.decisionModels),
        path,
        catalog === undefined
          ? "Expected a decision model ID."
          : "Expected the ID of an available decision model.",
      );
    }
    case "number": {
      return when(!Number.isFinite(value), path, "Expected a number.");
    }
    case "text": {
      return when(typeof value !== "string" || value === "", path, "Expected non-empty text.");
    }
    case "select": {
      return when(
        !field.options.some((option) => option.value === value),
        path,
        `Expected one of: ${field.options.map((option) => option.value).join(", ")}.`,
      );
    }
    case "list": {
      return listProblems(field, value, path, catalog);
    }
    default: {
      return field satisfies never;
    }
  }
}

function modelProblems(value: unknown, path: string, catalog: Catalog | undefined): Problems {
  return when(
    !isModelId(value, catalog?.languageModels),
    path,
    catalog === undefined
      ? "Expected a language model ID."
      : "Expected the ID of a language model in the catalog.",
  );
}

function modelsProblems(value: unknown, path: string, catalog: Catalog | undefined): Problems {
  if (!isList(value)) {
    return [{ field: path, message: "Expected a list of language model IDs." }];
  }

  return [
    ...value.flatMap((item, index) => modelProblems(item, `${path}[${index}]`, catalog)),
    ...repeated(value).map((index) => ({
      field: `${path}[${index}]`,
      message: "This model is already in the list.",
    })),
  ];
}

function listProblems(
  field: ListField,
  value: unknown,
  path: string,
  catalog: Catalog | undefined,
): Problems {
  if (!isList(value)) {
    return [{ field: path, message: "Expected a list." }];
  }

  const { minItems = 0, maxItems = MAX_ITEMS } = field;

  return [
    ...when(value.length < minItems, path, `Expected at least ${minItems} items.`),
    ...when(value.length > maxItems, path, `Expected at most ${maxItems} items.`),
    ...value.flatMap((item, index) =>
      objectProblems(field.fields, item, `${path}[${index}]`, catalog),
    ),
  ];
}

function isList(value: unknown): value is ReadonlyArray<unknown> {
  return Array.isArray(value);
}

function isModelId(value: unknown, known: ReadonlySet<string> | undefined): boolean {
  return typeof value === "string" && (known === undefined ? value !== "" : known.has(value));
}

function repeated(values: ReadonlyArray<unknown>): ReadonlyArray<number> {
  const seen = new Set<unknown>();

  return values.flatMap((value, index) => {
    const duplicate = seen.has(value);
    seen.add(value);

    return duplicate ? [index] : [];
  });
}

function when(broken: boolean, field: string, message: string): Problems {
  return broken ? [{ field, message }] : [];
}
