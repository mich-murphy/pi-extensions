import assert from "node:assert/strict";
import type { Tool } from "@earendil-works/pi-ai";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { absurd } from "effect/Function";
import { Type } from "typebox";
import type { TProperties, TSchema } from "typebox";
import { describe, test } from "vitest";
import { z } from "zod";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { compileToolCatalog } from "../sdk/tool-catalog";
import { advertisedTools, contractOf, jsonSchemaObject } from "./mcp-server-helper";

type GeneratedSchema = {
  readonly parameters: Tool["parameters"];
  readonly strict: boolean;
  readonly hasNested: boolean;
  readonly hasUnion: boolean;
  readonly unsupported: boolean;
};

type LeafSpec = {
  readonly schema: TSchema;
  readonly hasUnion: boolean;
};

type FieldSpec = {
  readonly schema: TSchema;
  readonly hasNested: boolean;
  readonly hasUnion: boolean;
};

type ObjectSpec = {
  readonly schema: TSchema;
  readonly strict: boolean;
  readonly hasNested: boolean;
  readonly hasUnion: boolean;
};

type SchemaReach = "strict object" | "open object" | "degraded" | "nested" | "union";

const FIELD_NAMES = ["alpha", "beta", "gamma", "delta", "epsilon"] as const;
const PATTERNS = ["^[a-z]+$", "^[0-9]{1,4}$", "^[a-z0-9_-]+$"] as const;
const UNSUPPORTED_MODES = ["format", "oneOf", "customKeyword"] as const;

function drawStringSchema(tc: TestCase): TSchema {
  const variant = tc.draw(
    sampledFrom(["plain", "bounded", "pattern", "enum"] as const),
    "string variant",
  );

  switch (variant) {
    case "plain": {
      return Type.String();
    }

    case "bounded": {
      const minLength = tc.draw(integers({ minValue: 0, maxValue: 5 }), "minLength");
      const maxLength =
        minLength + tc.draw(integers({ minValue: 1, maxValue: 20 }), "maxLength delta");

      return Type.String({ minLength, maxLength });
    }

    case "pattern": {
      return Type.String({ pattern: tc.draw(sampledFrom(PATTERNS), "pattern") });
    }

    case "enum": {
      return Type.Union([Type.Literal("a"), Type.Literal("b"), Type.Literal("c")]);
    }

    default: {
      return absurd(variant);
    }
  }
}

function drawNumberSchema(tc: TestCase): TSchema {
  const isInteger = tc.draw(booleans(), "integer");
  const bounded = tc.draw(booleans(), "numeric bounds");

  if (!bounded) {
    return isInteger ? Type.Integer() : Type.Number();
  }

  const min = tc.draw(integers({ minValue: -10, maxValue: 10 }), "num min");
  const max = min + tc.draw(integers({ minValue: 1, maxValue: 20 }), "num max delta");
  const exclusive = tc.draw(booleans(), "exclusive bounds");

  if (exclusive) {
    return isInteger
      ? Type.Integer({ exclusiveMinimum: min, exclusiveMaximum: max })
      : Type.Number({ exclusiveMinimum: min, exclusiveMaximum: max });
  }

  return isInteger
    ? Type.Integer({ minimum: min, maximum: max })
    : Type.Number({ minimum: min, maximum: max });
}

function drawUnionSchema(tc: TestCase): TSchema {
  const pair = tc.draw(sampledFrom(["lit-num", "str-bool", "num-null"] as const), "union pair");

  if (pair === "lit-num") {
    return Type.Union([Type.Literal("x"), Type.Number()]);
  }

  if (pair === "str-bool") {
    return Type.Union([Type.String({ minLength: 1 }), Type.Boolean()]);
  }

  return Type.Union([Type.Number(), Type.Null()]);
}

function drawLeafSchema(tc: TestCase): LeafSpec {
  const kind = tc.draw(
    sampledFrom(["string", "number", "boolean", "union", "enum"] as const),
    "leaf kind",
  );

  switch (kind) {
    case "string": {
      return { schema: drawStringSchema(tc), hasUnion: false };
    }

    case "number": {
      return { schema: drawNumberSchema(tc), hasUnion: false };
    }

    case "boolean": {
      return { schema: Type.Boolean(), hasUnion: false };
    }

    case "union": {
      return { schema: drawUnionSchema(tc), hasUnion: true };
    }

    case "enum": {
      return { schema: Type.Enum(["fast", "balanced", "thorough"]), hasUnion: false };
    }

    default: {
      return absurd(kind);
    }
  }
}

function drawFieldSchema(tc: TestCase, depth: number): FieldSpec {
  const kinds =
    depth < 2
      ? (["leaf", "array", "nested", "union"] as const)
      : (["leaf", "array", "union"] as const);
  const kind = tc.draw(sampledFrom(kinds), "field kind");

  if (kind === "nested") {
    const inner = drawObjectSchema(tc, depth + 1);

    return { schema: inner.schema, hasNested: true, hasUnion: inner.hasUnion };
  }

  if (kind === "array") {
    const item = drawLeafSchema(tc);
    const bounded = tc.draw(booleans(), "array bounds");

    if (!bounded) {
      return { schema: Type.Array(item.schema), hasNested: false, hasUnion: item.hasUnion };
    }

    const minItems = tc.draw(integers({ minValue: 0, maxValue: 2 }), "minItems");
    const maxItems = minItems + tc.draw(integers({ minValue: 1, maxValue: 5 }), "maxItems delta");

    return {
      schema: Type.Array(item.schema, { minItems, maxItems }),
      hasNested: false,
      hasUnion: item.hasUnion,
    };
  }

  if (kind === "union") {
    const schema = Type.Union([Type.Literal("on"), Type.Integer({ minimum: 0 })]);

    return { schema, hasNested: false, hasUnion: true };
  }

  const leaf = drawLeafSchema(tc);

  return { schema: leaf.schema, hasNested: false, hasUnion: leaf.hasUnion };
}

function drawObjectSchema(tc: TestCase, depth: number): ObjectSpec {
  const fieldCount = tc.draw(
    integers({ minValue: 1, maxValue: depth === 0 ? 4 : 2 }),
    "field count",
  );
  const properties: TProperties = {};
  let hasNested = false;
  let hasUnion = false;

  for (let index = 0; index < fieldCount; index++) {
    const key = FIELD_NAMES[index];
    assert.ok(key !== undefined);
    const field = drawFieldSchema(tc, depth);
    const optional = tc.draw(booleans(), "optional field");
    properties[key] = optional ? Type.Optional(field.schema) : field.schema;
    hasNested ||= field.hasNested;
    hasUnion ||= field.hasUnion;
  }

  const strict = tc.draw(booleans(), "strict object");

  const schema = strict
    ? Type.Object(properties, { additionalProperties: false })
    : Type.Object(properties);

  return { schema, strict, hasNested, hasUnion };
}

function drawToolParameters(tc: TestCase): GeneratedSchema {
  const unsupported = tc.draw(integers({ minValue: 0, maxValue: 4 }), "unsupported roll") === 0;

  if (unsupported) {
    const mode = tc.draw(sampledFrom(UNSUPPORTED_MODES), "unsupported mode");

    if (mode === "format") {
      return {
        parameters: Type.Object({ endpoint: Type.String({ format: "uri" }) }),
        strict: false,
        hasNested: false,
        hasUnion: false,
        unsupported: true,
      };
    }

    if (mode === "oneOf") {
      return {
        parameters: Type.Object({ value: Type.String() }, { oneOf: [] }),
        strict: false,
        hasNested: false,
        hasUnion: false,
        unsupported: true,
      };
    }

    return {
      parameters: Type.Object({ value: Type.String() }, { secretProperty: {} }),
      strict: false,
      hasNested: false,
      hasUnion: false,
      unsupported: true,
    };
  }

  const object = drawObjectSchema(tc, 0);

  return {
    parameters: object.schema,
    strict: object.strict,
    hasNested: object.hasNested,
    hasUnion: object.hasUnion,
    unsupported: false,
  };
}

function assertAdvertisedEntry(
  entry: ReturnType<typeof compileToolCatalog>[number],
  listed: Awaited<ReturnType<typeof advertisedTools>>[number],
  spec: GeneratedSchema,
  hit: Hit<SchemaReach>,
): void {
  assert.equal(
    listed.alwaysLoad,
    true,
    `${entry.mcpName}: expected _meta["anthropic/alwaysLoad"] === true`,
  );

  const expectedSchema = jsonSchemaObject(
    z.toJSONSchema(entry.schema, { target: "draft-7", io: "input" }),
  );

  assert.deepEqual(
    contractOf(listed.inputSchema),
    contractOf(expectedSchema),
    `${entry.mcpName}: advertised inputSchema diverged from compiled catalog schema`,
  );

  if (entry.degraded === true) {
    hit("degraded");

    return;
  }

  if (spec.strict) {
    assert.equal(listed.inputSchema.additionalProperties, false);
    hit("strict object");
  } else {
    assert.deepEqual(listed.inputSchema.additionalProperties, {});
    hit("open object");
  }

  if (spec.hasNested) {
    hit("nested");
  }

  if (spec.hasUnion) {
    hit("union");
  }
}

async function checkMcpSchemaContractCase(tc: TestCase, hit: Hit<SchemaReach>): Promise<void> {
  const count = tc.draw(integers({ minValue: 1, maxValue: 3 }), "tool count");
  const generated: Array<GeneratedSchema> = [];
  const tools: Array<Tool> = [];

  for (let index = 0; index < count; index++) {
    const spec = drawToolParameters(tc);
    generated.push(spec);
    tools.push({
      name: `schema_tool_${String(index)}`,
      description: `Generated tool ${String(index)}`,
      parameters: spec.parameters,
    });
  }

  const catalog = compileToolCatalog(tools);
  const advertised = await advertisedTools(catalog);

  assert.deepEqual(
    advertised.map(({ name }) => name),
    catalog.map(({ mcpName }) => mcpName),
  );

  for (const [index, entry] of catalog.entries()) {
    const listed = advertised[index];
    const spec = generated[index];
    assert.ok(listed !== undefined && spec !== undefined);
    assertAdvertisedEntry(entry, listed, spec, hit);
  }
}

const PROPERTY_TIMEOUT = propertyTimeout(60_000);

describe("MCP schema contract properties", () => {
  test(
    "real SDK MCP server advertises exact compiled draft-7 schemas and alwaysLoad metadata",
    { timeout: PROPERTY_TIMEOUT },
    async () => {
      await reachRun<SchemaReach>(
        propertySettings(200),
        ["strict object", "open object", "degraded", "nested", "union"],
        checkMcpSchemaContractCase,
      );
    },
  );
});
