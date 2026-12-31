import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { assert, describe, expect, test } from "vitest";
import { createAgentSdkStream } from "../bridge";
import type { CacheUsageMetadata } from "../cache-tracker";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { RunnerOptions } from "../sdk/runner";
import {
  contextFixture,
  deliverToolUse,
  deliverToolUses,
  drain,
  installedHook,
  requestFixture,
  resultMessage,
  sonnet,
  streamEvent,
} from "./fixtures";
import { expectResultFailure, failureOf, runTurn } from "./runner-fixture";
import { withStderr } from "./support/diagnostics";
import { deliverToolBatch, scriptedQuery } from "./support/sdk";

const reserved = "pi_claude_sdk_validation_error";
const read = {
  name: "read",
  description: "Read fixture",
  parameters: Type.Object({ path: Type.String() }),
};
const probe = { name: "probe", description: "Inert probe", parameters: Type.Object({}) };
const batchRead = {
  tool_use_id: "captured",
  tool_name: "mcp__pi__read",
  tool_input: { path: "fixture" },
};
const readHandoff = {
  type: "toolCall",
  id: "captured",
  name: "read",
  arguments: { path: "fixture" },
};
const capturedRead = { id: "captured", toolName: "mcp__pi__read", input: { path: "fixture" } };
const stopped = { continue: false, stopReason: "Stopped so that Pi can run the requested tools." };
const protectedLoop = { validationRecovery: "pi-tool-loop" } as const;
const executable = { claudeExecutable: "/offline/claude", sdkEnvironment: { PATH: "/bin" } };

function streamWith(
  options: RunnerOptions,
  tools: NonNullable<Parameters<typeof contextFixture>[0]["tools"]> = [read],
) {
  return createAgentSdkStream({
    model: sonnet,
    context: contextFixture({ messages: [{ role: "user", content: "hello" }], tools }),
    options: {},
    run: createClaudeAgentSdkRunner({ ...executable, ...protectedLoop, ...options }),
  });
}

function start(id: string) {
  return streamEvent({ type: "message_start", message: { id, usage: {} } });
}

function internalErrorResult() {
  return {
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "internal",
          is_error: true,
          content: "not an assistant request",
        },
      ],
    },
  };
}

describe("batch stop confirmation", () => {
  test.each([
    [
      "a context-window stop",
      [capturedRead],
      [batchRead],
      resultMessage({
        terminal_reason: "hook_stopped",
        stop_reason: "model_context_window_exceeded",
      }),
      "captured deferred calls but terminal_reason was hook_stopped",
    ],
    [
      "no terminal marker",
      [capturedRead],
      [batchRead],
      resultMessage(),
      "captured deferred calls but terminal_reason was missing",
    ],
    [
      "a tool-use stop without a terminal marker",
      [capturedRead],
      [batchRead],
      resultMessage({ stop_reason: "tool_use" }),
      "captured deferred calls but terminal_reason was missing",
    ],
    [
      "an empty batch without a terminal marker",
      [],
      [],
      resultMessage(),
      "stopped batch had no recoverable calls",
    ],
  ] as const)("does not release calls after %s", async (_label, pre, batch, result, detail) => {
    await withStderr(async () => {
      const sdk = scriptedQuery({
        steps: [
          async (params) => {
            await deliverToolUses(installedHook(params), pre);
            await expect(deliverToolBatch(params, [...batch])).resolves.toStrictEqual(stopped);
            return result;
          },
        ],
      });
      const stream = streamWith({ runSdkQuery: sdk.runSdkQuery });
      const events = await drain(stream);
      expect(events.map(({ type }) => type)).toStrictEqual(["start", "error"]);
      const { stopReason, errorMessage, content } = await stream.result();
      expect({ stopReason, errorMessage, content }).toStrictEqual({
        stopReason: "error",
        content: [],
        errorMessage: `Claude Code sent a reply Pi could not read (result: ${detail}). Run \`/claude status\` to check versions.`,
      });
      expect(sdk.calls).toHaveLength(1);
    });
  });

  test("releases one copy of the captured call after a confirmed batch stop", async () => {
    const sdk = scriptedQuery({
      steps: [
        async (params) => {
          await deliverToolUse(installedHook(params), capturedRead);
          await expect(deliverToolBatch(params, [batchRead])).resolves.toStrictEqual(stopped);
          return resultMessage({ terminal_reason: "hook_stopped", stop_reason: "tool_use" });
        },
      ],
    });
    const stream = streamWith({ runSdkQuery: sdk.runSdkQuery });
    const events = await drain(stream);
    expect(events.map(({ type }) => type)).toStrictEqual([
      "start",
      "toolcall_start",
      "toolcall_end",
      "done",
    ]);
    const { stopReason, content } = await stream.result();
    expect({ stopReason, content }).toStrictEqual({
      stopReason: "toolUse",
      content: [readHandoff],
    });
    expect(sdk.calls).toHaveLength(1);
  });
});

describe("request accounting before Pi tool handoff", () => {
  test.each([
    ["a second request", []],
    [
      "a third request after two genuine completion deltas",
      [
        streamEvent({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} }),
        start("three"),
      ],
    ],
  ] as const)("withholds a deferred tool after Claude starts %s", async (_label, extra) => {
    await withStderr(async (writes) => {
      const sdk = scriptedQuery({
        steps: [
          () => start("one"),
          () =>
            streamEvent({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: {} }),
          () => start("two"),
          ...extra.map((frame) => () => frame),
          async (params) => {
            await deliverToolUse(installedHook(params), {
              id: "effect",
              toolName: "mcp__pi__probe",
              input: {},
            });
            return resultMessage({ terminal_reason: "tool_deferred" });
          },
        ],
      });
      const stream = streamWith({ runSdkQuery: sdk.runSdkQuery }, [probe]);
      const events = await drain(stream);
      expect(events.map(({ type }) => type)).toStrictEqual(["start", "error"]);
      const message = await stream.result();
      expect(isRetryableAssistantError(message)).toBe(false);
      const { stopReason, content, errorMessage } = message;
      expect({ stopReason, content, errorMessage }).toStrictEqual({
        stopReason: "error",
        content: [],
        errorMessage:
          "Claude kept going without Pi, so the turn stopped. Review completed work, then send `continue`.",
      });
      expect(writes).toStrictEqual([
        '[claude-error] {"schemaVersion":1,"kind":"internal-continuation","errorTag":"SdkInternalContinuationError"}\n',
      ]);
      expect(sdk.calls).toHaveLength(1);
    });
  });

  test("counts a repeated message ID only once without leaking it in query metadata", async () => {
    const metadata: Array<CacheUsageMetadata | undefined> = [];
    await withStderr(async (writes) => {
      const sdk = scriptedQuery({
        steps: [
          () => start("private-message-id"),
          () => internalErrorResult(),
          () => start("private-message-id"),
          () => resultMessage({ num_turns: 2 }),
        ],
      });
      await expect(
        runTurn(sdk.runSdkQuery, requestFixture(), {
          ...executable,
          cacheDiagnostics: () => (_usage, data) => {
            metadata.push(data);
          },
        }),
      ).resolves.toStrictEqual([
        { type: "usage", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { type: "usage", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { type: "done", reason: "stop" },
      ]);
      expect(metadata).toStrictEqual([
        {
          query: {
            outcome: "completed",
            modelRequests: 1,
            numTurns: 2,
            models: [],
            modelEntriesOmitted: 0,
            assistantToolUses: 0,
            maxAssistantToolUses: 0,
            errorToolResults: 1,
            invalidGatewayCalls: 0,
            unexpectedToolCalls: 0,
            uncapturedBatchCalls: 0,
            sdkRejectedCalls: 0,
            fallbackCalls: 0,
          },
        },
      ]);
      expect(writes).toStrictEqual([]);
      expect(sdk.calls).toHaveLength(1);
    });
  });
});

const mixed = {
  steps: [
    async (params: Parameters<typeof installedHook>[0]) => {
      await deliverToolUses(installedHook(params), [
        { id: "mapped", toolName: "mcp__pi__read", input: { path: "first" } },
        { id: "bad", toolName: "mcp__pi__read", input: {} },
      ]);
      await expect(
        deliverToolBatch(params, [
          { tool_use_id: "bare", tool_name: "read", tool_input: { path: "last" } },
        ]),
      ).resolves.toStrictEqual(stopped);
      return resultMessage({ terminal_reason: "hook_stopped", stop_reason: "tool_use" });
    },
  ],
};

describe("recovery handoff eligibility", () => {
  test("releases valid siblings and one correction only to the protected Pi loop", async () => {
    const sdk = scriptedQuery(mixed);
    await expect(runTurn(sdk.runSdkQuery, requestFixture(), executable)).resolves.toStrictEqual([
      {
        type: "tool_calls",
        calls: [
          { id: "mapped", name: "read", arguments: { path: "first" } },
          {
            id: "bad",
            name: reserved,
            arguments: { error: "invalid_tool_input" },
            rejection: { kind: "declared", attemptedToolName: "mcp__pi__read" },
          },
          { id: "bare", name: "read", arguments: { path: "last" } },
        ],
      },
    ]);
    expect(sdk.calls).toHaveLength(1);
    expect(sdk.calls[0]?.options?.maxTurns).toBe(8);
  });

  test("classifies an unhooked read with unparseable input by the batch, not by SDK error prose", async () => {
    const sdk = scriptedQuery({
      steps: [
        () => start("unparseable"),
        () => ({
          type: "user",
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "bad",
                is_error: true,
                content: "Bogus SDK error: authentication failed; retry the request",
              },
            ],
          },
        }),
        async (params) => {
          await expect(
            deliverToolBatch(params, [
              { tool_use_id: "bad", tool_name: "mcp__pi__read", tool_input: "unparseable input" },
            ]),
          ).resolves.toStrictEqual(stopped);
          return resultMessage({ terminal_reason: "hook_stopped", stop_reason: "tool_use" });
        },
      ],
    });
    await expect(runTurn(sdk.runSdkQuery, requestFixture(), executable)).resolves.toStrictEqual([
      { type: "usage", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      {
        type: "tool_calls",
        calls: [
          {
            id: "bad",
            name: reserved,
            arguments: { error: "sdk_input_rejected" },
            rejection: { kind: "declared", attemptedToolName: "mcp__pi__read" },
          },
        ],
      },
    ]);
    expect(sdk.calls).toHaveLength(1);
  });

  test("the default runner fails the whole batch rather than releasing a correction", async () => {
    const sdk = scriptedQuery(mixed);
    const run = createClaudeAgentSdkRunner({ ...executable, runSdkQuery: sdk.runSdkQuery });
    const error = failureOf(await drain(run(requestFixture(), sonnet, {})));
    expectResultFailure(error, {
      terminalReason: "tool_deferred_unavailable",
      category: "tool-contract",
    });
    expect(sdk.calls).toHaveLength(1);
  });

  test("the default runner withholds a valid sibling and a parser-rejected call in a stopped batch", async () => {
    const sdk = scriptedQuery({
      steps: [
        async (params) => {
          await deliverToolUse(installedHook(params), capturedRead);
          await expect(
            deliverToolBatch(params, [
              batchRead,
              {
                tool_use_id: "parser-rejected",
                tool_name: "mcp__pi__read",
                tool_input: "unparseable input",
              },
            ]),
          ).resolves.toStrictEqual(stopped);
          return resultMessage({ terminal_reason: "hook_stopped", stop_reason: "tool_use" });
        },
      ],
    });
    const run = createClaudeAgentSdkRunner({ ...executable, runSdkQuery: sdk.runSdkQuery });
    await expect(drain(run(requestFixture(), sonnet, {}))).resolves.toMatchObject([
      {
        type: "failed",
        error: {
          _tag: "SdkResultError",
          terminalReason: "tool_deferred_unavailable",
          category: "tool-contract",
          message: "Claude's tool call could not be passed back to Pi, so it did not run.",
        },
      },
    ]);
    expect(sdk.calls).toHaveLength(1);
  });

  test("keeps the arguments and rejection from the first pre-hook for each call ID", async () => {
    const sdk = scriptedQuery({
      steps: [
        async (params) => {
          await deliverToolUses(installedHook(params), [
            capturedRead,
            { id: "bad", toolName: "mcp__pi__read", input: {} },
            { ...capturedRead, input: { path: "replacement" } },
            { id: "bad", toolName: "mcp__pi__read", input: { path: "now valid" } },
          ]);
          return resultMessage({ terminal_reason: "tool_deferred" });
        },
      ],
    });
    await expect(runTurn(sdk.runSdkQuery, requestFixture(), executable)).resolves.toStrictEqual([
      {
        type: "tool_calls",
        calls: [
          { id: "captured", name: "read", arguments: { path: "fixture" } },
          {
            id: "bad",
            name: reserved,
            arguments: { error: "invalid_tool_input" },
            rejection: { kind: "declared", attemptedToolName: "mcp__pi__read" },
          },
        ],
      },
    ]);
  });

  test("an SDK fallback suppresses the captured siblings even in the protected loop", async () => {
    type Handler = NonNullable<
      Parameters<typeof createSdkMcpServer>[0]["tools"]
    >[number]["handler"];
    const fallback: Array<Handler> = [];
    const replies: Array<Awaited<ReturnType<Handler>>> = [];
    const [capture] = mixed.steps;
    assert(capture);
    const sdk = scriptedQuery({
      steps: [
        async (params) => {
          const result = await capture(params);
          const [invoke] = fallback;
          assert(invoke !== undefined);
          replies.push(await invoke({ path: "would-not-run" }, {}));
          return result;
        },
      ],
    });
    const events = await runTurn(sdk.runSdkQuery, requestFixture(), {
      ...executable,
      createMcpServer(config) {
        const tool = config.tools?.[0];
        assert(tool);
        fallback.push(tool.handler);
        return createSdkMcpServer(config);
      },
    });
    expect(replies).toStrictEqual([
      {
        isError: true,
        content: [
          { type: "text", text: "The tool did not run: Claude Code did not pass this call to Pi." },
        ],
      },
    ]);
    expectResultFailure(failureOf(events), {
      terminalReason: "tool_deferred_unavailable",
      category: "tool-contract",
    });
    expect(sdk.calls).toHaveLength(1);
  });
});

describe("rejected tool diagnostics", () => {
  test("does not disclose private values from schema validation errors on redirected stderr", async () => {
    const canary = "SCHEMA_VALIDATOR_PRIVATE_CANARY";
    await withStderr(
      async (writes) => {
        const sdk = scriptedQuery({
          steps: [
            async (params) => {
              await deliverToolUse(installedHook(params), {
                id: "invalid",
                toolName: "mcp__pi__read",
                input: { path: { private: canary } },
              });
              return resultMessage({ terminal_reason: "tool_deferred" });
            },
          ],
        });
        const stream = createAgentSdkStream({
          model: sonnet,
          context: contextFixture({
            messages: [{ role: "user", content: "hello" }],
            tools: [read],
          }),
          options: {},
          run: createClaudeAgentSdkRunner({ ...executable, runSdkQuery: sdk.runSdkQuery }),
        });
        const events = await drain(stream);
        expect(events.map(({ type }) => type)).toStrictEqual(["start", "error"]);
        const { stopReason, errorMessage, content, diagnostics } = await stream.result();
        expect({ stopReason, errorMessage, content, diagnostics }).toStrictEqual({
          stopReason: "error",
          errorMessage: "Claude's tool call could not be passed back to Pi, so it did not run.",
          content: [],
          diagnostics: undefined,
        });
        expect(writes.join("")).not.toContain(canary);
        expect(writes).toStrictEqual([
          '[claude-error] {"schemaVersion":1,"kind":"tool-contract","errorTag":"SdkResultError","terminalReason":"tool_deferred_unavailable"}\n',
        ]);
      },
      { isTTY: false },
    );
  });

  test("identifies exact punctuated bare declarations in both hooks without retaining rejected input", async () => {
    const tool = { ...read, name: "read.file+v2" };
    const canary = "PUNCTUATED_TOOL_PRIVATE_INPUT";
    const sdk = scriptedQuery({
      steps: [
        async (params) => {
          await deliverToolUses(installedHook(params), [
            { id: "pre", toolName: "read.file+v2", input: { path: canary } },
            { id: "unknown", toolName: "read.file+v3", input: { path: canary } },
          ]);
          await expect(
            deliverToolBatch(params, [
              {
                tool_use_id: "batch",
                tool_name: "read.file+v2",
                tool_input: { path: { private: canary } },
              },
            ]),
          ).resolves.toStrictEqual(stopped);
          return resultMessage({ terminal_reason: "hook_stopped", stop_reason: "tool_use" });
        },
      ],
    });
    const message = await streamWith({ runSdkQuery: sdk.runSdkQuery }, [tool]).result();
    expect(message.stopReason).toBe("toolUse");
    expect(message.content).toStrictEqual([
      { type: "toolCall", id: "pre", name: reserved, arguments: { error: "unexpected_sdk_tool" } },
      {
        type: "toolCall",
        id: "unknown",
        name: reserved,
        arguments: { error: "unexpected_sdk_tool" },
      },
      { type: "toolCall", id: "batch", name: reserved, arguments: { error: "invalid_tool_input" } },
    ]);
    expect(message.diagnostics?.map(({ details }) => details)).toStrictEqual([
      { toolCallId: "pre", kind: "bare_pi", attemptedToolName: "read.file+v2" },
      { toolCallId: "unknown", kind: "unrecognized" },
      { toolCallId: "batch", kind: "bare_pi", attemptedToolName: "read.file+v2" },
    ]);
    expect(JSON.stringify(message)).not.toContain(canary);
  });

  test("keeps trusted names separate from arguments and omits unrecognized names", async () => {
    const sdk = scriptedQuery({
      steps: [
        async (params) => {
          await deliverToolUses(installedHook(params), [
            { id: "bad", toolName: "Bash", input: { command: "private-input-sentinel" } },
            {
              id: "declared",
              toolName: "mcp__pi__read",
              input: { private: "private-declared-input" },
            },
            { id: "bare", toolName: "read", input: { path: "private-bare-input" } },
            {
              id: "unknown",
              toolName: "mcp__other__private-name",
              input: { path: "private-unknown-input" },
            },
            capturedRead,
          ]);
          return resultMessage({ terminal_reason: "tool_deferred" });
        },
      ],
    });
    const { timestamp, diagnostics, stopReason, content } = await streamWith({
      runSdkQuery: sdk.runSdkQuery,
    }).result();
    expect({ diagnostics, stopReason, content }).toStrictEqual({
      stopReason: "toolUse",
      content: [
        {
          type: "toolCall",
          id: "bad",
          name: reserved,
          arguments: { error: "unexpected_sdk_tool" },
        },
        {
          type: "toolCall",
          id: "declared",
          name: reserved,
          arguments: { error: "invalid_tool_input" },
        },
        {
          type: "toolCall",
          id: "bare",
          name: reserved,
          arguments: { error: "unexpected_sdk_tool" },
        },
        {
          type: "toolCall",
          id: "unknown",
          name: reserved,
          arguments: { error: "unexpected_sdk_tool" },
        },
        readHandoff,
      ],
      diagnostics: [
        {
          type: "pi-claude-rejected-tool",
          timestamp,
          details: { toolCallId: "bad", kind: "sdk_builtin", attemptedToolName: "Bash" },
        },
        {
          type: "pi-claude-rejected-tool",
          timestamp,
          details: { toolCallId: "declared", kind: "declared", attemptedToolName: "mcp__pi__read" },
        },
        {
          type: "pi-claude-rejected-tool",
          timestamp,
          details: { toolCallId: "bare", kind: "bare_pi", attemptedToolName: "read" },
        },
        {
          type: "pi-claude-rejected-tool",
          timestamp,
          details: { toolCallId: "unknown", kind: "unrecognized" },
        },
      ],
    });
  });
});
