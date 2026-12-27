import { createHash } from "node:crypto";
import { Result, Schema, SchemaIssue } from "effect";
import { ConfigSchema } from "./contract.ts";
import type { FieldProblem } from "./contract.ts";

const MAX_ITEMS = 64;
const MAX_SCHEMA_PROBLEMS = 20;

export type Catalog = {
  readonly languageModels: ReadonlySet<string>;
  readonly decisionModels: ReadonlySet<string>;
};

type ConfigField = ConfigSchema["fields"][number];
type ListField = Extract<ConfigField, { readonly kind: "list" }>;
type SelectField = Extract<ConfigField, { readonly kind: "select" }>;
export type Problems = ReadonlyArray<FieldProblem>;

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();

export const strict = { onExcessProperty: "error", errors: "all" } as const;

const decodeConfigSchema = Schema.decodeUnknownResult(ConfigSchema, strict);

export const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

export function sourceHash(source: string): string {
  return createHash("sha256").update(source).digest("hex");
}

function fieldPath(path: ReadonlyArray<PropertyKey>, root: string): string {
  const joined = path
    .map((segment) => (typeof segment === "number" ? `[${segment}]` : `.${String(segment)}`))
    .join("");

  return joined === "" ? root : joined.replace(/^\./u, "");
}

export function problemsIn(issue: SchemaIssue.Issue, root: string, skippedSegments = 0): Problems {
  return formatIssue(issue).issues.map(({ path = [], message }) => ({
    field: fieldPath(
      path
        .slice(skippedSegments)
        .map((segment) => (typeof segment === "object" ? segment.key : segment)),
      root,
    ),
    message: message === "Expected no excess property" ? "Unknown property." : message,
  }));
}

export function withinConfigSchema(problems: Problems): Problems {
  return problems.map(({ field, message }) => ({
    field: field === "config_schema" ? field : `config_schema.${field}`,
    message,
  }));
}

export function checkConfigSchema(value: unknown): Result.Result<ConfigSchema, Problems> {
  const decoded = decodeConfigSchema(value);

  if (Result.isFailure(decoded)) {
    return Result.fail(
      problemsIn(decoded.failure.issue, "config_schema").slice(0, MAX_SCHEMA_PROBLEMS),
    );
  }

  const problems = fieldListProblems(decoded.success.fields, "fields");

  return problems.length === 0
    ? Result.succeed(decoded.success)
    : Result.fail(problems.slice(0, MAX_SCHEMA_PROBLEMS));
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
