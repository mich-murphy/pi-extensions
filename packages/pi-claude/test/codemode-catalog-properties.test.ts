import assert from "node:assert/strict";
import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import type { Tool, TranscriptContext } from "@earendil-works/pi-ai";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, oneOf, sampledFrom, text } from "@hegeldev/hegel/generators";
import { Type } from "typebox";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import type { AgentRequest } from "../agent-request";
import { createAgentSdkStream } from "../bridge";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { RunSdkQuery } from "../sdk/runner";
import { compileToolCatalog, sdkToolName } from "../sdk/tool-catalog";
import { VALIDATION_ERROR_TOOL } from "../validation-recovery";
import {
  contextFixture,
  deliverToolUse,
  installedHook,
  resultMessage,
  sonnet,
  streamEvent,
} from "./fixtures";

type Exposure = "direct" | "model-only";
type CodemodeMode = "on" | "only";

type GeneratedTool = {
  readonly name: string;
  readonly exposure: Exposure;
  readonly active: boolean;
};

type CodemodeReach =
  | "mode only hides active direct"
  | "mode only keeps model-only"
  | "mode on keeps direct"
  | "no codemode keeps direct"
  | "hashed tool name"
  | "hidden direct rejected"
  | "nonempty catalog"
  | "empty transcript catalog"
  | "sentinel-only transcript catalog";

const TOOL_PARAMETERS = Type.Object({ value: Type.Optional(Type.String()) });
const SPECIAL_NAMES = [
  "read",
  "bash",
  "direct_probe",
  "model_only_probe",
  "a.b",
  "ns:tool",
  "tool/sub",
  "日本語ツール",
  "café-tool",
  "pi_reserved",
  "x".repeat(56),
  "y".repeat(90),
];

const RESERVED_NAMES = new Set(["codemode", VALIDATION_ERROR_TOOL]);

function drawToolName(tc: TestCase, index: number): string {
  const base = tc.draw(
    oneOf(
      sampledFrom(SPECIAL_NAMES),
      text({ minSize: 1, maxSize: 20 }).map((raw) => raw.replaceAll("\0", "") || `t${index}`),
      integers({ minValue: 56, maxValue: 80 }).map((length) => `t${index}_${"z".repeat(length)}`),
    ),
    "tool name",
  );

  return RESERVED_NAMES.has(base) || base in Object.prototype ? `${base}_${index}` : base;
}

function drawToolSet(tc: TestCase) {
  const count = tc.draw(integers({ minValue: 1, maxValue: 7 }), "tool count");
  const seen = new Set<string>();
  const tools: Array<GeneratedTool> = [];

  for (let index = 0; index < count; index++) {
    const candidate = drawToolName(tc, index);
    const name = seen.has(candidate) ? `${candidate}_${index}` : candidate;
    seen.add(name);
    tools.push({
      name,
      exposure: tc.draw(sampledFrom(["direct", "model-only"] as const), "tool exposure"),
      active: tc.draw(booleans(), "tool active"),
    });
  }

  return {
    tools,
    codemodeActive: tc.draw(booleans(), "codemode active"),
    mode: tc.draw(sampledFrom(["on", "only"] as const), "codemode mode"),
    includeValidationErrorTool: tc.draw(booleans(), "include validation error tool"),
  };
}

function modelExpectedDeclared(
  tools: ReadonlyArray<GeneratedTool>,
  codemodeActive: boolean,
  mode: CodemodeMode,
) {
  const declared: Array<string> = [];
  const hiddenDirect: Array<string> = [];

  if (codemodeActive) {
    declared.push("codemode");
  }

  for (const tool of tools) {
    if (!tool.active) {
      continue;
    }

    if (mode === "only" && codemodeActive && tool.exposure === "direct") {
      hiddenDirect.push(tool.name);
    } else {
      declared.push(tool.name);
    }
  }

  return { declared, hiddenDirect };
}

function toPiTool(name: string): Tool {
  return { name, description: `Tool ${name}`, parameters: TOOL_PARAMETERS };
}

function makeTranscriptContext(
  declaredNames: ReadonlyArray<string>,
  includeValidationTool: boolean,
): TranscriptContext {
  const tools = [
    ...declaredNames.map((name) => toPiTool(name)),
    ...(includeValidationTool ? [toPiTool(VALIDATION_ERROR_TOOL)] : []),
  ];

  return contextFixture({
    systemPrompt: "System prompt",
    messages: [{ role: "user", content: "Run tools" }],
    tools,
  });
}

async function runBridgeTurn(
  context: TranscriptContext,
  probeSdkCalls: ReadonlyArray<{ readonly id: string; readonly sdkName: string }>,
) {
  let capturedRequest: AgentRequest | undefined;
  let queryOptions: Parameters<RunSdkQuery>[0]["options"];
  const servers: Array<{
    config: Parameters<typeof createSdkMcpServer>[0];
    server: ReturnType<typeof createSdkMcpServer>;
  }> = [];

  const runner = createClaudeAgentSdkRunner({
    claudeExecutable: "/usr/bin/claude",
    validationRecovery: "pi-tool-loop",
    createMcpServer: (config) => {
      const server = createSdkMcpServer(config);
      servers.push({ config, server });

      return server;
    },
    async *runSdkQuery(params) {
      queryOptions = params.options;
      yield streamEvent({
        type: "message_start",
        message: { id: "codemode-prop", usage: { input_tokens: 1 } },
      });

      const hook = installedHook(params);

      for (const probe of probeSdkCalls) {
        await deliverToolUse(hook, { id: probe.id, toolName: probe.sdkName, input: {} });
      }

      yield resultMessage(probeSdkCalls.length > 0 ? { terminal_reason: "tool_deferred" } : {});
    },
  });

  const stream = createAgentSdkStream({
    model: sonnet,
    context,
    options: undefined,
    run: (request, model, options) => {
      capturedRequest = request;

      return runner(request, model, options);
    },
  });

  const finalMessage = await stream.result();

  return { capturedRequest, queryOptions, servers, finalMessage };
}

function assertCatalogWiring(turn: Awaited<ReturnType<typeof runBridgeTurn>>, hasTools: boolean) {
  const { queryOptions: options, servers } = turn;
  assert.ok(options !== undefined, "SDK query did not open");
  assert.deepEqual(options.tools, []);
  assert.deepEqual(options.settingSources, []);
  assert.deepEqual(options.skills, []);
  assert.equal(options.strictMcpConfig, true);
  assert.equal(options.permissionMode, "dontAsk");
  assert.deepEqual(
    options.hooks?.PreToolUse?.map((matcher) => matcher.onFailure),
    ["block"],
  );
  assert.deepEqual(
    options.hooks?.PostToolBatch?.map((matcher) => matcher.onFailure),
    ["block"],
  );

  if (!hasTools) {
    assert.equal(servers.length, 0, "empty catalog must not create an MCP server");
    assert.ok(!Object.hasOwn(options, "mcpServers"));
    assert.ok(!Object.hasOwn(options, "allowedTools"));

    return [];
  }

  assert.equal(servers.length, 1);
  const [created] = servers;
  assert.ok(created !== undefined);
  assert.equal(created.config.name, "pi");
  assert.equal(created.config.alwaysLoad, true);
  assert.ok(Object.hasOwn(options, "mcpServers"));
  assert.deepEqual(Object.keys(options.mcpServers ?? {}), ["pi"]);
  assert.equal(Object.values(options.mcpServers ?? {})[0], created.server);
  assert.ok(Object.hasOwn(options, "allowedTools"));
  assert.deepEqual(options.allowedTools, ["mcp__pi__*"]);

  return (created.config.tools ?? []).map(({ name }) => name);
}

function assertCatalogMatchesRequest(
  request: AgentRequest,
  declared: ReadonlyArray<string>,
  hiddenDirect: ReadonlyArray<string>,
  catalog: ReturnType<typeof compileToolCatalog>,
  registeredMcpNames: ReadonlyArray<string>,
): void {
  const requestToolNames = request.tools.map((tool) => tool.name);
  assert.deepEqual(requestToolNames, declared);
  assert.ok(!requestToolNames.includes(VALIDATION_ERROR_TOOL));

  assert.deepEqual(
    registeredMcpNames,
    catalog.map((entry) => entry.mcpName),
  );
  assert.equal(new Set(registeredMcpNames).size, declared.length);

  const registeredSdkNames = new Set(registeredMcpNames.map((name) => `mcp__pi__${name}`));
  assert.equal(registeredSdkNames.size, declared.length);

  for (const entry of catalog) {
    assert.ok(registeredSdkNames.has(entry.sdkName), entry.sdkName);
    assert.equal(entry.sdkName, sdkToolName(entry.declaration.name));
  }

  for (const hiddenName of hiddenDirect) {
    assert.ok(!requestToolNames.includes(hiddenName), hiddenName);
    assert.ok(!registeredSdkNames.has(sdkToolName(hiddenName)), hiddenName);
  }
}

type ReachFacts = {
  readonly mode: CodemodeMode;
  readonly codemodeActive: boolean;
  readonly hiddenDirect: number;
  readonly activeDirect: boolean;
  readonly activeModelOnly: boolean;
  readonly hashed: boolean;
};

const CODEMODE_REACH: ReadonlyArray<readonly [CodemodeReach, (facts: ReachFacts) => boolean]> = [
  [
    "mode only hides active direct",
    (f) => f.mode === "only" && f.codemodeActive && f.hiddenDirect > 0,
  ],
  ["mode only keeps model-only", (f) => f.mode === "only" && f.codemodeActive && f.activeModelOnly],
  ["mode on keeps direct", (f) => f.mode === "on" && f.codemodeActive && f.activeDirect],
  ["no codemode keeps direct", (f) => !f.codemodeActive && f.activeDirect],
  ["hashed tool name", (f) => f.hashed],
];

function recordCodemodeReach(
  tools: ReadonlyArray<GeneratedTool>,
  codemodeActive: boolean,
  mode: CodemodeMode,
  hiddenDirect: ReadonlyArray<string>,
  catalog: ReturnType<typeof compileToolCatalog>,
  hit: Hit<CodemodeReach>,
): void {
  const facts: ReachFacts = {
    mode,
    codemodeActive,
    hiddenDirect: hiddenDirect.length,
    activeDirect: tools.some((tool) => tool.active && tool.exposure === "direct"),
    activeModelOnly: tools.some((tool) => tool.active && tool.exposure === "model-only"),
    hashed: catalog.some((entry) => entry.mcpName !== entry.declaration.name),
  };

  for (const [label, reached] of CODEMODE_REACH) {
    if (reached(facts)) {
      hit(label);
    }
  }
}

async function checkCodemodeCatalogCase(tc: TestCase, hit: Hit<CodemodeReach>): Promise<void> {
  const { tools, codemodeActive, mode, includeValidationErrorTool } = drawToolSet(tc);
  const { declared, hiddenDirect } = modelExpectedDeclared(tools, codemodeActive, mode);
  const catalog = compileToolCatalog(declared.map((name) => toPiTool(name)));

  const probes = [
    ...catalog.map(({ sdkName }, index) => ({ id: `declared-${index}`, sdkName })),
    ...hiddenDirect.map((name, index) => ({ id: `hidden-${index}`, sdkName: sdkToolName(name) })),
  ];

  const turn = await runBridgeTurn(
    makeTranscriptContext(declared, includeValidationErrorTool),
    probes,
  );

  assert.ok(turn.capturedRequest !== undefined);
  const registeredMcpNames = assertCatalogWiring(turn, declared.length > 0);
  assertCatalogMatchesRequest(
    turn.capturedRequest,
    declared,
    hiddenDirect,
    catalog,
    registeredMcpNames,
  );

  const toolCalls = turn.finalMessage.content.filter((block) => block.type === "toolCall");
  assert.deepEqual(toolCalls, [
    ...declared.map((name, index) => ({
      type: "toolCall",
      id: `declared-${index}`,
      name,
      arguments: {},
    })),
    ...hiddenDirect.map((_, index) => ({
      type: "toolCall",
      id: `hidden-${index}`,
      name: VALIDATION_ERROR_TOOL,
      arguments: { error: "unexpected_sdk_tool" },
    })),
  ]);

  if (hiddenDirect.length > 0) {
    hit("hidden direct rejected");
  }

  if (declared.length > 0) {
    hit("nonempty catalog");
  } else {
    assert.equal(turn.finalMessage.stopReason, "stop");
    hit(
      includeValidationErrorTool ? "sentinel-only transcript catalog" : "empty transcript catalog",
    );
  }

  recordCodemodeReach(tools, codemodeActive, mode, hiddenDirect, catalog, hit);
}

const PROPERTY_TIMEOUT = propertyTimeout(60_000);

describe("codemode catalog properties", () => {
  test(
    "SDK catalog advertises exactly declared tools, maps names 1-to-1, and never leaks hidden direct tools",
    { timeout: PROPERTY_TIMEOUT },
    async () => {
      await reachRun<CodemodeReach>(
        propertySettings(200),
        [
          "mode only hides active direct",
          "mode only keeps model-only",
          "mode on keeps direct",
          "no codemode keeps direct",
          "hashed tool name",
          "hidden direct rejected",
          "nonempty catalog",
          "empty transcript catalog",
          "sentinel-only transcript catalog",
        ],
        checkCodemodeCatalogCase,
      );
    },
  );

  test.each([false, true])(
    "omits the server and wildcard when read is inactive and the recovery sentinel is present: %s",
    async (includeValidationErrorTool) => {
      const { declared } = modelExpectedDeclared(
        [{ name: "read", exposure: "direct", active: false }],
        false,
        "on",
      );
      const turn = await runBridgeTurn(
        makeTranscriptContext(declared, includeValidationErrorTool),
        [],
      );
      assert.deepEqual(turn.capturedRequest?.tools, []);
      assertCatalogWiring(turn, false);
      assert.equal(turn.finalMessage.stopReason, "stop");
      assert.ok(turn.finalMessage.content.every((block) => block.type !== "toolCall"));
    },
  );

  test("hashes Object.prototype tool names such as __proto__ so query startup succeeds", async () => {
    const context = makeTranscriptContext(["__proto__"], false);
    const turn = await runBridgeTurn(context, []);
    assert.deepEqual(assertCatalogWiring(turn, true), [
      sdkToolName("__proto__").slice("mcp__pi__".length),
    ]);
  });
});
