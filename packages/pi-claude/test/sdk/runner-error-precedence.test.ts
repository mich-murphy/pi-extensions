import { assert, describe, expect, test } from "vitest";
import { createClaudeAgentSdkRunner } from "../../sdk/runner";
import {
  deliverToolUse,
  drain,
  installedHook,
  requestFixture,
  resultMessage,
  sonnet,
  streamEvent,
  textDelta,
} from "../fixtures";
import { capturedParameters, failureOf, runTurn } from "../runner-fixture";
import type { SdkQueryParameters } from "../runner-fixture";
import { scriptedQuery } from "../support/sdk";

const completed = resultMessage({ usage: { input_tokens: 24, output_tokens: 1 } });
const oldInit = { type: "system", subtype: "init", claude_code_version: "2.1.316" };
const lateUsage = streamEvent({
  type: "message_start",
  message: { id: "late", usage: { input_tokens: 12 } },
});

function started(id: string) {
  return streamEvent({ type: "message_start", message: { id, usage: { input_tokens: 12 } } });
}

async function rejectGatewayInput(params: SdkQueryParameters) {
  await deliverToolUse(installedHook(params), { id: "invalid", input: {} });
}

function reportUncapturedRead(input: Readonly<Record<string, string>>) {
  return async ({ options }: SdkQueryParameters) => {
    const postBatch = options?.hooks?.PostToolBatch?.[0]?.hooks?.[0];
    assert(postBatch);
    await postBatch(
      {
        hook_event_name: "PostToolBatch",
        session_id: "offline",
        cwd: "/",
        transcript_path: "/dev/null",
        tool_calls: [{ tool_use_id: "uncaptured", tool_name: "mcp__pi__read", tool_input: input }],
      },
      undefined,
      { signal: new AbortController().signal },
    );
  };
}

describe("Claude SDK terminal precedence", () => {
  test.each([
    ["an older Claude Code init", oldInit],
    ["a text delta", textDelta("late text")],
    ["a usage frame", lateUsage],
    ["a successful result", completed],
  ])("keeps caller cancellation when its observer receives %s", async (_name, frame) => {
    const parent = new AbortController();
    const sdk = scriptedQuery({ steps: [() => frame, () => textDelta("unread")] });
    const observed: Array<unknown> = [];
    const events = await runTurn(sdk.runSdkQuery, requestFixture(), {
      sdkEnvironment: {},
      signal: parent.signal,
      onProviderStreamEvent(event) {
        observed.push(event);
        parent.abort(new Error("offline cancellation fixture"));
      },
    });
    expect(failureOf(events)).toMatchObject({
      _tag: "SdkQueryError",
      operation: "iterate",
      reason: { _tag: "Cancelled" },
      message: "The request was cancelled.",
    });
    expect(observed).toStrictEqual([frame]);
    expect(sdk.pulls).toStrictEqual([{ query: 0, step: 0 }]);
    expect(sdk.returns).toStrictEqual([{ query: 0, aborted: true }]);
  });

  test("reports why an older Claude Code executable stopped an otherwise active turn", async () => {
    const sdk = scriptedQuery({ steps: [() => oldInit] });
    const events = await runTurn(sdk.runSdkQuery, requestFixture(), { sdkEnvironment: {} });
    expect(failureOf(events)).toMatchObject({
      _tag: "SdkQueryError",
      operation: "iterate",
      reason: { _tag: "ClaudeCodeTooOld", version: "2.1.316" },
      cause: { message: "Claude Code is older than the supported minimum" },
    });
  });

  test("reports how to resolve a missing executable without attempting a query", async () => {
    const sdk = scriptedQuery({ steps: [] });
    const run = createClaudeAgentSdkRunner({ sdkEnvironment: {}, runSdkQuery: sdk.runSdkQuery });
    const events = await drain(run(requestFixture(), sonnet));
    expect(failureOf(events)).toMatchObject({
      _tag: "SdkQueryError",
      operation: "start",
      reason: { _tag: "ExecutableNotFound" },
      cause: { message: "claude executable not found" },
    });
    expect(sdk.calls).toStrictEqual([]);
  });

  test("keeps a provider refusal on a turn that made two model requests", async () => {
    const sdk = scriptedQuery({
      steps: [
        () => started("first"),
        () => streamEvent({ type: "message_delta", usage: {}, delta: { stop_reason: "end_turn" } }),
        () => started("second"),
        () => resultMessage({ is_error: true, terminal_reason: "blocking_limit" }),
      ],
    });
    const events = await runTurn(sdk.runSdkQuery, requestFixture(), { sdkEnvironment: {} });
    expect(events.at(-1)).toMatchObject({
      type: "failed",
      error: { _tag: "SdkResultError", category: "usage-limit", terminalReason: "blocking_limit" },
    });
  });

  test.each([
    ["on its own", async () => undefined],
    ["with invalid Pi input", rejectGatewayInput],
    ["with a valid call missing its handoff", reportUncapturedRead({ path: "/offline" })],
    ["with invalid input rejected by the SDK", reportUncapturedRead({})],
  ] as const)(
    "an unexpected call %s prevents publishing the next SDK frame",
    async (_name, second) => {
      const sdk = scriptedQuery({
        steps: [
          async (params) => {
            await deliverToolUse(installedHook(params), {
              id: "tool_unexpected",
              input: {},
              toolName: "unexpected",
            });
            await second(params);
            return textDelta("should not reach the caller");
          },
        ],
      });
      const run = createClaudeAgentSdkRunner({
        claudeExecutable: "/offline/claude",
        sdkEnvironment: {},
        runSdkQuery: sdk.runSdkQuery,
      });
      const events = await drain(run(requestFixture(), sonnet));
      expect(failureOf(events)).toMatchObject({
        _tag: "SdkResultError",
        category: "tool-contract",
        terminalReason: "tool_deferred_unavailable",
      });
      expect(sdk.pulls).toStrictEqual([{ query: 0, step: 0 }]);
    },
  );
});

function retryOptions(maxRetries: number | undefined) {
  return maxRetries === undefined ? {} : { maxRetries };
}

describe("Claude SDK retry environment", () => {
  test.each([
    [undefined, "0"],
    [0, "0"],
    [-0, "0"],
    [0.5, "0"],
    [2.9, "2"],
    [-0.5, "0"],
    [-3, "0"],
    [Number.NaN, "0"],
    [Number.POSITIVE_INFINITY, "0"],
    [Number.NEGATIVE_INFINITY, "0"],
  ])("passes the retry limit %s to Claude as %s", async (maxRetries, expected) => {
    const params = await capturedParameters(requestFixture(), sonnet, retryOptions(maxRetries));
    expect(params.options?.env?.CLAUDE_CODE_MAX_RETRIES).toBe(expected);
  });
});
