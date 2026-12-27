import { Result } from "effect";
import { assert, describe, expect, test } from "vitest";
import type { ConfigSchema } from "../contract.ts";
import { checkConfig, checkConfigSchema } from "../settings.ts";

const catalog = {
  languageModels: new Set(["a/fast", "b/strong"]),
  decisionModels: new Set(["jev"]),
};

const model = { key: "model", label: "Model", kind: "model" };
const option = { value: "x", label: "X" };
const select = { key: "pick", label: "Pick", kind: "select", options: [option] };
const list = { key: "routes", label: "Routes", kind: "list", fields: [model] };

const everyKind = [
  model,
  { key: "models", label: "Models", kind: "models" },
  { key: "judge", label: "Judge", kind: "classifier" },
  { key: "limit", label: "Limit", kind: "number" },
  { key: "note", label: "Note", kind: "text" },
  { ...select, options: [option, { value: "y", label: "Y" }] },
  { ...list, minItems: 1, maxItems: 2 },
];

const validConfig = {
  model: "a/fast",
  models: ["b/strong", "a/fast"],
  judge: "jev",
  limit: -1.5,
  note: " ",
  pick: "y",
  routes: [{ model: "a/fast" }],
};

function routes(length: number) {
  return { routes: Array.from({ length }, () => ({ model: "a/fast" })) };
}

function fieldsOf(value: unknown): ReadonlyArray<string> {
  const result = checkConfigSchema(value);

  return Result.isFailure(result) ? result.failure.map(({ field }) => field) : [];
}

function schemaOf(fields: ReadonlyArray<unknown>): ConfigSchema {
  const result = checkConfigSchema({ version: 1, fields });
  assert(Result.isSuccess(result));

  return result.success;
}

describe("settings schema", () => {
  test.each([
    ["no settings", []],
    ["all seven kinds", everyKind],
    ["longest description", [{ ...model, description: "x".repeat(300) }]],
    ["longest placeholder", [{ ...model, placeholder: "x".repeat(200) }]],
    ["lowest list bounds", [{ ...list, minItems: 0, maxItems: 1 }]],
    ["highest list bounds", [{ ...list, minItems: 64, maxItems: 64 }]],
    ["one key at two levels", [model, list]],
    ["repeated option labels", [{ ...select, options: [option, { value: "z", label: "X" }] }]],
  ])("accepts %s", (_name, fields) => {
    const schema = { version: 1, fields };

    expect(checkConfigSchema(schema)).toStrictEqual(Result.succeed(schema));
  });

  test.each([
    ["a repeated key", [model, model], "fields[1].key"],
    ["a repeated nested key", [{ ...list, fields: [model, model] }], "fields[0].fields[1].key"],
    ["__proto__", [{ ...model, key: "__proto__" }], "fields[0].key"],
    ["constructor", [{ ...model, key: "constructor" }], "fields[0].key"],
    ["prototype", [{ ...model, key: "prototype" }], "fields[0].key"],
    [
      "a reserved nested key",
      [{ ...list, fields: [{ ...model, key: "constructor" }] }],
      "fields[0].fields[0].key",
    ],
    ["a key that starts with a digit", [{ ...model, key: "1a" }], "fields[0].key"],
    ["a key with a hyphen", [{ ...model, key: "a-b" }], "fields[0].key"],
    ["a blank label", [{ ...model, label: " \t" }], "fields[0].label"],
    ["an empty label", [{ ...model, label: "" }], "fields[0].label"],
    [
      "a blank option label",
      [{ ...select, options: [{ value: "x", label: " " }] }],
      "fields[0].options[0].label",
    ],
    ["no options", [{ ...select, options: [] }], "fields[0].options"],
    ["missing options", [{ ...model, kind: "select" }], "fields[0].options"],
    ["a repeated option", [{ ...select, options: [option, option] }], "fields[0].options[1].value"],
    ["a list without fields", [{ ...list, fields: [] }], "fields[0].fields"],
    ["a list in a list", [{ ...list, fields: [list] }], "fields[0].fields[0]"],
    [
      "models in a list",
      [{ ...list, fields: [{ ...model, kind: "models" }] }],
      "fields[0].fields[0]",
    ],
    ["minItems -1", [{ ...list, minItems: -1 }], "fields[0].minItems"],
    ["minItems 65", [{ ...list, minItems: 65 }], "fields[0].minItems"],
    ["a fractional minItems", [{ ...list, minItems: 1.5 }], "fields[0].minItems"],
    ["maxItems 0", [{ ...list, maxItems: 0 }], "fields[0].maxItems"],
    ["maxItems 65", [{ ...list, maxItems: 65 }], "fields[0].maxItems"],
    ["a default", [{ ...model, default: "a/fast" }], "fields[0].default"],
    ["an unknown kind", [{ ...model, kind: "date" }], "fields[0]"],
    ["a long description", [{ ...model, description: "x".repeat(301) }], "fields[0].description"],
    ["a long placeholder", [{ ...model, placeholder: "x".repeat(201) }], "fields[0].placeholder"],
  ])("rejects %s", (_name, fields, field) => {
    expect(fieldsOf({ version: 1, fields })).toStrictEqual([field]);
  });

  test("rejects unknown properties, other versions and values that aren't objects", () => {
    expect(fieldsOf({ version: 1, fields: [], extra: 1 })).toStrictEqual(["extra"]);
    expect(fieldsOf({ version: 2, fields: [] })).toStrictEqual(["version"]);
    expect(fieldsOf({ version: 1 })).toStrictEqual(["fields"]);
    expect(fieldsOf(null)).toStrictEqual(["config_schema"]);
    expect(fieldsOf([])).toStrictEqual(["config_schema"]);
  });

  test("names every allowed kind for the level", () => {
    const wrong = { ...model, kind: "date" };

    expect(checkConfigSchema({ version: 1, fields: [wrong] })).toStrictEqual(
      Result.fail([
        {
          field: "fields[0]",
          message:
            "Expected an object whose kind is one of: model, classifier, number, text, select, models, list",
        },
      ]),
    );
    expect(checkConfigSchema({ version: 1, fields: [{ ...list, fields: [wrong] }] })).toStrictEqual(
      Result.fail([
        {
          field: "fields[0].fields[0]",
          message:
            "Expected an object whose kind is one of: model, classifier, number, text, select",
        },
      ]),
    );
  });

  test("reports at most 20 problems, and checks 16,000 unknown properties quickly", () => {
    const unknown = Object.fromEntries(
      Array.from({ length: 16_000 }, (_, index) => [`p${index}`, 1]),
    );
    const startedAt = performance.now();
    const fields = fieldsOf({ version: 1, fields: [{ ...model, ...unknown }] });

    expect(performance.now() - startedAt).toBeLessThan(2000);
    expect(fields).toStrictEqual(Array.from({ length: 20 }, (_, index) => `fields[0].p${index}`));
  });

  test("reports at most 20 repeated keys", () => {
    expect(fieldsOf({ version: 1, fields: Array.from({ length: 50 }, () => model) })).toHaveLength(
      20,
    );
  });
});

describe("settings values", () => {
  test.each([
    ["every kind", validConfig],
    ["an empty models list", { ...validConfig, models: [] }],
    ["the most list items", { ...validConfig, routes: [{ model: "a/fast" }, { model: "a/fast" }] }],
  ])("accepts %s", (_name, config) => {
    expect(checkConfig(schemaOf(everyKind), config, catalog)).toStrictEqual([]);
  });

  test.each([
    ["an unknown model", { model: "c/none" }, "model"],
    ["a decision model as a model", { model: "jev" }, "model"],
    ["an unknown model in models", { models: ["a/fast", "c/none"] }, "models[1]"],
    ["a repeated model", { models: ["a/fast", "a/fast"] }, "models[1]"],
    ["one model for models", { models: "a/fast" }, "models"],
    ["a language model as a classifier", { judge: "a/fast" }, "judge"],
    ["a number as text", { limit: "5" }, "limit"],
    ["an infinite number", { limit: Infinity }, "limit"],
    ["NaN", { limit: Number.NaN }, "limit"],
    ["empty text", { note: "" }, "note"],
    ["a number for text", { note: 5 }, "note"],
    ["an undeclared option", { pick: "X" }, "pick"],
    ["null", { model: null }, "model"],
    ["too few items", { routes: [] }, "routes"],
    [
      "too many items",
      { routes: Array.from({ length: 3 }, () => ({ model: "a/fast" })) },
      "routes",
    ],
    ["an object for a list", { routes: {} }, "routes"],
    ["an item that isn't an object", { routes: ["a/fast"] }, "routes[0]"],
    ["a wrong nested value", { routes: [{ model: "a/fast" }, { model: "no" }] }, "routes[1].model"],
    ["a missing nested value", { routes: [{}] }, "routes[0].model"],
    ["an undeclared nested key", { routes: [{ model: "a/fast", z: 1 }] }, "routes[0].z"],
    ["an undeclared key", { extra: 1 }, "extra"],
  ])("rejects %s", (_name, change, field) => {
    const problems = checkConfig(schemaOf(everyKind), { ...validConfig, ...change }, catalog);

    expect(problems.map((problem) => problem.field)).toStrictEqual([field]);
  });

  test("needs a value for every field and ignores inherited ones", () => {
    const schema = schemaOf([{ key: "toString", label: "Text", kind: "text" }, model]);

    expect(checkConfig(schema, {}, catalog)).toStrictEqual([
      { field: "toString", message: "A value is required." },
      { field: "model", message: "A value is required." },
    ]);
  });

  test("limits a list to 64 items when the schema sets no maximum", () => {
    const schema = schemaOf([list]);

    expect(checkConfig(schema, routes(0), catalog)).toStrictEqual([]);
    expect(checkConfig(schema, routes(64), catalog)).toStrictEqual([]);
    expect(checkConfig(schema, routes(65), catalog)).toStrictEqual([
      { field: "routes", message: "Expected at most 64 items." },
    ]);
  });

  test.each([null, [], "text", undefined])(
    "rejects settings that aren't an object: %j",
    (config) => {
      expect(checkConfig(schemaOf([]), config, catalog)).toStrictEqual([
        { field: "config", message: "Expected an object." },
      ]);
    },
  );

  test("rejects an undeclared __proto__ key from JSON", () => {
    const config: unknown = JSON.parse('{"__proto__":{"model":"a/fast"}}');

    expect(
      checkConfig(schemaOf([model]), config, catalog).map((problem) => problem.field),
    ).toStrictEqual(["model", "__proto__"]);
  });
});

describe("settings values without a catalog", () => {
  const nested = {
    ...list,
    minItems: 1,
    maxItems: 2,
    fields: [model, { key: "judge", label: "Judge", kind: "classifier" }],
  };
  const schema = schemaOf([...everyKind.slice(0, -1), nested]);
  const item = { model: "gone/model", judge: "gone-judge" };
  const config = {
    ...validConfig,
    model: "gone/model",
    models: ["gone/one", "gone/two"],
    judge: "gone-judge",
    routes: [item],
  };

  test("accepts models that are no longer available, which a catalog rejects", () => {
    expect(checkConfig(schema, config)).toStrictEqual([]);
    expect(checkConfig(schema, config, catalog).map(({ field }) => field)).toStrictEqual([
      "model",
      "models[0]",
      "models[1]",
      "judge",
      "routes[0].model",
      "routes[0].judge",
    ]);
  });

  test.each([
    ["an empty model", { model: "" }, "model"],
    ["a number as a model", { model: 5 }, "model"],
    ["an empty model in models", { models: ["gone/one", ""] }, "models[1]"],
    ["a repeated model", { models: ["gone/one", "gone/one"] }, "models[1]"],
    ["one model for models", { models: "gone/one" }, "models"],
    ["an empty classifier", { judge: "" }, "judge"],
    ["null as a classifier", { judge: null }, "judge"],
    ["a number as text", { limit: "5" }, "limit"],
    ["empty text", { note: "" }, "note"],
    ["an undeclared option", { pick: "X" }, "pick"],
    ["too few items", { routes: [] }, "routes"],
    ["too many items", { routes: [item, item, item] }, "routes"],
    ["an empty nested model", { routes: [item, { ...item, model: "" }] }, "routes[1].model"],
    ["a wrong nested classifier", { routes: [{ ...item, judge: 5 }] }, "routes[0].judge"],
    ["a missing nested value", { routes: [{ model: "gone/model" }] }, "routes[0].judge"],
    ["an undeclared nested key", { routes: [{ ...item, z: 1 }] }, "routes[0].z"],
    ["an undeclared key", { extra: 1 }, "extra"],
  ])("still rejects %s", (_name, change, field) => {
    const problems = checkConfig(schema, { ...config, ...change });

    expect(problems.map((problem) => problem.field)).toStrictEqual([field]);
  });

  test("still needs a value for every field", () => {
    expect(checkConfig(schema, {}).map(({ field }) => field)).toStrictEqual(
      schema.fields.map(({ key }) => key),
    );
  });

  test("doesn't mention a catalog in its messages", () => {
    expect(checkConfig(schema, { ...config, model: "", judge: "" })).toStrictEqual([
      { field: "model", message: "Expected a language model ID." },
      { field: "judge", message: "Expected a decision model ID." },
    ]);
  });
});
