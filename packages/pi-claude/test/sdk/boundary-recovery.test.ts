import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { assert, describe, expect, test } from "vitest";
import { createAgentSdkStream } from "../../bridge";
import registerClaudeProvider from "../../index";
import { createClaudeAgentSdkRunner } from "../../sdk/runner";
import type { RunSdkQuery } from "../../sdk/runner";
import {
  deliverToolUse,
  drain,
  installedHook,
  resultMessage,
  sdkContentRecords,
  sdkPromptFixture,
  sonnet,
  textDelta,
} from "../fixtures";
import type { SdkQueryParameters } from "../runner-fixture";

const reserved = "pi_claude_sdk_validation_error";
const probe = "mcp__pi__probe";
const rejectedId = "call-1-0";
const correctionId = "call-2-0";
const marker = "private-input-sentinel";

function storedMessages(manager: SessionManager) {
  const file = manager.getSessionFile();
  assert(file !== undefined);
  return SessionManager.open(file)
    .getEntries()
    .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
}

function messagesForTools(messages: ReadonlyArray<AgentMessage>) {
  return messages.flatMap<
    | ToolCall
    | ({ type: "toolResult" } & Pick<
        ToolResultMessage,
        "toolName" | "toolCallId" | "isError" | "content"
      >)
  >((message) => {
    if (message.role === "assistant") {
      return message.content.filter((block) => block.type === "toolCall");
    }
    if (message.role === "toolResult") {
      const { toolName, toolCallId, isError, content } = message;
      return [{ type: "toolResult" as const, toolName, toolCallId, isError, content }];
    }
    return [];
  });
}

async function replayOf(prompt: SdkQueryParameters["prompt"]) {
  const [message] = await drain(sdkPromptFixture(prompt));
  return sdkContentRecords(message)
    .map(({ text }) => text)
    .join("\n");
}

async function* schemaRejection(params: SdkQueryParameters) {
  await deliverToolUse(installedHook(params), { id: rejectedId, toolName: probe, input: {} });
  yield resultMessage({ terminal_reason: "tool_deferred" });
}

async function* parserRejection(params: SdkQueryParameters) {
  const post = params.options?.hooks?.PostToolBatch?.[0]?.hooks[0];
  assert(post);
  yield {
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: rejectedId,
          is_error: true,
          content: `invalid JSON ${marker}`,
        },
      ],
    },
  };
  await expect(
    post(
      {
        hook_event_name: "PostToolBatch",
        session_id: "offline",
        cwd: "/",
        transcript_path: "/dev/null",
        tool_calls: [{ tool_use_id: rejectedId, tool_name: probe, tool_input: {} }],
      },
      undefined,
      { signal: new AbortController().signal },
    ),
  ).resolves.toStrictEqual({
    continue: false,
    stopReason: "Stopped so that Pi can run the requested tools.",
  });
  yield resultMessage({ terminal_reason: "hook_stopped", stop_reason: "tool_use" });
}

async function runRecovery(dir: string, reject: RunSdkQuery, value: string) {
  const manager = SessionManager.create(dir, dir);
  const settings = SettingsManager.inMemory({
    retry: { enabled: false },
    compaction: { enabled: false },
  });
  const executions: Array<{ id: string; value: string }> = [];
  const observations: Array<{
    executions: number;
    messages: ReturnType<typeof messagesForTools>;
    replay: string;
  }> = [];
  const steps: ReadonlyArray<RunSdkQuery> = [
    reject,
    async function* (params) {
      await deliverToolUse(installedHook(params), {
        id: correctionId,
        toolName: probe,
        input: { value },
      });
      yield resultMessage({ terminal_reason: "tool_deferred" });
    },
    async function* () {
      yield textDelta("OFFLINE_OK");
      yield resultMessage();
    },
  ];
  let queries = 0;
  const run = createClaudeAgentSdkRunner({
    claudeExecutable: "/offline/claude",
    validationRecovery: "pi-tool-loop",
    async *runSdkQuery(params) {
      const step = steps[queries++];
      assert(step);
      if (queries > 1) {
        observations.push({
          executions: executions.length,
          messages: messagesForTools(storedMessages(manager)),
          replay: await replayOf(params.prompt),
        });
      }
      yield* step(params);
    },
  });
  const resources = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    systemPrompt: "Offline probe instructions.",
    extensionFactories: [
      (pi) => {
        registerClaudeProvider(pi);
        pi.registerTool({
          name: "probe",
          label: "Probe",
          description: "Inert probe",
          parameters: Type.Object({ value: Type.String() }),
          async execute(id, args) {
            executions.push({ id, value: args.value });
            return { content: [{ type: "text", text: "probe accepted" }], details: undefined };
          },
        });
        pi.registerProvider("claude", {
          api: "claude",
          apiKey: "offline",
          baseUrl: "offline://boundary",
          models: [{ ...sonnet }],
          streamSimple: (model, context, options) =>
            createAgentSdkStream({ model, context, options, run }),
        });
      },
    ],
  });
  await resources.reload();
  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    model: sonnet,
    resourceLoader: resources,
    settingsManager: settings,
    sessionManager: manager,
    tools: ["probe"],
  });
  try {
    const active = session.agent.state.tools.map(({ name }) => name);
    await session.prompt("Use probe");
    return { queries, executions, observations, active, messages: storedMessages(manager) };
  } finally {
    session.dispose();
  }
}

async function isolatedRecovery(reject: RunSdkQuery, value: string) {
  const dir = await mkdtemp(join(tmpdir(), "pi-sdk-boundary-recovery-"));
  try {
    return await runRecovery(dir, reject, value);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("durable Pi tool recovery", () => {
  test.each([
    [
      "invalid_tool_input",
      schemaRejection,
      "corrected",
      "The tool did not run: its parameters do not match its schema. Call the declared mcp__pi__ tool again with valid parameters. Do not call pi_claude_sdk_validation_error.",
    ],
    [
      "sdk_input_rejected",
      parserRejection,
      "corrected-lfls",
      "The tool did not run: Claude Code rejected its input, possibly as invalid JSON. Call a declared mcp__pi__ tool again with valid JSON that matches its schema.",
    ],
  ] as const)(
    "reopens the persisted %s rejection before executing the correction",
    async (reason, reject, value, wording) => {
      const observed = await isolatedRecovery(reject, value);
      expect(observed.active).not.toContain(reserved);
      expect(observed.queries).toBe(3);
      expect(observed.executions).toStrictEqual([{ id: correctionId, value }]);
      expect(observed.observations).toHaveLength(2);
      const [beforeCorrection, afterCorrection] = observed.observations;
      assert(beforeCorrection);
      assert(afterCorrection);
      const rejected = [
        { type: "toolCall", id: rejectedId, name: reserved, arguments: { error: reason } },
        {
          type: "toolResult",
          toolName: reserved,
          toolCallId: rejectedId,
          isError: true,
          content: [{ type: "text", text: wording }],
        },
      ];
      expect(beforeCorrection.messages).toStrictEqual(rejected);
      expect(beforeCorrection.executions).toBe(0);
      const recovered = [
        ...rejected,
        { type: "toolCall", id: correctionId, name: "probe", arguments: { value } },
        {
          type: "toolResult",
          toolName: "probe",
          toolCallId: correctionId,
          isError: false,
          content: [{ type: "text", text: "probe accepted" }],
        },
      ];
      expect(afterCorrection.messages).toStrictEqual(recovered);
      expect(afterCorrection.executions).toBe(1);
      expect(messagesForTools(observed.messages)).toStrictEqual(recovered);
      expect(observed.messages.at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "OFFLINE_OK" }],
      });
      expect(beforeCorrection.replay).toContain(
        `[Rejected tool request: nothing executed (${reason}). Only declared mcp__pi__ tools can run.]`,
      );
      expect(beforeCorrection.replay).not.toContain(rejectedId);
      expect(beforeCorrection.replay).not.toContain(reserved);
      expect(beforeCorrection.replay).not.toContain("attemptedToolName");
      expect(beforeCorrection.replay).not.toContain(marker);
      expect(afterCorrection.replay).toContain(
        `<call id="${correctionId}" tool="mcp__pi__probe">{"value":"${value}"}</call>`,
      );
      expect(afterCorrection.replay).toContain(
        `<result id="${correctionId}" tool="mcp__pi__probe">\nprobe accepted\n</result>`,
      );
      expect(JSON.stringify(observed.messages)).not.toContain(marker);
    },
  );
});
