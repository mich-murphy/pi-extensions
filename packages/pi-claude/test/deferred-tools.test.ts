import process from "node:process";
import type { Tool } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { Schema } from "effect";
import { Type } from "typebox";
import { describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { createDeferredCallCapture, createDeferredPiTools } from "../sdk/deferred-tools";
import { compileToolCatalog } from "../sdk/tool-catalog";
import { deliverToolUse } from "./fixtures";
import { advertisedTools, contractOf, jsonSchemaObject } from "./mcp-server-helper";

const declaration = {
  name: "read",
  description: "Read fixture",
  parameters: Type.Object({ path: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
};

function expectedPiCall(
  tool: Tool,
  input: Parameters<typeof validateToolArguments>[1]["arguments"],
) {
  try {
    const normalized = Schema.decodeUnknownSync(Schema.JsonObject)(
      validateToolArguments(tool, {
        type: "toolCall",
        id: "corpus",
        name: tool.name,
        arguments: input,
      }),
    );

    return { name: tool.name, arguments: normalized };
  } catch {
    return { name: "pi_claude_sdk_validation_error", arguments: { error: "invalid_tool_input" } };
  }
}

describe("schema-faithful deferred tools", () => {
  test("lists the actual required input schema through the real SDK MCP transport", async () => {
    const catalog = compileToolCatalog([
      {
        ...declaration,
        parameters: Type.Object(
          {
            path: Type.String({ minLength: 1 }),
            $schema: Type.Optional(Type.String()),
          },
          { additionalProperties: false },
        ),
      },
    ]);

    await expect(advertisedTools(catalog)).resolves.toMatchObject([
      {
        name: "read",
        inputSchema: {
          type: "object",
          required: ["path"],
          properties: { path: { type: "string", minLength: 1 }, $schema: { type: "string" } },
          additionalProperties: false,
        },
      },
    ]);
  });

  test("advertises exactly the compiled schema, including additionalProperties, for every catalog shape", async () => {
    const catalog = compileToolCatalog([
      { ...declaration, name: "strict" },
      { ...declaration, name: "open", parameters: Type.Object({ path: Type.String() }) },
      {
        ...declaration,
        name: "union",
        parameters: Type.Object({ v: Type.Union([Type.Literal("x"), Type.Number()]) }),
      },
      {
        ...declaration,
        name: "degraded",
        parameters: Type.Object({ url: Type.String({ format: "uri" }) }),
      },
    ]);

    const advertised = await advertisedTools(catalog);

    expect(advertised.map(({ name }) => name)).toStrictEqual(catalog.map(({ mcpName }) => mcpName));
    expect(advertised.map(({ inputSchema }) => contractOf(inputSchema))).toStrictEqual(
      catalog.map(({ schema }) =>
        contractOf(jsonSchemaObject(z.toJSONSchema(schema, { target: "draft-7", io: "input" }))),
      ),
    );
    expect(advertised.map(({ inputSchema }) => inputSchema.additionalProperties)).toStrictEqual([
      false,
      {},
      {},
      { $ref: "#/definitions/__schema0" },
    ]);
  });

  test("maps punctuation, long and unicode names deterministically without collisions", () => {
    const names = ["read", "a.b", "a_b", "日本語", "x".repeat(100), "pi_reserved"];
    const tools = names.map((name) => ({ ...declaration, name }));
    const catalog = compileToolCatalog(tools);
    expect(catalog.map((entry) => entry.declaration.name)).toStrictEqual(names);
    expect(new Set(catalog.map((entry) => entry.sdkName)).size).toBe(names.length);
    expect(catalog.every((entry) => /^[a-zA-Z0-9_-]{1,64}$/u.test(entry.sdkName))).toBe(true);
    expect(compileToolCatalog(tools).map((entry) => entry.sdkName)).toStrictEqual(
      catalog.map((entry) => entry.sdkName),
    );
    expect(() => compileToolCatalog([declaration, declaration])).toThrow(
      "Two tools share a name, or one has none, so nothing was sent to Claude.",
    );
  });

  test.each(["secretProperty"])(
    "degrades only the tool with unsupported keyword %s to a permissive schema",
    (keyword) => {
      const catalog = compileToolCatalog([
        { ...declaration, parameters: { ...declaration.parameters, [keyword]: {} } },
        { ...declaration, name: "healthy" },
      ]);

      expect(catalog.map((entry) => entry.degraded === true)).toStrictEqual([true, false]);
      expect(catalog[0]?.schema.safeParse({ anything: [1, "x"] }).success).toBe(true);
      expect(catalog[0]?.schema.safeParse("not-an-object").success).toBe(false);
    },
  );

  test("a degraded tool's description carries its bounded declared parameters", () => {
    const parameters = { ...declaration.parameters, oneOf: [] };
    const long = { ...declaration.parameters, oneOf: [], description: "x".repeat(5000) };

    const [plain, big, healthy] = createDeferredPiTools(
      compileToolCatalog([
        { ...declaration, name: "d1", parameters },
        { ...declaration, name: "d2", parameters: long },
        { ...declaration, name: "ok" },
      ]),
    );

    expect(plain?.description).toContain(`Parameters (JSON Schema): ${JSON.stringify(parameters)}`);
    expect(big?.description).toContain("[truncated]");
    expect(big?.description.length).toBeLessThan(4500 + declaration.description.length);
    expect(healthy?.description).not.toContain("Parameters (JSON Schema)");
  });

  test("the degraded-schema diagnostic is written once per tool per process", () => {
    const writes: Array<string> = [];

    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));

      return true;
    });

    const isTty = process.stderr.isTTY;
    process.stderr.isTTY = false;

    try {
      const tool = {
        ...declaration,
        name: "dedupe_once",
        parameters: { type: "object", oneOf: [] },
      };

      compileToolCatalog([tool]);
      compileToolCatalog([tool]);
    } finally {
      process.stderr.isTTY = isTty;
      spy.mockRestore();
    }

    expect(writes.filter((line) => line.includes("dedupe_once"))).toHaveLength(1);
  });

  test.each([
    ["read", { kind: "bare_pi", attemptedToolName: "read" }],
    ["mcp__pi__untrusted_name", { kind: "unrecognized" }],
    ["mcp__other__untrusted_name", { kind: "unrecognized" }],
    ["Bash_private_suffix", { kind: "unrecognized" }],
  ])("records only trusted identity or a fixed kind for %s", async (name, rejection) => {
    const capture = createDeferredCallCapture(compileToolCatalog([declaration]));
    await deliverToolUse(capture.hook, { id: "bad", toolName: name, input: { path: "secret" } });

    expect(capture.calls).toStrictEqual([
      {
        id: "bad",
        name: "pi_claude_sdk_validation_error",
        arguments: { error: "unexpected_sdk_tool" },
        rejection,
      },
    ]);
    expect(capture.unexpectedToolCalls).toBe(1);
  });

  test("preserves literal object data instead of normalizing it as a schema (degraded, not failed)", () => {
    const [tool] = compileToolCatalog([
      {
        ...declaration,
        parameters: Type.Object({
          data: {
            const: { $schema: "literal", type: "integer", properties: { $schema: "data" } },
          },
        }),
      },
    ]);

    expect(tool?.degraded).toBe(true);
  });

  test.each([{ count: 3, mode: "a", children: [{ id: "first" }] }])(
    "Pi/SDK capture parity retains normalized bounded corpus %j",
    async (input) => {
      const tool = {
        name: "corpus",
        description: "corpus",
        parameters: Type.Object({
          count: Type.Integer({ minimum: 0 }),
          mode: Type.Union([Type.Literal("a"), Type.Literal("b")]),
          children: Type.Array(Type.Object({ id: Type.String({ minLength: 1 }) })),
          note: Type.Optional(Type.String()),
        }),
      };

      const expected = expectedPiCall(tool, input);
      const capture = createDeferredCallCapture(compileToolCatalog([tool]));
      await deliverToolUse(capture.hook, { id: "corpus", toolName: "mcp__pi__corpus", input });
      const [call] = capture.calls;
      expect(call).toMatchObject(expected);
    },
  );

  test("the fallback never executes Pi and remains a failure", async () => {
    let fallbacks = 0;

    const [tool] = createDeferredPiTools(compileToolCatalog([declaration]), () => {
      fallbacks += 1;
    });

    await expect(tool?.handler()).resolves.toMatchObject({ isError: true });
    expect(fallbacks).toBe(1);
  });
});
