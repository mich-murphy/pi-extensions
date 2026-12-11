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
  | "hidden direct rejected";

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
  let registeredMcpNames: ReadonlyArray<string> = [];
  let serverAlwaysLoad: boolean | undefined;
  let allowedTools: ReadonlyArray<string> | undefined;

  const runner = createClaudeAgentSdkRunner({
    claudeExecutable: "/usr/bin/claude",
    validationRecovery: "pi-tool-loop",
    createMcpServer: (config) => {
      registeredMcpNames = (config.tools ?? []).map(({ name }) => name);
      serverAlwaysLoad = config.alwaysLoad;

      return createSdkMcpServer(config);
    },
    async *runSdkQuery(params) {
      allowedTools = params.options?.allowedTools;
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

  return { capturedRequest, registeredMcpNames, serverAlwaysLoad, allowedTools, finalMessage };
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
    ...(catalog[0] === undefined ? [] : [{ id: "declared-0", sdkName: catalog[0].sdkName }]),
    ...(hiddenDirect[0] === undefined
      ? []
      : [{ id: "hidden-0", sdkName: sdkToolName(hiddenDirect[0]) }]),
  ];

  const turn = await runBridgeTurn(
    makeTranscriptContext(declared, includeValidationErrorTool),
    probes,
  );

  assert.ok(turn.capturedRequest !== undefined);
  assert.equal(turn.serverAlwaysLoad, true);
  assert.deepEqual(turn.allowedTools, ["mcp__pi__*"]);
  assertCatalogMatchesRequest(
    turn.capturedRequest,
    declared,
    hiddenDirect,
    catalog,
    turn.registeredMcpNames,
  );

  const toolCalls = turn.finalMessage.content.filter((block) => block.type === "toolCall");

  if (catalog[0] !== undefined) {
    const declaredCall = toolCalls.find((call) => call.id === "declared-0");
    assert.equal(declaredCall?.name, catalog[0].declaration.name);
  }

  if (hiddenDirect[0] !== undefined) {
    const hiddenCall = toolCalls.find((call) => call.id === "hidden-0");
    assert.equal(hiddenCall?.name, VALIDATION_ERROR_TOOL);
    assert.deepEqual(hiddenCall?.arguments, { error: "unexpected_sdk_tool" });
    hit("hidden direct rejected");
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
        ],
        checkCodemodeCatalogCase,
      );
    },
  );

  test("hashes Object.prototype tool names such as __proto__ so query startup succeeds", async () => {
    const context = makeTranscriptContext(["__proto__"], false);
    const { allowedTools, registeredMcpNames } = await runBridgeTurn(context, []);
    assert.deepEqual(allowedTools, ["mcp__pi__*"]);
    assert.equal(registeredMcpNames.length, 1);
  });
});
