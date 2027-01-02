import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { assert, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { buildAgentRequest } from "../agent-request";
import type { DeferredCall } from "../bridge";
import { createDeferredCallCapture, createDeferredPiTools } from "../sdk/deferred-tools";
import type { RunSdkQuery } from "../sdk/runner";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import { compileToolCatalog } from "../sdk/tool-catalog";
import {
  contextFixture,
  deliverToolUse,
  deliverToolUses,
  installedHook,
  requestFixture,
  resultMessage,
  sonnet,
  drain,
} from "./fixtures";
import { advertisedTools, contractOf, jsonSchemaObject } from "./mcp-server-helper";
import {
  capturedParameters,
  failureOf,
  runTurn,
  queryWith,
  expectResultFailure,
} from "./runner-fixture";
import { withStderr } from "./support/diagnostics";
import { deliverToolBatch } from "./support/sdk";

const reserved = "pi_claude_sdk_validation_error";
const probe = {
  name: "probe",
  description: "An offline probe",
  parameters: { type: "object", properties: { index: { type: "integer" } } },
};
const read = {
  name: "read",
  description: "An offline reader",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

const names = [
  ["a.b", "pi_2e7336dc8eba87ef472df568c35482abf2575dc3e5eac0c5"],
  ["a_b", "a_b"],
  ["a-b", "a-b"],
  ["日本語", "pi_77710aedc74ecfa33685e33a6c7df5cc83004da1bdcef7fb"],
  ["pi_reserved", "pi_89e6dfa8d524e1e5897026b1b08f04e9a66dcd6db1841da1"],
  ["PI_read", "PI_read"],
  ["p".repeat(55), "ppppppppppppppppppppppppppppppppppppppppppppppppppppppp"],
  ["p".repeat(56), "pi_dd6175fc1d862e5fafd58f095ef0f133f2f1f0cc537e3bdb"],
  [`pi_${"0".repeat(48)}`, "pi_eb30282d201ca90250d9dac6393c5ca61cdaadf097d76305"],
  [
    "pi_2e7336dc8eba87ef472df568c35482abf2575dc3e5eac0c5",
    "pi_39f6040cc3d9cf2e3cbd70c653bd8211e12553c922ce859f",
  ],
  ["constructor", "pi_e3c1703abf8a6b3df04dd30e184fe02bb6724f46830b5445"],
  ["__proto__", "pi_30e2af384186b57fda019524ade9f9afe48e815480b993d1"],
  ["toString", "pi_bbb522f7e532f10d2d79413a98bdec613444b049a3c98639"],
  ["é", "pi_4a99557e4033c3539de2eb65472017cad5f9557f7a0625a0"],
  ["e\u0301", "pi_bf12767b0f2a56b2190075bae8169f656e3ce8d6357d4aff"],
] as const;

function aliasView(tools: ReadonlyArray<typeof probe>) {
  return compileToolCatalog(tools).map(({ declaration, mcpName, sdkName }) => [
    declaration.name,
    mcpName,
    sdkName,
  ]);
}

describe("Claude catalog registration", () => {
  test("keeps aliases stable across catalog order and routes each to its original spelling", async () => {
    const tools = names.map(([name]) => ({ ...probe, name }));
    const before = structuredClone(tools);
    const expected = names.map(([name, alias]) => [name, alias, `mcp__pi__${alias}`]);
    expect(aliasView(tools)).toStrictEqual(expected);
    expect(aliasView(tools.toReversed())).toStrictEqual(expected.toReversed());
    expect(tools.flatMap((tool) => aliasView([tool]))).toStrictEqual(expected);
    const capture = createDeferredCallCapture(compileToolCatalog(tools));
    const inputs = names.map(([, alias], index) => ({
      id: `call-${index}`,
      toolName: `mcp__pi__${alias}`,
      input: { index },
    }));
    const originalInputs = structuredClone(inputs);
    await deliverToolUses(capture.hook, inputs);
    expect(capture.calls).toStrictEqual(
      names.map(([name], index) => ({ id: `call-${index}`, name, arguments: { index } })),
    );
    expect(capture.unexpectedToolCalls).toBe(0);
    expect(tools).toStrictEqual(before);
    expect(inputs).toStrictEqual(originalInputs);
  });

  test("registers the ordered effective catalog once without inactive or reserved tools", async () => {
    const request = buildAgentRequest(
      contextFixture({
        messages: [{ role: "user", content: "offline" }],
        tools: [
          { ...probe, name: "a.b" },
          { ...probe, name: reserved },
          read,
          { ...probe, name: "a_b" },
        ],
      }),
    );
    const factory = vi.fn<typeof createSdkMcpServer>(createSdkMcpServer);
    const query = vi.fn<RunSdkQuery>(async function* (params) {
      const hook = installedHook(params);
      await deliverToolUse(hook, {
        id: "hidden",
        toolName: "mcp__pi__catalog_hidden",
        input: { index: 2 },
      });
      await deliverToolUse(hook, {
        id: "known",
        toolName: "mcp__pi__pi_2e7336dc8eba87ef472df568c35482abf2575dc3e5eac0c5",
        input: { index: 3 },
      });
      yield resultMessage({ terminal_reason: "tool_deferred" });
    });
    const events = await runTurn(query, request, { sdkEnvironment: {}, createMcpServer: factory });
    expect(events).toStrictEqual([
      {
        type: "tool_calls",
        calls: [
          {
            id: "hidden",
            name: "pi_claude_sdk_validation_error",
            arguments: { error: "unexpected_sdk_tool" },
            rejection: { kind: "unrecognized" },
          },
          { id: "known", name: "a.b", arguments: { index: 3 } },
        ],
      },
    ]);
    expect(query).toHaveBeenCalledTimes(1);
    const options = query.mock.calls[0]?.[0].options;
    expect(request.tools.map(({ name }) => name)).toStrictEqual(["a.b", "read", "a_b"]);
    expect(request.tools).toStrictEqual([
      { ...probe, name: "a.b" },
      read,
      { ...probe, name: "a_b" },
    ]);
    expect(factory).toHaveBeenCalledExactlyOnceWith({
      name: "pi",
      version: "0.1.0",
      alwaysLoad: true,
      tools: [
        expect.objectContaining({ name: "pi_2e7336dc8eba87ef472df568c35482abf2575dc3e5eac0c5" }),
        expect.objectContaining({ name: "read" }),
        expect.objectContaining({ name: "a_b" }),
      ],
    });
    assert(options?.mcpServers !== undefined);
    expect(Object.keys(options.mcpServers)).toStrictEqual(["pi"]);
    expect(options.mcpServers.pi).toBe(factory.mock.results[0]?.value);
    expect(options?.allowedTools).toStrictEqual(["mcp__pi__*"]);
  });

  test.each([
    ["empty", []],
    ["reserved-only", [{ ...probe, name: reserved }]],
  ] as const)(
    "omits the server and tool wildcard altogether for a catalog that is %s",
    async (_label, tools) => {
      const factory = vi.fn<typeof createSdkMcpServer>(createSdkMcpServer);
      const request = buildAgentRequest(contextFixture({ messages: [], tools: [...tools] }));
      const { options } = await capturedParameters(
        request,
        sonnet,
        {},
        {
          claudeExecutable: "/offline/claude",
          sdkEnvironment: {},
          createMcpServer: factory,
          async *runSdkQuery() {
            yield resultMessage();
          },
        },
      );
      assert(options);
      expect(request.tools).toStrictEqual([]);
      expect(Object.hasOwn(options, "mcpServers")).toBe(false);
      expect(Object.hasOwn(options, "allowedTools")).toBe(false);
      expect(factory).not.toHaveBeenCalled();
    },
  );

  test.each([
    ["empty", []],
    ["nonempty", [read]],
  ] as const)(
    "disables ambient SDK tools and blocks hook failure for a catalog that is %s",
    async (_label, tools) => {
      const { options } = await capturedParameters(requestFixture({ tools }));
      assert(options);
      const {
        tools: sdkTools,
        settingSources,
        skills,
        strictMcpConfig,
        permissionMode,
        hooks,
      } = options;
      expect({
        sdkTools,
        settingSources,
        skills,
        strictMcpConfig,
        permissionMode,
        hooks,
      }).toStrictEqual({
        sdkTools: [],
        settingSources: [],
        skills: [],
        strictMcpConfig: true,
        permissionMode: "dontAsk",
        hooks: {
          PreToolUse: [{ hooks: [expect.any(Function)], onFailure: "block" }],
          PostToolBatch: [{ hooks: [expect.any(Function)], onFailure: "block" }],
        },
      });
    },
  );

  test.each([
    ["duplicate read declarations", [read, { ...read, description: "Different declaration" }]],
    ["an empty declaration name", [{ ...probe, name: "" }]],
  ] as const)("refuses %s before starting the SDK query", async (_label, tools) => {
    const query = vi.fn<RunSdkQuery>(async function* () {
      yield resultMessage();
    });
    const events = await runTurn(query, requestFixture({ tools }), { sdkEnvironment: {} });
    expect(query).not.toHaveBeenCalled();
    const error = failureOf(events);
    expect(error._tag).toBe("SdkToolContractError");
    expect(error.message).toBe(
      "Two tools share a name, or one has none, so nothing was sent to Claude.",
    );
  });
});

const schemaRead = {
  name: "read",
  description: "Read a fixture.",
  parameters: {
    type: "object",
    properties: { path: { type: "string", minLength: 1 }, $schema: { type: "string" } },
    required: ["path"],
    additionalProperties: false,
  },
};
const unsupported = {
  name: "schema.fallback",
  description: "Accept a JSON object.",
  parameters: { type: "object", secretProperty: {} },
};

const children = {
  name: "children",
  description: "Check nested records.",
  parameters: {
    type: "object",
    properties: {
      children: {
        type: "array",
        minItems: 1,
        maxItems: 2,
        items: {
          type: "object",
          properties: {
            id: {
              anyOf: [
                { type: "string", pattern: "^[a-z]+$" },
                { type: "number", exclusiveMinimum: 0, maximum: 5 },
              ],
            },
          },
          required: ["id"],
          additionalProperties: false,
        },
      },
    },
    required: ["children"],
    additionalProperties: true,
  },
};

describe("Claude tool schemas", () => {
  test("advertises strict, open, nested, union and permissive input contracts in order", async () => {
    const catalog = compileToolCatalog([schemaRead, children, unsupported]);
    expect(catalog.map(({ degraded }) => degraded)).toStrictEqual([undefined, undefined, true]);
    const listed = await advertisedTools(catalog);
    expect(listed.map(({ name, alwaysLoad }) => ({ name, alwaysLoad }))).toStrictEqual([
      { name: "read", alwaysLoad: true },
      { name: "children", alwaysLoad: true },
      { name: "pi_d2a1bd4882829dbbed45f76323009bf518bb1c2f5b51a12d", alwaysLoad: true },
    ]);
    expect(listed.map(({ inputSchema }) => contractOf(inputSchema))).toStrictEqual(
      catalog.map(({ schema }) =>
        contractOf(jsonSchemaObject(z.toJSONSchema(schema, { target: "draft-7", io: "input" }))),
      ),
    );
    expect(listed.slice(0, 2).map(({ inputSchema }) => contractOf(inputSchema))).toStrictEqual([
      {
        type: "object",
        properties: { path: { type: "string", minLength: 1 }, $schema: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
        definitions: undefined,
      },
      {
        type: "object",
        properties: {
          children: {
            type: "array",
            minItems: 1,
            maxItems: 2,
            items: {
              type: "object",
              properties: {
                id: {
                  anyOf: [
                    { type: "string", pattern: "^[a-z]+$" },
                    { type: "number", exclusiveMinimum: 0, maximum: 5 },
                  ],
                },
              },
              required: ["id"],
              additionalProperties: false,
            },
          },
        },
        required: ["children"],
        additionalProperties: {},
        definitions: undefined,
      },
    ]);
    expect(listed[2]?.inputSchema.additionalProperties).toStrictEqual({
      $ref: "#/definitions/__schema0",
    });
    expect(listed[2]?.inputSchema).toHaveProperty("definitions.__schema0.anyOf");
  });

  test("advertises const values in a tool property and in its anyOf alternatives", async () => {
    const properties = {
      mode: { type: "string", const: "preview" },
      choice: {
        anyOf: [
          { type: "boolean", const: false },
          { type: "number", const: 7 },
        ],
      },
    };
    const tool = { ...read, parameters: { type: "object", properties } };
    const { options } = await capturedParameters(requestFixture({ tools: [tool] }));
    const server = options?.mcpServers?.pi;
    assert(server?.type === "sdk");
    const [listed] = await advertisedTools(server);
    expect(listed?.name).toBe("read");
    expect(listed?.inputSchema.properties).toStrictEqual(properties);
  });

  test("advertises a type list containing integer as a union without changing the input schema", async () => {
    const parameters = {
      type: "object",
      properties: { value: { type: ["string", "integer", "null"] } },
      required: ["value"],
      additionalProperties: false,
    };
    const before = structuredClone(parameters);
    const catalog = compileToolCatalog([
      { name: "typed", description: "Choose a value.", parameters },
    ]);
    const [listed] = await advertisedTools(catalog);
    expect(listed?.name).toBe("typed");
    expect(listed?.inputSchema.properties).toStrictEqual({
      value: { anyOf: [{ type: "string" }, { type: "number", multipleOf: 1 }, { type: "null" }] },
    });
    expect(parameters).toStrictEqual(before);
  });

  test.each([
    [
      "strict",
      schemaRead,
      [{ path: "file", $schema: "a literal field" }],
      [{ path: "" }, {}, { path: "a", $schema: 1 }, { path: "a", spare: 1 }],
    ],
    [
      "open nested union",
      children,
      [{ children: [{ id: "first" }, { id: 5 }], spare: [1] }],
      [
        { children: [] },
        { children: [{ id: "a" }, { id: 1 }, { id: "b" }] },
        { children: [{}] },
        { children: [{ id: "A" }] },
        { children: [{ id: 0 }] },
        { children: [{ id: 6 }] },
        { children: [{ id: "a", spare: 1 }] },
      ],
    ],
  ] as const)(
    "accepts and refuses inputs at the boundaries of the %s schema",
    (_label, declaration, accepted, rejected) => {
      const [tool] = compileToolCatalog([declaration]);
      expect(tool?.degraded).toBeUndefined();
      expect(accepted.map((input) => tool?.schema.parse(input))).toStrictEqual(accepted);
      expect(rejected.map((input) => tool?.schema.safeParse(input).success)).toStrictEqual(
        rejected.map(() => false),
      );
    },
  );

  test.each([
    ["unknown keyword", { type: "object", secretProperty: {} }],
    ["empty exclusive union", { type: "object", oneOf: [] }],
    ["URI format", { type: "object", properties: { url: { type: "string", format: "uri" } } }],
    [
      "object constant",
      {
        type: "object",
        properties: {
          data: { const: { $schema: "literal", type: "integer", properties: { $schema: "data" } } },
        },
      },
    ],
  ] as const)(
    "degrades only the %s declaration without changing either input schema",
    (_label, parameters) => {
      const tools = [{ ...unsupported, name: `catalog-schema-${_label}`, parameters }, schemaRead];
      const before = structuredClone(tools);
      const [fallback, healthy] = compileToolCatalog(tools);
      expect(fallback?.degraded).toBe(true);
      expect(fallback?.schema.parse({ anything: [1, "x"] })).toStrictEqual({ anything: [1, "x"] });
      expect(fallback?.schema.safeParse("not an object").success).toBe(false);
      expect(healthy?.degraded).toBeUndefined();
      expect(healthy?.schema.parse({ path: "a" })).toStrictEqual({ path: "a" });
      expect(healthy?.schema.safeParse({ anything: [1, "x"] }).success).toBe(false);
      expect(tools).toStrictEqual(before);
    },
  );

  test("keeps the original mapped name and unmodified literal schema in the fallback description", () => {
    const [tool, fallback] = createDeferredPiTools(
      compileToolCatalog([
        { ...schemaRead, name: "read.file" },
        {
          ...unsupported,
          name: "literal.schema",
          parameters: {
            type: "object",
            properties: {
              data: {
                const: { $schema: "literal", type: "integer", properties: { $schema: "data" } },
              },
            },
          },
        },
      ]),
    );
    expect(tool?.description).toBe('Pi tool "read.file". Read a fixture.');
    expect(fallback?.description).toBe(
      'Pi tool "literal.schema". Accept a JSON object.\nParameters (JSON Schema): {"type":"object","properties":{"data":{"const":{"$schema":"literal","type":"integer","properties":{"$schema":"data"}}}}}',
    );
  });

  test("warns redirected stderr once for the degraded name across otherwise successful turns", async () => {
    const request = requestFixture({
      systemPrompt: "synthetic-private-prompt",
      tools: [
        {
          ...unsupported,
          name: "dedupe_once",
          parameters: { type: "object", secretProperty: "synthetic-private-schema" },
        },
        schemaRead,
      ],
    });
    await withStderr(
      async (writes) => {
        const query = queryWith(
          [{ name: "dedupe_once", arguments: { note: "synthetic-private-argument" } }],
          resultMessage({ terminal_reason: "tool_deferred" }),
        );
        const expected = [
          {
            type: "tool_calls",
            calls: [
              {
                id: "toolu_0",
                name: "dedupe_once",
                arguments: { note: "synthetic-private-argument" },
              },
            ],
          },
        ];
        await expect(runTurn(query, request, { sdkEnvironment: {} })).resolves.toStrictEqual(
          expected,
        );
        await expect(runTurn(query, request, { sdkEnvironment: {} })).resolves.toStrictEqual(
          expected,
        );
        expect(writes).toStrictEqual([
          '[claude-tool-schema] unsupported schema, using permissive: "dedupe_once"\n',
        ]);
      },
      { isTTY: false },
    );
  });

  test("does not write a degraded schema warning to a terminal", async () => {
    await withStderr(
      async (writes) => {
        const [tool] = compileToolCatalog([{ ...unsupported, name: "catalog_degraded_terminal" }]);
        expect(tool?.degraded).toBe(true);
        expect(writes).toStrictEqual([]);
      },
      { isTTY: true },
    );
  });
});

const handoffProbe = {
  name: "probe",
  description: "Offline probe",
  parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
};
const builtin = { ...handoffProbe, name: "Bash" };
const defer = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" } };
const stop = { continue: false, stopReason: "Stopped so that Pi can run the requested tools." };
const pre = { session_id: "offline", transcript_path: "/dev/null", cwd: "/" };

function batchInput(id: string, name: string, input: unknown) {
  return { tool_use_id: id, tool_name: name, tool_input: input };
}

async function batch(
  capture: ReturnType<typeof createDeferredCallCapture>,
  ...calls: ReadonlyArray<ReturnType<typeof batchInput>>
) {
  return deliverToolBatch(
    { prompt: "offline", options: { hooks: { PostToolBatch: [{ hooks: [capture.batchHook] }] } } },
    [...calls],
  );
}

function counts(capture: ReturnType<typeof createDeferredCallCapture>) {
  return {
    invalid: capture.invalidGatewayCalls,
    unexpected: capture.unexpectedToolCalls,
    uncaptured: capture.uncapturedBatchCalls,
    sdkRejected: capture.sdkRejectedCalls,
  };
}

const alias = { id: "mapped", name: "probe", arguments: { value: "first" } };
const bare = { id: "bare", name: "probe", arguments: { value: "sibling-0" } };
const badBuiltin: DeferredCall = {
  id: "bad",
  name: reserved,
  arguments: { error: "unexpected_sdk_tool" },
  rejection: { kind: "sdk_builtin", attemptedToolName: "Bash" },
};
const goodBatch = batchInput("bare", "probe", { value: "sibling-0" });
const badBatch = batchInput("bad", "Bash", { value: "synthetic-private-value" });

const integerProbe = (n: object) => ({
  ...handoffProbe,
  parameters: { type: "object", properties: { n }, required: ["n"] },
});
describe("Claude tool handoff", () => {
  test.each([
    ["valid before rejected", [goodBatch, badBatch], [alias, bare, badBuiltin]],
    ["rejected before valid", [badBatch, goodBatch], [alias, badBuiltin, bare]],
  ] as const)(
    "keeps the first call per ID and preserves mixed batch order with %s",
    async (_label, toolCalls, expected) => {
      const capture = createDeferredCallCapture(compileToolCatalog([handoffProbe, builtin]));
      expect(capture.batchStopped).toBe(false);
      await expect(
        deliverToolUse(capture.hook, {
          id: "mapped",
          toolName: "mcp__pi__probe",
          input: { value: "first" },
        }),
      ).resolves.toStrictEqual(defer);
      await expect(
        batch(
          capture,
          ...toolCalls,
          batchInput("mapped", "Bash", {}),
          batchInput("bare", "probe", { value: "later" }),
        ),
      ).resolves.toStrictEqual(stop);
      expect(capture.batchStopped).toBe(true);
      expect(capture.calls).toStrictEqual(expected);
      expect(counts(capture)).toStrictEqual({
        invalid: 0,
        unexpected: 1,
        uncaptured: 0,
        sdkRejected: 0,
      });
    },
  );

  test("ignores unrelated events and salvages a bare post-batch probe without a pre-hook", async () => {
    const capture = createDeferredCallCapture(compileToolCatalog([handoffProbe]));
    const options = { signal: new AbortController().signal };
    const unrelated = { ...pre, hook_event_name: "Stop", stop_hook_active: false } as const;
    await expect(capture.hook(unrelated, undefined, options)).resolves.toStrictEqual({});
    await expect(capture.batchHook(unrelated, undefined, options)).resolves.toStrictEqual({});
    expect(capture.calls).toStrictEqual([]);
    expect(capture.batchStopped).toBe(false);
    await expect(batch(capture, goodBatch)).resolves.toStrictEqual(stop);
    expect(capture.calls).toStrictEqual([
      { id: "bare", name: "probe", arguments: { value: "sibling-0" } },
    ]);
    expect(counts(capture)).toStrictEqual({
      invalid: 0,
      unexpected: 0,
      uncaptured: 0,
      sdkRejected: 0,
    });
  });

  const invalid = { invalid: 1, unexpected: 0, uncaptured: 0, sdkRejected: 0 };
  const unexpected = { invalid: 0, unexpected: 1, uncaptured: 0, sdkRejected: 0 };
  const uncaptured = { invalid: 0, unexpected: 0, uncaptured: 1, sdkRejected: 0 };
  const sdkRejected = { invalid: 0, unexpected: 0, uncaptured: 0, sdkRejected: 1 };
  const declared = { kind: "declared", attemptedToolName: "mcp__pi__probe" };
  const barePi = { kind: "bare_pi", attemptedToolName: "probe" };
  const unrecognized = { kind: "unrecognized" };

  test.each([
    [
      "a malformed declared alias",
      "mcp__pi__probe",
      { path: "secret" },
      "invalid_tool_input",
      declared,
      invalid,
    ],
    [
      "an exact bare Pi name",
      "probe",
      { value: "secret" },
      "unexpected_sdk_tool",
      barePi,
      unexpected,
    ],
    [
      "a stale alias",
      "mcp__pi__probe_old",
      { path: "secret" },
      "unexpected_sdk_tool",
      unrecognized,
      unexpected,
    ],
  ] as const)(
    "defers but rejects %s at the pre-hook without retaining raw input",
    async (_label, toolName, input, error, rejection, expectedCounts) => {
      const capture = createDeferredCallCapture(compileToolCatalog([handoffProbe]));
      await expect(
        deliverToolUse(capture.hook, { id: "bad", toolName, input }),
      ).resolves.toStrictEqual(defer);
      expect(capture.calls).toStrictEqual([
        { id: "bad", name: reserved, arguments: { error }, rejection },
      ]);
      expect(counts(capture)).toStrictEqual(expectedCounts);
    },
  );

  test.each([
    ["an invalid bare Pi call", "probe", { path: "secret" }, "invalid_tool_input", barePi, invalid],
    [
      "a valid unhooked alias",
      "mcp__pi__probe",
      { value: "secret" },
      "uncaptured_tool_batch",
      declared,
      uncaptured,
    ],
    [
      "an incomplete unhooked alias",
      "mcp__pi__probe",
      { path: "secret" },
      "sdk_input_rejected",
      declared,
      sdkRejected,
    ],
    [
      "a non-object unhooked alias",
      "mcp__pi__probe",
      "secret",
      "sdk_input_rejected",
      declared,
      sdkRejected,
    ],
    [
      "an unknown Pi alias",
      "mcp__pi__untrusted_name",
      { path: "secret" },
      "unexpected_sdk_tool",
      unrecognized,
      unexpected,
    ],
    [
      "an unknown namespace",
      "mcp__other__untrusted_name",
      { path: "secret" },
      "unexpected_sdk_tool",
      unrecognized,
      unexpected,
    ],
    [
      "a near-miss builtin",
      "Bash_private_suffix",
      { path: "secret" },
      "unexpected_sdk_tool",
      unrecognized,
      unexpected,
    ],
  ] as const)(
    "stops and classifies %s in the batch without retaining raw input",
    async (_label, name, input, error, rejection, expectedCounts) => {
      const capture = createDeferredCallCapture(compileToolCatalog([handoffProbe, builtin]));
      await expect(batch(capture, batchInput("bad", name, input))).resolves.toStrictEqual(stop);
      expect(capture.calls).toStrictEqual([
        { id: "bad", name: reserved, arguments: { error }, rejection },
      ]);
      expect(counts(capture)).toStrictEqual(expectedCounts);
    },
  );

  test("continues classifying after each rejection without reordering or releasing bad inputs", async () => {
    const capture = createDeferredCallCapture(compileToolCatalog([handoffProbe, builtin]));
    await deliverToolUse(capture.hook, {
      id: "mapped",
      toolName: "mcp__pi__probe",
      input: { value: "first" },
    });
    const calls = [
      batchInput("uncaptured", "mcp__pi__probe", { value: "not-released" }),
      badBatch,
      goodBatch,
      batchInput("parse-rejected", "mcp__pi__probe", "not-json"),
      batchInput("invalid", "probe", { path: "secret" }),
      batchInput("foreign", "mcp__other__untrusted_name", { path: "secret" }),
      batchInput("mapped", "Bash", {}),
    ];
    const before = structuredClone(calls);
    await expect(batch(capture, ...calls)).resolves.toStrictEqual(stop);
    expect(capture.calls).toStrictEqual([
      alias,
      {
        id: "uncaptured",
        name: reserved,
        arguments: { error: "uncaptured_tool_batch" },
        rejection: declared,
      },
      badBuiltin,
      bare,
      {
        id: "parse-rejected",
        name: reserved,
        arguments: { error: "sdk_input_rejected" },
        rejection: declared,
      },
      {
        id: "invalid",
        name: reserved,
        arguments: { error: "invalid_tool_input" },
        rejection: barePi,
      },
      {
        id: "foreign",
        name: reserved,
        arguments: { error: "unexpected_sdk_tool" },
        rejection: unrecognized,
      },
    ]);
    expect(counts(capture)).toStrictEqual({
      invalid: 1,
      unexpected: 2,
      uncaptured: 1,
      sdkRejected: 1,
    });
    expect(calls).toStrictEqual(before);
  });

  const bounded = { type: "integer", maximum: 9 };
  const invalidProbe = {
    id: "validation",
    name: reserved,
    arguments: { error: "invalid_tool_input" },
    rejection: declared,
  };

  test.each([
    ["lower integer", { n: 0 }, true, { id: "validation", name: "probe", arguments: { n: 0 } }],
    ["upper integer", { n: 9 }, true, { id: "validation", name: "probe", arguments: { n: 9 } }],
    ["numeric text", { n: "9" }, false, { id: "validation", name: "probe", arguments: { n: 9 } }],
    [
      "fractional value",
      { n: 0.5 },
      false,
      { id: "validation", name: "probe", arguments: { n: 0 } },
    ],
    ["missing required value", {}, false, invalidProbe],
    ["value above the limit", { n: 10 }, false, invalidProbe],
  ] as const)(
    "uses Pi normalization for %s on both supported and degraded transport schemas",
    async (_label, input, supportedRaw, expected) => {
      const before = structuredClone(input);
      const supported = compileToolCatalog([integerProbe(bounded)]);
      const degraded = compileToolCatalog([integerProbe({ allOf: [bounded] })]);
      expect(supported[0]?.degraded).toBeUndefined();
      expect(degraded[0]?.degraded).toBe(true);
      expect(supported[0]?.schema.safeParse(input).success).toBe(supportedRaw);
      expect(degraded[0]?.schema.safeParse(input).success).toBe(true);
      const captures = [createDeferredCallCapture(supported), createDeferredCallCapture(degraded)];
      for (const capture of captures) {
        await deliverToolUse(capture.hook, { id: "validation", toolName: "mcp__pi__probe", input });
        expect(capture.calls).toStrictEqual([expected]);
      }
      expect(input).toStrictEqual(before);
    },
  );

  test("returns Pi's nested normalized arguments without filling an absent optional field", async () => {
    const tool = {
      ...handoffProbe,
      parameters: {
        type: "object",
        properties: {
          count: { type: "integer" },
          mode: { enum: ["a", "b"] },
          children: {
            type: "array",
            items: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          },
          note: { type: "string" },
        },
        required: ["count", "mode", "children"],
      },
    };
    const input = { count: 3, mode: "a", children: [{ id: "first" }] };
    const capture = createDeferredCallCapture(compileToolCatalog([tool]));
    await deliverToolUse(capture.hook, { id: "nested", toolName: "mcp__pi__probe", input });
    const expected = { count: 3, mode: "a", children: [{ id: "first" }] };
    expect(
      validateToolArguments(tool, {
        type: "toolCall",
        id: "nested",
        name: "probe",
        arguments: input,
      }),
    ).toStrictEqual(expected);
    expect(capture.calls).toStrictEqual([{ id: "nested", name: "probe", arguments: expected }]);
    expect(input).toStrictEqual(expected);
  });

  test("notifies exactly once for each fallback handler entry", async () => {
    const notified = vi.fn<() => void>();
    const [tool] = createDeferredPiTools(compileToolCatalog([handoffProbe]), notified);
    assert(tool);
    expect(notified).not.toHaveBeenCalled();
    await tool.handler();
    expect(notified).toHaveBeenCalledTimes(1);
    await tool.handler();
    expect(notified).toHaveBeenCalledTimes(2);
  });

  const cases = [
    [
      "invalid bare input",
      batchInput("bad", "probe", { value: { private: "synthetic" } }),
      {
        id: "bad",
        name: reserved,
        arguments: { error: "invalid_tool_input" },
        rejection: barePi,
      },
    ],
    [
      "unhooked valid alias",
      batchInput("bad", "mcp__pi__probe", { value: "synthetic" }),
      {
        id: "bad",
        name: reserved,
        arguments: { error: "uncaptured_tool_batch" },
        rejection: declared,
      },
    ],
    [
      "unknown sibling",
      batchInput("bad", "mcp__other__untrusted_name", { value: "synthetic" }),
      {
        id: "bad",
        name: reserved,
        arguments: { error: "unexpected_sdk_tool" },
        rejection: unrecognized,
      },
    ],
  ] as const;

  async function mixedTurn(
    recovery: boolean,
    bad: ReturnType<typeof batchInput>,
    enterFallback?: "eof" | "throw",
  ) {
    const handlers: Array<() => Promise<void>> = [];
    const fallbackAborts: Array<boolean | undefined> = [];
    const query = vi.fn<RunSdkQuery>(async function* (params) {
      await deliverToolUse(installedHook(params), {
        id: "mapped",
        toolName: "mcp__pi__probe",
        input: { value: "first" },
      });
      await deliverToolBatch(params, [bad, goodBatch]);
      if (enterFallback !== undefined) {
        const [handler] = handlers;
        assert(handler);
        await handler();
        fallbackAborts.push(params.options?.abortController?.signal.aborted);
        if (enterFallback === "throw") {
          throw new Error("Synthetic failure after SDK fallback");
        }
        return;
      }
      yield resultMessage({ terminal_reason: "hook_stopped", stop_reason: "tool_use" });
    });
    const run = createClaudeAgentSdkRunner({
      claudeExecutable: "/offline/claude",
      sdkEnvironment: {},
      ...(recovery ? { validationRecovery: "pi-tool-loop" as const } : null),
      runSdkQuery: query,
      createMcpServer(config) {
        const [tool] = config.tools ?? [];
        assert(tool);
        handlers.push(async () => {
          await tool.handler({}, {});
        });
        return createSdkMcpServer(config);
      },
    });
    const events = await drain(run(requestFixture({ tools: [handoffProbe] }), sonnet, {}));
    expect(query).toHaveBeenCalledTimes(1);
    return { events, fallbackAborts };
  }

  test.each(cases)(
    "hands off both valid calls around %s in protected Pi mode",
    async (_label, bad, rejectedCall) => {
      const { events, fallbackAborts } = await mixedTurn(true, bad);
      expect(events).toStrictEqual([{ type: "tool_calls", calls: [alias, rejectedCall, bare] }]);
      expect(fallbackAborts).toStrictEqual([]);
    },
  );

  function expectContractFailure(events: Awaited<ReturnType<typeof mixedTurn>>["events"]) {
    const error = failureOf(events);
    expectResultFailure(error, {
      terminalReason: "tool_deferred_unavailable",
      category: "tool-contract",
    });
    expect(error.message).toBe(
      "Claude's tool call could not be passed back to Pi, so it did not run.",
    );
  }

  test.each(cases)("releases nothing around %s in default mode", async (_label, bad) => {
    const { events, fallbackAborts } = await mixedTurn(false, bad);
    expectContractFailure(events);
    expect(fallbackAborts).toStrictEqual([]);
  });

  test.each([
    ["protected", "EOF", true, "eof"],
    ["protected", "an SDK exception", true, "throw"],
    ["default", "EOF", false, "eof"],
    ["default", "an SDK exception", false, "throw"],
  ] as const)(
    "aborts and releases nothing after a fallback in %s mode followed by %s",
    async (_label, _endingLabel, recovery, ending) => {
      const { events, fallbackAborts } = await mixedTurn(recovery, cases[0][1], ending);
      expectContractFailure(events);
      expect(fallbackAborts).toStrictEqual([true]);
    },
  );
});
