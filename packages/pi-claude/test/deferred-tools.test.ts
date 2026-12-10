import process from "node:process";
import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import type { Tool } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { Schema } from "effect";
import { Type } from "typebox";
import { describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { createDeferredCallCapture, createDeferredPiTools } from "../sdk/deferred-tools";
import { compileToolCatalog } from "../sdk/tool-catalog";
import { deliverToolUse } from "./fixtures";

const declaration = {
  name: "read",
  description: "Read fixture",
  parameters: Type.Object({ path: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
};

async function deliverBatch(
  capture: ReturnType<typeof createDeferredCallCapture>,
  call: { readonly id: string; readonly toolName: string; readonly input: Schema.Json },
): Promise<void> {
  await capture.batchHook(
    {
      hook_event_name: "PostToolBatch",
      session_id: "fixture",
      transcript_path: "/dev/null",
      cwd: "/",
      tool_calls: [{ tool_use_id: call.id, tool_name: call.toolName, tool_input: call.input }],
    },
    undefined,
    { signal: new AbortController().signal },
  );
}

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

const listed = Schema.decodeUnknownSync(
  Schema.Struct({
    result: Schema.Struct({
      tools: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          inputSchema: Schema.Record(Schema.String, Schema.Json),
        }),
      ),
    }),
  }),
);

async function advertisedTools(catalog: ReturnType<typeof compileToolCatalog>) {
  const server = createSdkMcpServer({ name: "pi", tools: createDeferredPiTools(catalog) });
  const response = Promise.withResolvers<unknown>();

  const transport: Parameters<typeof server.instance.connect>[0] = {
    start: async () => undefined,
    close: async () => undefined,
    send: async (message) => {
      response.resolve(message);
    },
  };

  await server.instance.connect(transport);

  try {
    transport.onmessage?.({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });

    return listed(await response.promise).result.tools;
  } finally {
    await server.instance.close();
  }
}

const jsonObject = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));

function contractOf(schema: Readonly<Record<string, Schema.Json>>) {
  const { properties, required, additionalProperties, type } = schema;

  return { type, properties, required, additionalProperties };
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
        contractOf(jsonObject(z.toJSONSchema(schema, { target: "draft-7", io: "input" }))),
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

  test("a degraded permissive schema is safe because Pi's validateToolArguments still rejects bad input", async () => {
    const degraded = { ...declaration, parameters: { ...declaration.parameters, oneOf: [] } };
    const catalog = compileToolCatalog([degraded]);
    expect(catalog[0]?.degraded).toBe(true);
    expect(catalog[0]?.schema.safeParse({ path: 7 }).success).toBe(true);
    const capture = createDeferredCallCapture(catalog);
    await deliverToolUse(capture.hook, {
      id: "bad",
      toolName: "mcp__pi__read",
      input: { path: 7 },
    });
    expect(capture.calls).toStrictEqual([
      {
        id: "bad",
        name: "pi_claude_sdk_validation_error",
        arguments: { error: "invalid_tool_input" },
        rejection: { kind: "declared", attemptedToolName: "mcp__pi__read" },
      },
    ]);
  });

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

  test("Pi normalization is authoritative, including numeric strings and optional nulls", async () => {
    const tools = [
      {
        name: "normalize",
        description: "normalize",
        parameters: Type.Object({
          n: Type.Number(),
          s: Type.Optional(Type.String()),
          i: Type.Optional(Type.Integer()),
        }),
      },
    ];

    const capture = createDeferredCallCapture(compileToolCatalog(tools));
    await deliverToolUse(capture.hook, {
      id: "normalized",
      toolName: "mcp__pi__normalize",
      input: { n: "3", s: null, i: 2 },
    });
    expect(capture.calls).toStrictEqual([
      { id: "normalized", name: "normalize", arguments: { n: 3, i: 2 } },
    ]);
    expect(compileToolCatalog(tools)[0]?.schema.safeParse({ n: 3, i: 2.5 }).success).toBe(false);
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

  test("unhooked valid input is a lifecycle failure, not invalid input", async () => {
    const capture = createDeferredCallCapture(compileToolCatalog([declaration]));
    await deliverBatch(capture, {
      id: "unhooked",
      toolName: "mcp__pi__read",
      input: { path: "fixture" },
    });
    expect(capture.invalidGatewayCalls).toBe(0);
    expect(capture.uncapturedBatchCalls).toBe(1);
    expect(capture.calls).toStrictEqual([
      {
        id: "unhooked",
        name: "pi_claude_sdk_validation_error",
        arguments: { error: "uncaptured_tool_batch" },
        rejection: { kind: "declared", attemptedToolName: "mcp__pi__read" },
      },
    ]);
  });

  test("a bare Pi name that Claude Code could not resolve is handed to Pi as the declared tool", async () => {
    const capture = createDeferredCallCapture(compileToolCatalog([declaration]));
    await deliverBatch(capture, { id: "bare", toolName: "read", input: { path: "fixture" } });

    expect(capture.calls).toStrictEqual([
      { id: "bare", name: "read", arguments: { path: "fixture" } },
    ]);
    expect([
      capture.unexpectedToolCalls,
      capture.invalidGatewayCalls,
      capture.uncapturedBatchCalls,
      capture.sdkRejectedCalls,
    ]).toStrictEqual([0, 0, 0, 0]);
  });

  test("a bare Pi name with input that Pi rejects is corrected, not run", async () => {
    const capture = createDeferredCallCapture(compileToolCatalog([declaration]));
    await deliverBatch(capture, { id: "bare", toolName: "read", input: { path: "" } });

    expect(capture.calls).toStrictEqual([
      {
        id: "bare",
        name: "pi_claude_sdk_validation_error",
        arguments: { error: "invalid_tool_input" },
        rejection: { kind: "bare_pi", attemptedToolName: "read" },
      },
    ]);
    expect(capture.invalidGatewayCalls).toBe(1);
  });

  test("a bare name that is also a Claude Code built-in is never handed to Pi", async () => {
    const capture = createDeferredCallCapture(
      compileToolCatalog([{ ...declaration, name: "Bash" }]),
    );
    await deliverBatch(capture, { id: "builtin", toolName: "Bash", input: { path: "fixture" } });

    expect(capture.calls).toStrictEqual([
      {
        id: "builtin",
        name: "pi_claude_sdk_validation_error",
        arguments: { error: "unexpected_sdk_tool" },
        rejection: { kind: "sdk_builtin", attemptedToolName: "Bash" },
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
