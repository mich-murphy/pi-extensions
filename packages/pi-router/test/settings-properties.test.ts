import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, composite, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Result } from "effect";
import type { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import {
  assertHegel,
  propertySettings,
  propertyTimeout,
} from "../../../test-support/hegel-settings.ts";
import type { ConfigSchema } from "../contract.ts";
import { checkConfig, checkConfigSchema } from "../settings.ts";

type Json = typeof Schema.Json.Type;
type Field = ConfigSchema["fields"][number];
type Path = ReadonlyArray<string | number>;

type Mutation = {
  readonly name: string;
  readonly path: Path;
  readonly value: Json | undefined;
  readonly field: string;
};

const LANGUAGE_MODELS = ["a/fast", "b/strong", "c/long"];
const DECISION_MODELS = ["jev", "judge"];
const catalog = {
  languageModels: new Set(LANGUAGE_MODELS),
  decisionModels: new Set(DECISION_MODELS),
};

const KEYS = ["a", "B2", "c_d", "toString", "hasOwnProperty", "Z9"];
const SCALAR_KINDS = ["model", "classifier", "number", "text", "select"] as const;
const FIELD_KINDS = [...SCALAR_KINDS, "models", "list"] as const;

const optionValues = arrays(sampledFrom(["x", "y", " ", "5"]), {
  minSize: 1,
  maxSize: 3,
  unique: true,
});

function baseField(tc: TestCase, key: string) {
  return {
    key,
    label: tc.draw(sampledFrom(["Label", " x ", "é"]), "label"),
    ...(tc.draw(booleans(), "described") ? { description: "About", placeholder: "Hint" } : null),
  };
}

function scalarField(tc: TestCase, key: string) {
  const kind = tc.draw(sampledFrom(SCALAR_KINDS), "scalar kind");
  const base = baseField(tc, key);

  return kind === "select"
    ? {
        ...base,
        kind,
        options: tc.draw(optionValues, "options").map((value) => ({ value, label: "Option" })),
      }
    : { ...base, kind };
}

function anyField(tc: TestCase, key: string): Field {
  const kind = tc.draw(sampledFrom(FIELD_KINDS), "kind");

  if (kind === "models") {
    return { ...baseField(tc, key), kind };
  }

  if (kind !== "list") {
    return scalarField(tc, key);
  }

  const minItems = tc.draw(integers({ minValue: 0, maxValue: 3 }), "min");
  const bounded = tc.draw(booleans(), "bounded");

  return {
    ...baseField(tc, key),
    kind,
    ...(bounded
      ? {
          minItems,
          maxItems: Math.max(1, minItems) + tc.draw(integers({ minValue: 0, maxValue: 2 })),
        }
      : null),
    fields: tc
      .draw(arrays(sampledFrom(KEYS), { minSize: 1, maxSize: 3, unique: true }), "nested keys")
      .map((nested) => scalarField(tc, nested)),
  };
}

const schemas = composite((tc): ConfigSchema => ({
  version: 1,
  fields: tc
    .draw(arrays(sampledFrom(KEYS), { maxSize: 5, unique: true }), "keys")
    .map((key) => anyField(tc, key)),
}));

function validValue(tc: TestCase, field: Field): Json {
  switch (field.kind) {
    case "model": {
      return tc.draw(sampledFrom(LANGUAGE_MODELS));
    }
    case "classifier": {
      return tc.draw(sampledFrom(DECISION_MODELS));
    }
    case "number": {
      return tc.draw(sampledFrom([0, -1, 2.5, 1e300]));
    }
    case "text": {
      return tc.draw(sampledFrom([" ", "text", "5"]));
    }
    case "select": {
      return tc.draw(sampledFrom(field.options.map((option) => option.value)));
    }
    case "models": {
      return tc.draw(arrays(sampledFrom(LANGUAGE_MODELS), { maxSize: 3, unique: true }));
    }
    case "list": {
      const { minItems = 0, maxItems = 64 } = field;
      const length = tc.draw(
        integers({ minValue: minItems, maxValue: Math.min(maxItems, minItems + 2) }),
      );

      return Array.from({ length }, () => validConfig(tc, field.fields));
    }
    default: {
      return field satisfies never;
    }
  }
}

function validConfig(tc: TestCase, fields: ReadonlyArray<Field>): Record<string, Json> {
  return Object.fromEntries(fields.map((field) => [field.key, validValue(tc, field)]));
}

function isList(value: Json): value is ReadonlyArray<Json> {
  return Array.isArray(value);
}

function edited(value: Json, path: Path, next: Json | undefined): Json {
  const [head, ...rest] = path;

  if (head === undefined) {
    return next ?? null;
  }

  if (isList(value)) {
    return value.map((item, index) => (index === head ? edited(item, rest, next) : item));
  }

  assert(typeof value === "object" && value !== null);
  const entries = new Map(Object.entries(value));
  const key = String(head);

  if (rest.length === 0 && next === undefined) {
    entries.delete(key);
  } else {
    entries.set(key, edited(entries.get(key) ?? null, rest, next));
  }

  return Object.fromEntries(entries);
}

function named(path: Path): string {
  return path
    .map((part) => (typeof part === "number" ? `[${part}]` : `.${part}`))
    .join("")
    .slice(1);
}

function mutation(
  name: string,
  path: Path,
  value: Json | undefined,
  field = named(path),
): Mutation {
  return { name, path, value, field };
}

function fieldListMutations(fields: ReadonlyArray<Field>, path: Path): Array<Mutation> {
  const [first] = fields;
  const repeated =
    first === undefined
      ? []
      : [
          mutation(
            "repeated key",
            path,
            [...fields, first],
            `${named(path)}[${fields.length}].key`,
          ),
        ];

  return [
    ...repeated,
    ...fields.flatMap((field, index) => fieldMutations(field, [...path, index])),
  ];
}

function fieldMutations(field: Field, path: Path): Array<Mutation> {
  const at = (name: string, property: string, ...values: ReadonlyArray<Json | undefined>) =>
    values.map((value) => mutation(name, [...path, property], value));
  const badKinds = (name: string, ...values: ReadonlyArray<Json | undefined>) =>
    values.map((value) => mutation(name, [...path, "kind"], value, named(path)));

  return [
    ...at("bad key", "key", "9a", "", "a-b", "é", 5, undefined),
    ...at("reserved key", "key", "__proto__", "constructor", "prototype"),
    ...at("blank label", "label", "", " \t", undefined),
    ...at("bad help text", "description", "", "x".repeat(301)),
    ...at("bad help text", "placeholder", "", "x".repeat(201)),
    ...badKinds("bad kind", "date", undefined),
    ...at("unknown property", "default", "x"),
    ...(path.length > 2 ? badKinds("nested list", "list", "models") : []),
    ...(field.kind === "select"
      ? optionMutations(field, path)
      : at("unknown property", "options", [])),
    ...(field.kind === "list"
      ? [
          ...at("list bounds", "minItems", -1, 65, 1.5, "1"),
          ...at("list bounds", "maxItems", 0, 65, 1.5, "1"),
          ...at("empty list fields", "fields", []),
          ...fieldListMutations(field.fields, [...path, "fields"]),
        ]
      : at("unknown property", "minItems", 1)),
  ];
}

function optionMutations(
  { options }: Extract<Field, { readonly kind: "select" }>,
  path: Path,
): Array<Mutation> {
  const all = [...path, "options"];
  const [first] = options;
  assert(first !== undefined);

  return [
    mutation("no options", all, []),
    mutation("repeated option", all, [...options, first], `${named(all)}[${options.length}].value`),
    mutation("blank option", [...all, 0, "label"], " "),
    mutation("blank option", [...all, 0, "value"], ""),
    mutation("unknown property", [...all, 0, "extra"], 1),
  ];
}

function schemaMutations(schema: ConfigSchema): Array<Mutation> {
  return [
    mutation("other version", ["version"], 2),
    mutation("unknown property", ["extra"], 1),
    mutation("no fields", ["fields"], undefined),
    ...fieldListMutations(schema.fields, ["fields"]),
  ];
}

const WRONG_VALUES = {
  model: ["absent", "jev", "", 5, null],
  classifier: ["absent", "a/fast", "", 5, null],
  number: ["5", null, true],
  text: ["", 5, null],
  select: ["Option", 5, null],
  models: ["a/fast", {}, null],
  list: ["a/fast", {}, null],
} satisfies Record<Field["kind"], ReadonlyArray<Json>>;

function objectMutations(fields: ReadonlyArray<Field>, config: Json, path: Path): Array<Mutation> {
  assert(typeof config === "object" && config !== null && !isList(config));

  return [
    mutation("undeclared key", [...path, "undeclared"], 1),
    mutation("undeclared key", [...path, "__proto__"], 1),
    mutation("not an object", path, [], path.length === 0 ? "config" : named(path)),
    ...fields.flatMap((field) => {
      const value = config[field.key];
      assert(value !== undefined);

      return valueMutations(field, value, [...path, field.key]);
    }),
  ];
}

function valueMutations(field: Field, value: Json, path: Path): Array<Mutation> {
  const common = [
    mutation("missing value", path, undefined),
    ...WRONG_VALUES[field.kind].map((wrong) => mutation(`wrong ${field.kind}`, path, wrong)),
  ];

  if (!isList(value)) {
    return common;
  }

  const added = `${named(path)}[${value.length}]`;
  const [first] = value;

  if (field.kind === "models") {
    return [
      ...common,
      mutation("unknown list model", path, [...value, "absent"], added),
      ...(first === undefined ? [] : [mutation("repeated model", path, [...value, first], added)]),
    ];
  }

  assert(field.kind === "list");
  const { minItems = 0, maxItems = 64 } = field;

  return [
    ...common,
    ...(minItems > 0 ? [mutation("too few items", path, value.slice(0, minItems - 1))] : []),
    ...(first === undefined
      ? []
      : [
          mutation(
            "too many items",
            path,
            Array.from({ length: maxItems + 1 }, () => first),
          ),
        ]),
    ...value.flatMap((item, index) => objectMutations(field.fields, item, [...path, index])),
  ];
}

const SCHEMA_LABELS = [
  "other version",
  "unknown property",
  "no fields",
  "repeated key",
  "bad key",
  "reserved key",
  "blank label",
  "bad help text",
  "bad kind",
  "nested list",
  "no options",
  "repeated option",
  "blank option",
  "list bounds",
  "empty list fields",
];

const CONFIG_LABELS = [
  "undeclared key",
  "not an object",
  "missing value",
  "unknown list model",
  "repeated model",
  "too few items",
  "too many items",
  ...FIELD_KINDS.map((kind) => `wrong ${kind}`),
];

function drawMutation(tc: TestCase, mutations: ReadonlyArray<Mutation>): Mutation {
  const names = [...new Set(mutations.map(({ name }) => name))];
  const name = tc.draw(sampledFrom(names), "mutation");

  return tc.draw(sampledFrom(mutations.filter((entry) => entry.name === name)), "detail");
}

function problemFields(
  schema: ConfigSchema,
  config: Json,
  known?: Parameters<typeof checkConfig>[2],
): ReadonlyArray<string> {
  return [...new Set(checkConfig(schema, config, known).map(({ field }) => field))];
}

function fieldsWithoutCatalog({ name, value, field }: Mutation): ReadonlyArray<string> {
  const unknownId =
    name === "unknown list model" ||
    (["wrong model", "wrong classifier"].includes(name) &&
      typeof value === "string" &&
      value !== "");

  return unknownId ? [] : [field];
}

describe("settings properties", () => {
  test(
    "generated schemas and matching settings are accepted unchanged",
    () => {
      assertHegel(propertySettings(), (tc) => {
        const schema = tc.draw(schemas, "schema");
        const config = validConfig(tc, schema.fields);

        assert.deepEqual(checkConfigSchema(schema), Result.succeed(schema));
        assert.deepEqual(checkConfig(schema, config, catalog), []);
        assert.deepEqual(checkConfig(schema, config), []);
      });
    },
    propertyTimeout(30_000),
  );

  test(
    "any single mutation of a valid schema is rejected at the mutated field",
    async () => {
      const hits = await reachRun(propertySettings(600), SCHEMA_LABELS, (tc, hit) => {
        const schema = tc.draw(schemas, "schema");
        const change = drawMutation(tc, schemaMutations(schema));
        const result = checkConfigSchema(edited(schema, change.path, change.value));
        hit(change.name);

        assert(Result.isFailure(result), `accepted ${change.name} at ${change.field}`);
        assert.ok(
          result.failure.some(({ field }) => field === change.field),
          `${change.name}: expected ${change.field}, got ${JSON.stringify(result.failure)}`,
        );
      });

      expect(hits.size).toBe(SCHEMA_LABELS.length);
    },
    propertyTimeout(60_000, 600),
  );

  test(
    "any single mutation of valid settings is rejected at the mutated field, except unknown model IDs without a catalog",
    async () => {
      const hits = await reachRun(propertySettings(600), CONFIG_LABELS, (tc, hit) => {
        const schema = tc.draw(schemas, "schema");
        const config = validConfig(tc, schema.fields);
        const change = drawMutation(tc, objectMutations(schema.fields, config, []));
        const next = edited(config, change.path, change.value);
        hit(change.name);

        assert.deepEqual(problemFields(schema, next, catalog), [change.field], change.name);
        assert.deepEqual(problemFields(schema, next), fieldsWithoutCatalog(change), change.name);
      });

      expect(hits.size).toBe(CONFIG_LABELS.length);
    },
    propertyTimeout(60_000, 600),
  );
});
