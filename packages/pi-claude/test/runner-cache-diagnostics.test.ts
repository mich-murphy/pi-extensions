import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import type { CacheDiagnostic } from "../cache-tracker";
import { createCacheDiagnosticTracker } from "../cache-tracker";
import type { RunSdkQuery } from "../sdk/runner";
import {
  deliverToolUse,
  installedHook,
  requestFixture,
  resultMessage,
  streamEvent,
} from "./fixtures";
import { queryWith, runTurn } from "./runner-fixture";

const INVALID_CALL = { name: "pi_call", arguments: {} };

async function diagnose(...messages: ReadonlyArray<unknown>): Promise<Array<CacheDiagnostic>> {
  return diagnoseQuery(queryWith([], ...messages));
}

async function diagnoseQuery(runSdkQuery: RunSdkQuery): Promise<Array<CacheDiagnostic>> {
  const diagnostics: Array<CacheDiagnostic> = [];
  await runTurn(runSdkQuery, requestFixture({ cacheBreakpoints: [0] }), {
    cacheDiagnostics: Effect.runSync(
      createCacheDiagnosticTracker((diagnostic) => {
        diagnostics.push(diagnostic);
      }),
    ),
  });

  return diagnostics;
}

describe("cache diagnostics", () => {
  const usage = streamEvent({
    type: "message_delta",
    usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 95 },
  });

  test("records the request and the final usage of a completed turn", async () => {
    await expect(diagnose(usage, resultMessage())).resolves.toMatchObject([
      { type: "request", turn: 1, model: "claude/claude-sonnet", breakpoints: [0] },
      { type: "usage", turn: 1, input: 5, cacheRead: 95, cacheReadPercent: 95 },
    ]);
  });

  test("records internal round-trips, side-model totals and error results without any payloads", async () => {
    const diagnostics = await diagnoseQuery(async function* fakeQuery(params) {
      const hook = installedHook(params);
      await deliverToolUse(hook, { id: "private denied id", input: INVALID_CALL });
      await deliverToolUse(hook, {
        id: "private top id",
        toolName: "private tool",
        input: { secret: true },
      });
      yield streamEvent({
        type: "content_block_start",
        content_block: { type: "tool_use", name: "private tool" },
      });
      yield {
        type: "assistant",
        message: {
          usage: { input_tokens: 5 },
          content: [
            { type: "tool_use", name: "private name", input: { secret: true } },
            { type: "tool_use", name: "private name2", input: {} },
          ],
        },
        error: "rate_limit",
      };
      yield {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              is_error: true,
              content: "private error",
              tool_use_id: "private id",
            },
            { type: "tool_result", is_error: false, content: "private success" },
          ],
        },
        tool_use_result: { private: "output" },
      };
      yield {
        type: "assistant",
        message: {
          usage: { input_tokens: 8 },
          content: [{ type: "tool_use", input: { private: true } }],
        },
        error: "authentication_failed",
      };
      yield resultMessage({
        num_turns: 3,
        usage: { input_tokens: 20, cache_read_input_tokens: 100 },
        modelUsage: {
          sonnet: { inputTokens: 20, cacheReadInputTokens: 100, cacheCreationInputTokens: 0 },
          "private custom routing": {
            inputTokens: 7,
            cacheReadInputTokens: 8,
            cacheCreationInputTokens: 9,
          },
        },
      });
    });

    expect(diagnostics.at(-1)).toMatchObject({
      type: "usage",
      input: 20,
      cacheRead: 100,
      promptTokens: 120,
      query: {
        outcome: "failed",
        numTurns: 3,
        models: [
          { model: "sonnet", promptTokens: 120 },
          { model: "unknown-2", promptTokens: 24 },
        ],
        apiError: "authentication_failed",
        assistantToolUses: 3,
        maxAssistantToolUses: 2,
        errorToolResults: 1,
        invalidGatewayCalls: 0,
        unexpectedToolCalls: 2,
        fallbackCalls: 0,
      },
    });
    expect(JSON.stringify(diagnostics)).not.toContain("private");
  });

  test("records safe diagnostics when the query ends without a result or usage", async () => {
    const diagnostics = await diagnoseQuery(async function* () {
      yield { type: "system", private: "ignored" };
    });
    expect(diagnostics).toMatchObject([
      { type: "request" },
      { type: "query", query: { outcome: "failed" } },
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain("private");
  });
});
