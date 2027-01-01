import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { CacheUsageMetadata } from "../../cache-tracker";
import { createClaudeAgentSdkRunner } from "../../sdk/runner";
import {
  drain,
  modelFixture,
  requestFixture,
  resultMessage,
  sonnet,
  streamEvent,
} from "../fixtures";
import { capturedParameters, failureOf, runTurn } from "../runner-fixture";
import { scriptedQuery } from "../support/sdk";
import { withWorkspace } from "../support/workspace";

const totals = {
  input_tokens: 21,
  output_tokens: 5,
  cache_read_input_tokens: 8,
  cache_creation_input_tokens: 13,
};

function started() {
  return streamEvent({ type: "message_start", message: { id: "fixture", usage: totals } });
}

describe("SDK runner accounting", () => {
  test.each([
    ["input", { input_tokens: 22 }, { input: 22 }],
    ["output", { output_tokens: 6 }, { output: 6 }],
    ["cache read", { cache_read_input_tokens: 9 }, { cacheRead: 9 }],
    ["cache write", { cache_creation_input_tokens: 14 }, { cacheWrite: 14 }],
  ] as const)(
    "publishes a terminal update when only %s changes",
    async (_label, update, expected) => {
      const sdk = scriptedQuery({
        steps: [started, () => resultMessage({ usage: { ...totals, ...update } })],
      });
      const events = await runTurn(sdk.runSdkQuery, requestFixture(), { sdkEnvironment: {} });
      expect(events.map(({ type }) => type)).toStrictEqual(["usage", "usage", "done"]);
      expect(events[1]).toMatchObject({ type: "usage", usage: expected });
    },
  );

  test("retains the reported unknown API error when later usage has no error field", async () => {
    const reports: Array<CacheUsageMetadata | undefined> = [];
    const sdk = scriptedQuery({
      steps: [
        () => ({ type: "assistant", error: "unknown", message: { usage: totals } }),
        () => ({ type: "assistant", message: { usage: totals } }),
        () => resultMessage({ is_error: true, terminal_reason: "api_error" }),
      ],
    });
    await runTurn(sdk.runSdkQuery, requestFixture(), {
      sdkEnvironment: {},
      cacheDiagnostics: () => (_usage, data) => {
        reports.push(data);
      },
    });
    expect(reports).toMatchObject([{ query: { apiError: "unknown" } }]);
  });

  test("preserves caller cancellation before the request is instrumented", async () => {
    const sdk = scriptedQuery({ steps: [() => resultMessage()] });
    const cancellation = new Error("caller switched session");
    let payloads = 0;
    const stopped = await runTurn(sdk.runSdkQuery, requestFixture(), {
      sdkEnvironment: {},
      signal: AbortSignal.abort(cancellation),
      onPayload: () => {
        payloads++;
      },
    });
    const failure = failureOf(stopped);
    expect(failure).toMatchObject({
      operation: "start",
      reason: { _tag: "Cancelled" },
      cause: cancellation,
    });
    expect(payloads).toBe(0);
    expect(sdk.calls).toStrictEqual([]);
  });
});

describe("SDK request options", () => {
  test("resolves a runnable Claude from PATH when no executable was injected", async () => {
    await withWorkspace(async ({ cwd }) => {
      const path = join(cwd, "claude");
      await writeFile(path, "offline fixture; the fake SDK does not execute it");
      await chmod(path, 0o700);
      const sdk = scriptedQuery({ steps: [() => resultMessage()] });
      const runner = createClaudeAgentSdkRunner({
        sdkEnvironment: { PATH: cwd },
        runSdkQuery: sdk.runSdkQuery,
      });
      await expect(drain(runner(requestFixture(), sonnet))).resolves.toStrictEqual([
        { type: "done", reason: "stop" },
      ]);
      const options = sdk.calls[0]?.options;
      expect(options?.pathToClaudeCodeExecutable).toBe(path);
      expect(options?.verbatimPrompts).toBe(true);
      expect(options?.includePartialMessages).toBe(true);
      expect(options?.title).toMatch(/Pi.*turn/iu);
    });
  });

  test("leaves older Haiku reasoning enabled with its default budget when no overrides were supplied", async () => {
    const haiku = modelFixture({ id: "claude-haiku-4-5", reasoning: true });
    const params = await capturedParameters(requestFixture(), haiku, { reasoning: "medium" });
    expect(params.options?.thinking).toStrictEqual({ type: "enabled", budgetTokens: 8192 });
  });
});
