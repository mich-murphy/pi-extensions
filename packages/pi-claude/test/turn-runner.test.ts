import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import type { SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { assert, describe, expect, test, vi } from "vitest";
import type { AgentRequest } from "../agent-request";
import type { CacheDiagnosticTracker } from "../cache-tracker";
import type { ModelObservation, RunSdkQuery } from "../sdk/runner";
import {
  deliverToolUse,
  drain,
  installedHook,
  modelFixture,
  requestFixture,
  resultMessage,
  sonnet,
  streamEvent,
  textDelta,
} from "./fixtures";
import { capturedParameters, failureOf } from "./runner-fixture";
import { withStderr } from "./support/diagnostics";
import { deliverToolBatch, scriptedQuery } from "./support/sdk";
import type { SdkScript } from "./support/sdk";
import { withWorkspace } from "./support/workspace";
import { captureRead, expectPiEvents, piTurn, sdkRunner } from "./turn-fixture";

const clean = resultMessage();
const atLimit = resultMessage({ stop_reason: "max_tokens" });
const maxTurns = resultMessage({ is_error: true, terminal_reason: "max_turns" });
const deferred = resultMessage({ terminal_reason: "tool_deferred", stop_reason: "tool_use" });
const heldStep = async (params: Parameters<typeof captureRead>[0]) => {
  await captureRead(params);
  return textDelta("Holding a read.");
};
const cleanupCanary = "SDK_ITERATOR_CLEANUP_PRIVATE_CANARY";
function cleanupFails(): never {
  throw new Error(cleanupCanary);
}

function failedWith(fields: object) {
  const error: unknown = expect.objectContaining(fields);
  return { type: "failed", error };
}
const maxTurnsEvent = failedWith({
  _tag: "SdkResultError",
  terminalReason: "max_turns",
  category: "turn-limit",
});
const gateCall = {
  type: "tool_calls",
  calls: [{ id: "toolu_200000", name: "echo", arguments: { value: '"\\\n\t🙂' } }],
};
const batchCall = {
  type: "tool_calls",
  calls: [{ id: "batch-1", name: "write_file", arguments: { value: "" } }],
};
const callRequest = requestFixture({
  toolNames: new Set(["echo", "write_file"]),
  tools: ["echo", "write_file"].map((name) => ({
    name,
    description: name,
    parameters: Type.Object({ value: Type.String() }),
  })),
});
const noCapture: SdkScript["steps"][number] = () => textDelta("Ready.");
const preCapture: SdkScript["steps"][number] = async (params) => {
  await deliverToolUse(installedHook(params), {
    id: "toolu_200000",
    toolName: "mcp__pi__echo",
    input: { value: '"\\\n\t🙂' },
  });
  return textDelta("Ready.");
};
const batchCapture: SdkScript["steps"][number] = async (params) => {
  await deliverToolBatch(params, [
    { tool_use_id: "batch-1", tool_name: "write_file", tool_input: { value: "" } },
  ]);
  return textDelta("Ready.");
};
const emptyBatch: SdkScript["steps"][number] = async (params) => {
  await deliverToolBatch(params, []);
  return textDelta("Ready.");
};
function protocolFailure(detail: string) {
  return failedWith({ _tag: "SdkProtocolError", messageType: "result", detail });
}
const writeDiagnostic = (row: object) =>
  `[claude-error] ${JSON.stringify({ schemaVersion: 1, ...row })}\n`;

function modelStart(id: string) {
  return streamEvent({ type: "message_start", message: { id, usage: {} } });
}
const requestEnd = streamEvent({
  type: "message_delta",
  usage: {},
  delta: { stop_reason: "end_turn" },
});
const noTokens = { type: "usage", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

const callBlock = {
  type: "assistant",
  message: {
    content: [{ type: "tool_use", name: "private attempted name", input: { private: true } }],
    usage: {},
  },
};
const checking = "I'm checking now.";
const checkingEvents = [
  ["start"],
  ["text_start", 0],
  ["text_delta", 0, checking],
  ["text_end", 0, checking],
];

describe("Claude SDK result and tool routing", () => {
  test.each([
    [
      "a clean stop with successful cleanup",
      [],
      clean,
      (): undefined => undefined,
      { type: "done", reason: "stop" },
    ],
    [
      "a clean stop with rejected cleanup",
      ["", "line\né"],
      clean,
      cleanupFails,
      { type: "done", reason: "stop" },
    ],
    [
      "an output limit with successful cleanup",
      ["1", "2", "3"],
      atLimit,
      (): undefined => undefined,
      { type: "done", reason: "length" },
    ],
    [
      "an output limit with rejected cleanup",
      ["quoted '\""],
      atLimit,
      cleanupFails,
      { type: "done", reason: "length" },
    ],
    [
      "a turn limit with successful cleanup",
      ["partial"],
      maxTurns,
      (): undefined => undefined,
      maxTurnsEvent,
    ],
    ["a turn limit with rejected cleanup", [], maxTurns, cleanupFails, maxTurnsEvent],
  ] as const)(
    "keeps the first result for %s and never pulls the suffix",
    async (_label, prefix, result, close, terminal) => {
      const sdk = scriptedQuery({
        steps: [
          ...prefix.map((text) => () => textDelta(text)),
          () => result,
          () => textDelta("suffix"),
          () => deferred,
        ],
        close,
      });
      await withStderr(
        async (writes) => {
          const events = await drain(sdkRunner(sdk.runSdkQuery)(requestFixture(), sonnet));
          expect(events).toStrictEqual([
            ...prefix.map((text) => ({ type: "text_delta", text })),
            terminal,
          ]);
          expect(JSON.stringify(events)).not.toContain(cleanupCanary);
          expect(writes.join("")).not.toContain(cleanupCanary);
          expect(writes).toStrictEqual([]);
        },
        { isTTY: false },
      );
      expect(sdk.calls).toHaveLength(1);
      expect(sdk.pulls).toStrictEqual(
        Array.from({ length: prefix.length + 1 }, (_, step) => ({ query: 0, step })),
      );
      expect(sdk.returns).toStrictEqual([{ query: 0, aborted: true }]);
    },
  );

  test.each([
    ["a successful result", {}, { type: "done", reason: "stop" }],
    ["a failed result", { is_error: true, terminal_reason: "max_turns" }, maxTurnsEvent],
  ] as const)(
    "records the observed canonical model and its own limits for %s",
    async (_label, fields, expected) => {
      const observations: Array<ModelObservation> = [];
      const sdk = scriptedQuery({
        steps: [
          () =>
            streamEvent({
              type: "message_start",
              message: { id: "named", model: "claude-sonnet-5-5", usage: {} },
            }),
          () =>
            resultMessage({
              ...fields,
              modelUsage: {
                "claude-sonnet-5-6": { contextWindow: 500_000, maxOutputTokens: 32_000 },
                sonnet: {
                  canonicalModel: "claude-sonnet-5-5",
                  contextWindow: 850_000,
                  maxOutputTokens: 72_000,
                },
              },
            }),
        ],
      });
      const run = sdkRunner(sdk.runSdkQuery, {
        modelObserver: (value) => observations.push(value),
      });
      const model = modelFixture({ id: "claude-sonnet-5-6" });
      await expect(drain(run(requestFixture(), model))).resolves.toStrictEqual([
        noTokens,
        expected,
      ]);
      expect(observations).toStrictEqual([
        {
          selector: "claude-sonnet-5-6",
          canonicalModel: "claude-sonnet-5-5",
          contextWindow: 850_000,
          maxOutputTokens: 72_000,
        },
      ]);
    },
  );

  test.each([
    [
      "stops without any held call",
      noCapture,
      "end_turn",
      "completed",
      false,
      { type: "done", reason: "stop" },
    ],
    [
      "reports the output limit without any held call",
      noCapture,
      "max_tokens",
      "completed",
      false,
      { type: "done", reason: "length" },
    ],
    [
      "releases a literal pre-call only at deferral",
      preCapture,
      "tool_use",
      "tool_deferred",
      false,
      gateCall,
    ],
    [
      "releases a literal batch call at the hook stop",
      batchCapture,
      "tool_use",
      "hook_stopped",
      false,
      batchCall,
    ],
    [
      "does not release a pre-call at a hook stop without a batch",
      preCapture,
      "tool_use",
      "hook_stopped",
      false,
      protocolFailure("captured deferred calls but terminal_reason was hook_stopped"),
    ],
    [
      "does not release a batch call on completion",
      batchCapture,
      "end_turn",
      "completed",
      false,
      protocolFailure("captured deferred calls but terminal_reason was completed"),
    ],
    [
      "does not release a batch call at the output limit",
      batchCapture,
      "max_tokens",
      "hook_stopped",
      false,
      protocolFailure("captured deferred calls but terminal_reason was hook_stopped"),
    ],
    [
      "does not release a batch call at the context limit",
      batchCapture,
      "model_context_window_exceeded",
      "hook_stopped",
      false,
      protocolFailure("captured deferred calls but terminal_reason was hook_stopped"),
    ],
    [
      "rejects a deferral that captured nothing",
      noCapture,
      "tool_use",
      "tool_deferred",
      false,
      protocolFailure("tool handoff terminal result captured no calls"),
    ],
    [
      "rejects an empty stopped batch",
      emptyBatch,
      "tool_use",
      "hook_stopped",
      false,
      protocolFailure("stopped batch had no recoverable calls"),
    ],
    [
      "keeps the failed result instead of releasing a pre-call",
      preCapture,
      "tool_use",
      "tool_deferred",
      true,
      failedWith({ _tag: "SdkResultError", category: "provider", terminalReason: "tool_deferred" }),
    ],
    [
      "does not release a pre-call after an unmarked end turn",
      preCapture,
      "end_turn",
      undefined,
      false,
      protocolFailure("captured deferred calls but terminal_reason was missing"),
    ],
    [
      "does not release a pre-call on completion",
      preCapture,
      "end_turn",
      "completed",
      false,
      protocolFailure("captured deferred calls but terminal_reason was completed"),
    ],
  ] as const)("%s", async (_label, capture, stopReason, terminalReason, isError, expected) => {
    const sdk = scriptedQuery({
      steps: [
        capture,
        () =>
          resultMessage({
            stop_reason: stopReason,
            terminal_reason: terminalReason,
            is_error: isError,
            num_turns: 3,
          }),
        () => deferred,
      ],
    });
    const events = await drain(sdkRunner(sdk.runSdkQuery)(callRequest, sonnet));
    expect(events).toStrictEqual([{ type: "text_delta", text: "Ready." }, expected]);
    expect(sdk.pulls).toStrictEqual([
      { query: 0, step: 0 },
      { query: 0, step: 1 },
    ]);
    expect(sdk.returns).toStrictEqual([{ query: 0, aborted: true }]);
  });

  test.each([
    [
      "keeps a duplicate start in the same request and releases the held call",
      "msg-1",
      {
        type: "tool_calls",
        calls: [{ id: "tool-0", name: "read", arguments: { path: "fixture" } }],
      },
    ],
    [
      "rejects handoff after a distinct second model request",
      "msg-2",
      failedWith({ _tag: "SdkInternalContinuationError" }),
    ],
  ] as const)("%s", async (_label, secondID, terminal) => {
    const sdk = scriptedQuery({
      steps: [
        () => modelStart("msg-1"),
        heldStep,
        () => requestEnd,
        () => modelStart(secondID),
        () => deferred,
        () => clean,
      ],
    });
    await expect(
      drain(sdkRunner(sdk.runSdkQuery)(requestFixture(), sonnet)),
    ).resolves.toStrictEqual([
      noTokens,
      { type: "text_delta", text: "Holding a read." },
      noTokens,
      noTokens,
      terminal,
    ]);
    expect(sdk.pulls).toHaveLength(5);
    expect(sdk.returns).toStrictEqual([{ query: 0, aborted: true }]);
  });

  test.each([
    [
      "an empty SDK",
      [],
      [],
      {
        _tag: "SdkMissingResultError",
        message:
          "Claude Code stopped without a final result. Review completed work, then send `continue`.",
      },
    ],
    [
      "SDK EOF after capture",
      [heldStep],
      [{ type: "text_delta", text: "Holding a read." }],
      {
        _tag: "SdkMissingResultError",
        message:
          "Claude Code stopped without a final result. Review completed work, then send `continue`.",
      },
    ],
    [
      "a transport rejection after capture",
      [
        heldStep,
        () => {
          throw new Error("transport disconnected");
        },
      ],
      [{ type: "text_delta", text: "Holding a read." }],
      {
        _tag: "SdkQueryError",
        operation: "iterate",
        reason: { _tag: "Unclassified" },
        message: "Claude Code stopped mid-turn with an unexpected error.",
      },
    ],
  ] as const)("fails without a handoff for %s", async (_label, steps, prefix, problem) => {
    const sdk = scriptedQuery({ steps });
    const events = await drain(sdkRunner(sdk.runSdkQuery)(requestFixture(), sonnet));
    expect(events.slice(0, -1)).toStrictEqual(prefix);
    expect(failureOf(events.slice(-1))).toMatchObject(problem);
    expect(sdk.returns).toStrictEqual([{ query: 0, aborted: true }]);
  });

  test.each(["end_turn", "tool_use"])(
    "treats an uncaptured assistant tool block as retryable even with %s",
    async (stopReason) => {
      const sdk = scriptedQuery({
        steps: [
          () => modelStart("msg-1"),
          () => textDelta(checking),
          () => callBlock,
          () => resultMessage({ stop_reason: stopReason }),
        ],
      });
      await withStderr(async (writes) => {
        const result = await expectPiEvents(piTurn(sdkRunner(sdk.runSdkQuery)), [
          ...checkingEvents,
          ["error", "error"],
        ]);
        expect(result.content).toStrictEqual([{ type: "text", text: "I'm checking now." }]);
        expect(result.errorMessage).toBe(
          "The response stream was interrupted before Claude finished.",
        );
        expect(isRetryableAssistantError(result)).toBe(true);
        expect(writes).toStrictEqual([
          writeDiagnostic({
            kind: "stream-interrupted",
            errorTag: "SdkStreamInterruptedError",
            streamInterruption: "lost-tool-call",
          }),
        ]);
      });
    },
  );

  test("a plain end turn with no evidence of tool use keeps the partial reply and stops", async () => {
    const sdk = scriptedQuery({
      steps: [() => modelStart("msg-1"), () => textDelta(checking), () => clean],
    });
    const result = await expectPiEvents(piTurn(sdkRunner(sdk.runSdkQuery)), [
      ...checkingEvents,
      ["done", "stop"],
    ]);
    expect(result.content).toStrictEqual([{ type: "text", text: "I'm checking now." }]);
    expect(result.errorMessage).toBeUndefined();
  });

  test("two real model requests take precedence over retryable lost tool evidence", async () => {
    const sdk = scriptedQuery({
      steps: [
        () => modelStart("msg-1"),
        () => textDelta(checking),
        () => requestEnd,
        () => modelStart("msg-2"),
        () => callBlock,
        () => resultMessage({ stop_reason: "tool_use" }),
      ],
    });
    const events = await drain(sdkRunner(sdk.runSdkQuery)(requestFixture(), sonnet));
    expect(events).toStrictEqual([
      noTokens,
      { type: "text_delta", text: "I'm checking now." },
      noTokens,
      noTokens,
      noTokens,
      failedWith({ _tag: "SdkInternalContinuationError" }),
    ]);
    expect(sdk.returns).toStrictEqual([{ query: 0, aborted: true }]);
  });

  test.each([
    ["ends quietly", () => undefined],
    [
      "throws on abort",
      (signal: AbortSignal) => {
        signal.throwIfAborted();
      },
    ],
  ] as const)(
    "preserves the fallback tool-contract failure when the SDK %s",
    async (_label, exit) => {
      const fallback = Promise.withResolvers<() => ReturnType<SdkMcpToolDefinition["handler"]>>();
      const recordUsage = vi.fn<ReturnType<CacheDiagnosticTracker>>();
      const transitions: Array<boolean> = [];
      const createMcpServer: typeof createSdkMcpServer = (options) => {
        const tool = options.tools?.[0];
        assert(tool?.name === "read");
        fallback.resolve(async () => tool.handler({ path: "fixture" }, {}));
        return createSdkMcpServer(options);
      };
      const query = vi.fn<RunSdkQuery>(async function* (params) {
        yield { type: "system", subtype: "init", claude_code_version: "2.1.317" };
        await captureRead(params);
        const callFallback = await fallback.promise;
        const signal = params.options?.abortController?.signal;
        assert(signal);
        transitions.push(signal.aborted);
        const reply = callFallback();
        transitions.push(signal.aborted);
        await reply;
        exit(signal);
      });
      const events = await drain(
        sdkRunner(query, { createMcpServer, cacheDiagnostics: () => recordUsage })(
          requestFixture(),
          sonnet,
        ),
      );
      expect(failureOf(events)).toMatchObject({
        _tag: "SdkResultError",
        category: "tool-contract",
        terminalReason: "tool_deferred_unavailable",
      });
      expect(query).toHaveBeenCalledTimes(1);
      expect(transitions).toStrictEqual([false, true]);
      expect(recordUsage.mock.calls).toStrictEqual([
        [
          undefined,
          {
            query: {
              outcome: "failed",
              models: [],
              modelEntriesOmitted: 0,
              modelRequests: 0,
              fallbackCalls: 1,
              assistantToolUses: 0,
              errorToolResults: 0,
              maxAssistantToolUses: 0,
              invalidGatewayCalls: 0,
              unexpectedToolCalls: 0,
              uncapturedBatchCalls: 0,
              sdkRejectedCalls: 0,
            },
          },
        ],
      ]);
    },
  );
});

const folderError =
  "This session's folder is missing or unreadable. Restart Pi from an existing folder and resume it.";
const namingError = "Two tools share a name, or one has none, so nothing was sent to Claude.";
const schemaError = "A tool's parameter schema cannot be sent to Claude, so nothing was sent.";
const readTool = {
  name: "private-tool",
  description: "private-description",
  parameters: Type.Object({ value: Type.String() }),
};
const unenumerableTools: AgentRequest["tools"] = [readTool];
Object.defineProperty(unenumerableTools, 0, {
  get(): never {
    throw new Error("private-schema");
  },
});

describe("Claude SDK query options", () => {
  test("requests verbatim prompts with the eight-turn ceiling and the smaller caller output cap even without tools", async () => {
    const sdk = scriptedQuery({ steps: [() => clean] });
    const { options } = await capturedParameters(
      requestFixture({ tools: [], toolNames: new Set() }),
      { ...modelFixture({ id: "claude-sonnet-5-6", reasoning: true }), maxTokens: 128_000 },
      { maxTokens: 37 },
      { claudeExecutable: "/offline/claude", sdkEnvironment: {}, runSdkQuery: sdk.runSdkQuery },
    );
    expect(sdk.calls).toHaveLength(1);
    expect(options?.mcpServers).toBeUndefined();
    expect(options?.maxTurns).toBe(8);
    expect(options?.verbatimPrompts).toBe(true);
    expect(options?.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("37");
  });

  const haiku = {
    ...modelFixture({ id: "claude-haiku-4-5-20251001", reasoning: true }),
    maxTokens: 32_000,
  };
  const adaptive = modelFixture({ id: "claude-sonnet-5-6", reasoning: true });
  test.each([
    ["Haiku", haiku, { thinking: { type: "enabled", budgetTokens: 1024 } }],
    ["Sonnet", adaptive, { effort: "low" }],
  ] as const)(
    "omits reasoning settings when %s does not support reasoning",
    async (_, model, expected) => {
      const requested = { reasoning: "minimal" } as const;
      const disabled = await capturedParameters(
        requestFixture(),
        { ...model, reasoning: false },
        requested,
      );
      const enabled = await capturedParameters(requestFixture(), model, requested);
      expect(disabled.options).toBeDefined();
      expect(disabled.options).not.toHaveProperty("thinking");
      expect(disabled.options).not.toHaveProperty("effort");
      expect(enabled.options).toMatchObject(expected);
    },
  );

  test.each([
    ["no level", {}, { type: "disabled" }],
    ["minimal default", { reasoning: "minimal" }, { type: "enabled", budgetTokens: 1024 }],
    ["low default", { reasoning: "low" }, { type: "enabled", budgetTokens: 2048 }],
    ["medium default", { reasoning: "medium" }, { type: "enabled", budgetTokens: 8192 }],
    ["high default", { reasoning: "high" }, { type: "enabled", budgetTokens: 16_384 }],
    [
      "xhigh using the caller's high budget",
      { reasoning: "xhigh", thinkingBudgets: { high: 9191 } },
      { type: "enabled", budgetTokens: 9191 },
    ],
    [
      "max using the caller's high budget",
      { reasoning: "max", thinkingBudgets: { high: 9292 } },
      { type: "enabled", budgetTokens: 9292 },
    ],
    [
      "rounding a finite caller budget down",
      { reasoning: "low", thinkingBudgets: { low: 5300.9, medium: 7900 } },
      { type: "enabled", budgetTokens: 5300 },
    ],
    [
      "clamping below the minimum",
      { reasoning: "medium", thinkingBudgets: { medium: 1023 } },
      { type: "enabled", budgetTokens: 1024 },
    ],
    [
      "clamping above the maximum",
      { reasoning: "high", thinkingBudgets: { high: 30_977 } },
      { type: "enabled", budgetTokens: 30_976 },
    ],
    [
      "ignoring NaN",
      { reasoning: "high", thinkingBudgets: { high: Number.NaN } },
      { type: "enabled", budgetTokens: 16_384 },
    ],
    [
      "ignoring positive infinity",
      { reasoning: "medium", thinkingBudgets: { medium: Number.POSITIVE_INFINITY } },
      { type: "enabled", budgetTokens: 8192 },
    ],
    [
      "ignoring negative infinity",
      { reasoning: "low", thinkingBudgets: { low: Number.NEGATIVE_INFINITY } },
      { type: "enabled", budgetTokens: 2048 },
    ],
  ] as const)("sends the manual thinking setting for %s", async (_label, requested, expected) => {
    const { options } = await capturedParameters(requestFixture(), haiku, requested);
    expect(options?.thinking).toStrictEqual(expected);
    expect(options?.effort).toBeUndefined();
  });

  test.each([
    ["no level", {}, undefined],
    ["minimal", { reasoning: "minimal", thinkingBudgets: { minimal: 4300 } }, "low"],
    ["max", { reasoning: "max", thinkingBudgets: { high: 5100 } }, "max"],
  ] as const)(
    "uses effort instead of manual thinking on a Sonnet model with %s",
    async (_label, requested, effort) => {
      const { options } = await capturedParameters(requestFixture(), adaptive, requested);
      expect(options?.effort).toBe(effort);
      expect(options?.thinking).toBeUndefined();
    },
  );
});

describe("Claude SDK startup", () => {
  test("refuses a file as the working directory and hands through the real directory unchanged", async () => {
    await withWorkspace(async ({ cwd }) => {
      const file = join(cwd, "private-worktree");
      await writeFile(file, "offline fixture");
      const location = vi.spyOn(process, "cwd").mockReturnValue(file);
      const sdk = scriptedQuery({ steps: [() => clean] });
      try {
        await withStderr(async (writes) => {
          const run = sdkRunner(sdk.runSdkQuery);
          const result = await expectPiEvents(piTurn(run), [["start"], ["error", "error"]]);
          expect(result.errorMessage).toBe(folderError);
          expect(result.content).toStrictEqual([]);
          expect(isRetryableAssistantError(result)).toBe(false);
          expect(sdk.calls).toStrictEqual([]);
          expect(writes).toStrictEqual([
            writeDiagnostic({ kind: "provider", errorTag: "SdkQueryError", operation: "start" }),
          ]);
          location.mockReturnValue(cwd);
          await expectPiEvents(piTurn(run), [["start"], ["done", "stop"]]);
          expect(sdk.calls).toHaveLength(1);
          expect(sdk.calls[0]?.options?.cwd).toBe(cwd);
        });
      } finally {
        location.mockRestore();
      }
    });
  });

  test("continues to the SDK when an individual schema can degrade safely", async () => {
    const sdk = scriptedQuery({ steps: [() => clean] });
    await withStderr(async (writes) => {
      const request = requestFixture({
        tools: [
          { name: "turn-degraded-tool", description: "Synthetic tool", parameters: Type.String() },
        ],
      });
      const run = sdkRunner(sdk.runSdkQuery);
      await expectPiEvents(
        piTurn((_request, model, options) => run(request, model, options)),
        [["start"], ["done", "stop"]],
      );
      expect(sdk.calls).toHaveLength(1);
      expect(sdk.calls[0]?.options?.allowedTools).toStrictEqual(["mcp__pi__*"]);
      expect(writes.every((line) => !line.startsWith("[claude-error] "))).toBe(true);
    });
  });

  test.each([
    ["an empty name", [{ ...readTool, name: "" }], "naming", namingError],
    ["duplicate names", [readTool, readTool], "naming", namingError],
    ["a catalog that cannot be read", unenumerableTools, "schema", schemaError],
  ] as const)("does not open the SDK for %s", async (_label, tools, toolContract, errorMessage) => {
    await withStderr(async (writes) => {
      const sdk = scriptedQuery({ steps: [() => clean] });
      const run = sdkRunner(sdk.runSdkQuery);
      const result = await expectPiEvents(
        piTurn((_request, model, options) => run(requestFixture({ tools }), model, options)),
        [["start"], ["error", "error"]],
      );
      expect(result.errorMessage).toBe(errorMessage);
      expect(result.content).toStrictEqual([]);
      expect(sdk.calls).toStrictEqual([]);
      expect(writes).toStrictEqual([
        writeDiagnostic({ kind: "tool-contract", errorTag: "SdkToolContractError", toolContract }),
      ]);
    });
  });
});
