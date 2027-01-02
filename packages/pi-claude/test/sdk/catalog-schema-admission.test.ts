import type { Tool } from "@earendil-works/pi-ai";
import { assert, describe, expect, test } from "vitest";
import { compileToolCatalog } from "../../sdk/tool-catalog";
import { withStderr } from "../support/diagnostics";

function compile(name: string, parameters: Tool["parameters"]) {
  const [tool] = compileToolCatalog([{ name, description: "Offline catalog probe", parameters }]);
  assert(tool);
  return tool;
}

describe("MCP schema admission", () => {
  test("keeps an explicit unit multiple but does not advertise a lossy integer conversion", async () => {
    await withStderr(async (lines) => {
      const unit = compile("unit_integer", {
        type: "object",
        properties: { count: { type: "integer", multipleOf: 1 } },
        required: ["count"],
      });
      expect(unit.degraded).toBeUndefined();
      expect(unit.schema.parse({ count: 3 })).toStrictEqual({ count: 3 });
      expect(unit.schema.safeParse({ count: 3.5 }).success).toBe(false);

      const even = compile("even_integer", {
        type: "object",
        properties: { count: { type: "integer", multipleOf: 2 } },
        required: ["count"],
      });
      expect(even.degraded).toBe(true);
      expect(lines.join("")).toMatch(/unsupported schema.*even_integer/u);
    });
  });

  test("round-trips a typed additional property and keeps its constraints", () => {
    const tool = compile("small_dictionary", {
      type: "object",
      properties: {},
      additionalProperties: { type: "number", exclusiveMaximum: 5, multipleOf: 0.5 },
    });
    expect(tool.degraded).toBeUndefined();
    expect(tool.schema.parse({ axial: 4.5, framing: 2 })).toStrictEqual({
      axial: 4.5,
      framing: 2,
    });
    expect(tool.schema.safeParse({ border: 5 }).success).toBe(false);
    expect(tool.schema.safeParse({ between: 2.25 }).success).toBe(false);
  });

  test("keeps nested array and union constraints in the advertised object", () => {
    const tool = compile("route_settings", {
      type: "object",
      properties: {
        destinations: {
          type: "array",
          items: {
            anyOf: [
              { type: "string", enum: ["local", "archive"] },
              { type: "integer", minimum: 2 },
            ],
          },
        },
        label: { type: "string", maxLength: 6, description: "A short route label" },
      },
      required: ["destinations", "label"],
    });
    expect(tool.degraded).toBeUndefined();
    expect(tool.schema.parse({ destinations: ["local", 2], label: "remote" })).toStrictEqual({
      destinations: ["local", 2],
      label: "remote",
    });
    expect(tool.schema.safeParse({ destinations: [1], label: "remote" }).success).toBe(false);
    expect(tool.schema.safeParse({ destinations: [2.5], label: "remote" }).success).toBe(false);
    expect(tool.schema.safeParse({ destinations: ["unknown"], label: "remote" }).success).toBe(
      false,
    );
    expect(tool.schema.safeParse({ destinations: ["archive"], label: "too long" }).success).toBe(
      false,
    );
  });

  test("normalizes integers inside dictionary entries without accepting fractional input", () => {
    const tool = compile("routes_by_port", {
      type: "object",
      properties: {},
      additionalProperties: { type: "integer", minimum: 1 },
    });
    expect(tool.degraded).toBeUndefined();
    expect(tool.schema.parse({ http: 80 })).toStrictEqual({ http: 80 });
    expect(tool.schema.safeParse({ http: 80.5 }).success).toBe(false);
    expect(tool.schema.safeParse({ http: 0 }).success).toBe(false);
  });

  test("does not treat the reserved prototype spelling as a model-facing property", () => {
    const properties = Object.fromEntries([
      ["path", { type: "string" }],
      ["__proto__", { type: "string" }],
    ]);
    const tool = compile("safe_field_names", {
      type: "object",
      properties,
      required: ["path"],
      additionalProperties: false,
    });
    expect(tool.degraded).toBeUndefined();
    expect(tool.schema.parse({ path: "/offline" })).toStrictEqual({ path: "/offline" });
    expect(tool.schema.safeParse({ wrong: true }).success).toBe(false);
  });

  test.each([
    ["non-array union", { type: "object", properties: { value: { anyOf: "bad" } } }],
    ["non-object properties", { type: "object", properties: [] }],
    ["scalar tool input", { type: "string" }],
    ["toplevel array tool input", { type: "array", items: { type: "string" } }],
    [
      "intersecting type array and union",
      {
        type: "object",
        properties: {
          value: { type: ["string", "null"], anyOf: [{ type: "string", minLength: 1 }] },
        },
      },
    ],
  ])("does not advertise a non-object or a lossy conversion for %s", async (label, parameters) => {
    await withStderr(async (lines) => {
      const name = `catalog_${label}`;
      const tool = compile(name, parameters);
      expect(tool.degraded).toBe(true);
      expect(lines.join("")).toContain(
        `unsupported schema, using permissive: ${JSON.stringify(name)}`,
      );
      expect(tool.schema.safeParse("a string, not an object").success).toBe(false);
      expect(tool.schema.parse({ example: "Pi still owns validation" })).toStrictEqual({
        example: "Pi still owns validation",
      });
    });
  });

  const alternateDialect = {
    type: "string",
    $schema: "https://json-schema.org/draft/2020-12/schema",
  };
  test.each([
    ["array item", { type: "array", items: alternateDialect }],
    [
      "dictionary value",
      { type: "object", properties: {}, additionalProperties: alternateDialect },
    ],
    ["union alternative", { anyOf: [{ type: "number" }, alternateDialect] }],
  ])("rejects a schema dialect change inside a %s", async (label, field) => {
    await withStderr(async () => {
      const tool = compile(`dialect_in_${label}`, { type: "object", properties: { field } });
      expect(tool.degraded).toBe(true);
    });
  });

  test.each([
    [
      "an array item with an unsupported keyword",
      { type: "array", items: { type: "string", format: "uri" } },
    ],
    ["a primitive property schema", 7],
    ["an array in place of a property schema", [{ type: "string" }]],
    ["a non-array union", { anyOf: { type: "string" } }],
    [
      "an unsupported catchall",
      { type: "object", additionalProperties: { not: { type: "string" } } },
    ],
  ] as const)("degrades a declared object with %s", async (label, field) => {
    await withStderr(async (lines) => {
      const name = `malformed_${label.replaceAll(" ", "_")}`;
      const tool = compile(name, { type: "object", properties: { field } });
      expect(tool.degraded).toBe(true);
      expect(tool.schema.parse({ field: "sample" })).toStrictEqual({ field: "sample" });
      expect(lines.join("")).toContain(name);
    });
  });
});
