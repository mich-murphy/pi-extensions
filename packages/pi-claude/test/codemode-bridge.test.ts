import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { assert, describe, expect, test } from "vitest";
import type { AgentRequest } from "../agent-request";
import type { AgentSdkRun } from "../bridge";
import { createAgentSdkStream } from "../bridge";
import registerClaudeProvider from "../index";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import { compileToolCatalog } from "../sdk/tool-catalog";
import { VALIDATION_ERROR_TOOL, validationRecoveryReason } from "../validation-recovery";
import {
  deliverToolUse,
  drain,
  installedHook,
  resultMessage,
  sdkContentRecords,
  sdkPromptFixture,
  sonnet,
  streamEvent,
  textDelta,
} from "./fixtures";

type RecordedTurn = {
  readonly request: AgentRequest;
  readonly mcpTools: ReadonlyArray<string>;
  readonly wireText: string;
};

type Counts = {
  queries: number;
  directExecutions: number;
  modelOnlyExecutions: number;
};

function trackMcpTools(registered: Array<string>): typeof createSdkMcpServer {
  return (config) => {
    const server = createSdkMcpServer(config);
    const register = server.instance.registerTool.bind(server.instance);

    server.instance.registerTool = (name, options, handler) => {
      registered.push(name);

      return register(name, options, handler);
    };

    return server;
  };
}

function codemodeRunner(
  counts: Counts,
  turns: Array<RecordedTurn>,
  capturedRequests: Array<AgentRequest>,
): AgentSdkRun {
  const registeredByTurn: Array<Array<string>> = [];

  const inner = createClaudeAgentSdkRunner({
    claudeExecutable: "/usr/bin/claude",
    validationRecovery: "pi-tool-loop",
    createMcpServer: (config) => {
      const names: Array<string> = [];
      registeredByTurn.push(names);

      return trackMcpTools(names)(config);
    },
    async *runSdkQuery(params) {
      counts.queries++;
      const [wireMessage] = await drain(sdkPromptFixture(params.prompt));

      const wireText = sdkContentRecords(wireMessage)
        .map((block) => (typeof block.text === "string" ? block.text : ""))
        .join("\n");

      const request = capturedRequests[counts.queries - 1];
      assert(request !== undefined);

      turns.push({
        request,
        mcpTools: registeredByTurn[counts.queries - 1] ?? [],
        wireText,
      });

      yield streamEvent({
        type: "message_start",
        message: { id: `codemode-query-${counts.queries}`, usage: { input_tokens: 1 } },
      });

      if (counts.queries === 1) {
        await deliverToolUse(installedHook(params), {
          id: "hidden-direct",
          toolName: "mcp__pi__direct_probe",
          input: {},
        });
        yield resultMessage({ terminal_reason: "tool_deferred" });
      } else if (counts.queries === 2) {
        await deliverToolUse(installedHook(params), {
          id: "via-codemode",
          toolName: "mcp__pi__codemode",
          input: { code: "return await tools.direct_probe({});" },
        });
        yield resultMessage({ terminal_reason: "tool_deferred" });
      } else {
        assert(counts.queries === 3);
        yield textDelta("codemode-complete");
        yield resultMessage();
      }
    },
  });

  return (request, model, options) => {
    capturedRequests.push(request);

    return inner(request, model, options);
  };
}

function registerCodemodeFixture(
  pi: ExtensionAPI,
  runner: AgentSdkRun,
  counts: Counts,
  piSystemPrompts: Array<string>,
): void {
  registerClaudeProvider(pi);
  pi.registerTool({
    name: "direct_probe",
    label: "Direct probe",
    description: "Direct probe tool hidden in codemode only mode",
    exposure: "direct",
    parameters: Type.Object({}),
    async execute() {
      counts.directExecutions++;

      return { content: [{ type: "text", text: "direct-probe-ok" }], details: undefined };
    },
  });
  pi.registerTool({
    name: "model_only_probe",
    label: "Model-only probe",
    description: "Model-only probe tool kept declared in codemode only mode",
    exposure: "model-only",
    parameters: Type.Object({}),
    async execute() {
      counts.modelOnlyExecutions++;

      return { content: [{ type: "text", text: "model-only-ok" }], details: undefined };
    },
  });
  pi.registerProvider("claude", {
    api: "claude",
    apiKey: "offline",
    baseUrl: "offline://test",
    models: [{ ...sonnet }],
    streamSimple: (model, context, options) => {
      piSystemPrompts.push(getCurrentSystemPrompt(context.messages));

      return createAgentSdkStream({ model, context, options, run: runner });
    },
  });
}

function findToolResult(entries: ReturnType<SessionManager["getEntries"]>, toolCallId: string) {
  return entries.find(
    (entry) =>
      entry.type === "message" &&
      entry.message.role === "toolResult" &&
      entry.message.toolCallId === toolCallId,
  );
}

describe("codemode only mode through the Claude bridge", () => {
  test("advertises only codemode and model-only tools, preserves the codemode prompt section, and keeps validation recovery working", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sdk-codemode-only-"));

    const settingsManager = SettingsManager.inMemory({
      codemode: { mode: "only" },
      retry: { enabled: false },
      compaction: { enabled: false },
    });

    const counts: Counts = { queries: 0, directExecutions: 0, modelOnlyExecutions: 0 };
    const turns: Array<RecordedTurn> = [];
    const capturedRequests: Array<AgentRequest> = [];
    const piSystemPrompts: Array<string> = [];
    const runner = codemodeRunner(counts, turns, capturedRequests);
    const manager = SessionManager.create(dir, dir);

    const resourceLoader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noContextFiles: true,
      extensionFactories: [
        createCodemodeExtension(),
        (pi) => {
          registerCodemodeFixture(pi, runner, counts, piSystemPrompts);
        },
      ],
    });

    let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;

    try {
      await resourceLoader.reload();
      ({ session } = await createAgentSession({
        cwd: dir,
        agentDir: dir,
        model: sonnet,
        resourceLoader,
        settingsManager,
        sessionManager: manager,
        tools: ["read", "bash", "codemode", "direct_probe", "model_only_probe"],
      }));

      await session.prompt("Run direct_probe");

      expect(counts.queries).toBe(3);
      expect(counts.directExecutions).toBe(1);
      expect(counts.modelOnlyExecutions).toBe(0);

      const first = turns[0];
      assert(first !== undefined);

      const declaredNames = first.request.tools.map((tool) => tool.name).toSorted();
      expect(declaredNames).toStrictEqual(["codemode", "model_only_probe"]);
      expect(declaredNames).not.toContain("direct_probe");
      expect(declaredNames).not.toContain("read");
      expect(declaredNames).not.toContain("bash");
      expect(declaredNames).not.toContain(VALIDATION_ERROR_TOOL);

      const catalogNames = compileToolCatalog(first.request.tools)
        .map((entry) => entry.sdkName)
        .toSorted();

      expect(catalogNames).toStrictEqual(["mcp__pi__codemode", "mcp__pi__model_only_probe"]);
      expect(first.mcpTools.toSorted()).toStrictEqual(["codemode", "model_only_probe"]);

      const preambleBlock = first.request.promptBlocks[0];
      assert(preambleBlock !== undefined);
      const promptPreamble = preambleBlock.text;
      const piSystemPrompt = piSystemPrompts[0];
      assert(piSystemPrompt !== undefined);
      const codemodeSection = /<codemode>[\s\S]*?<\/codemode>/u.exec(piSystemPrompt)?.[0];
      assert(codemodeSection !== undefined);
      expect(codemodeSection).toContain("declare const tools: { direct_probe(");
      expect(codemodeSection).toContain("declare const tools: { bash(");
      expect(codemodeSection).toContain("declare const tools: { read(");
      expect(codemodeSection).not.toContain("model_only_probe");
      expect(codemodeSection).not.toContain(VALIDATION_ERROR_TOOL);
      expect(promptPreamble).toContain(codemodeSection);
      expect(promptPreamble).not.toContain(VALIDATION_ERROR_TOOL);
      expect(first.wireText).toContain(codemodeSection);

      expect(first.request.systemPrompt).not.toMatch(/script.*mcp__pi__|mcp__pi__.*script/iu);

      const second = turns[1];
      assert(second !== undefined);
      expect(second.wireText).toContain("nothing executed (unexpected_sdk_tool)");

      const third = turns[2];
      assert(third !== undefined);
      expect(third.wireText).toContain("direct-probe-ok");

      const recoveryEntry = findToolResult(manager.getEntries(), "hidden-direct");

      expect(recoveryEntry).toMatchObject({
        type: "message",
        message: {
          role: "toolResult",
          toolName: VALIDATION_ERROR_TOOL,
          isError: true,
          content: [
            { type: "text", text: validationRecoveryReason({ error: "unexpected_sdk_tool" }) },
          ],
        },
      });
    } finally {
      session?.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
