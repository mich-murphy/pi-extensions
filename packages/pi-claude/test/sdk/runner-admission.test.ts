import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { assert, describe, expect, test, vi } from "vitest";
import type { CacheUsageMetadata } from "../../cache-tracker";
import { createClaudeAgentSdkRunner } from "../../sdk/runner";
import type { RunSdkQuery } from "../../sdk/runner";
import { drain, requestFixture, resultMessage, sonnet, streamEvent } from "../fixtures";
import { capturedParameters, failureOf, runTurn } from "../runner-fixture";
import { scriptedQuery } from "../support/sdk";
import { withWorkspace } from "../support/workspace";

function iteratorThatCannotOpen(beforeFailure?: () => void) {
  return {
    [Symbol.asyncIterator](): AsyncIterator<unknown> {
      beforeFailure?.();
      throw new Error("private iterator admission failure");
    },
  };
}

describe("SDK query admission", () => {
  test("does not open Claude if the caller aborts while the replacement is being read", async () => {
    const caller = new AbortController();
    const sdk = scriptedQuery({ steps: [() => resultMessage()] });
    const request = requestFixture();
    const events = await runTurn(sdk.runSdkQuery, request, {
      sdkEnvironment: {},
      signal: caller.signal,
      onPayload: () => ({
        promptBlocks: request.promptBlocks,
        get cacheBreakpoints() {
          caller.abort();
          return request.cacheBreakpoints;
        },
      }),
    });
    expect(events).toMatchObject([
      { type: "failed", error: { operation: "start", reason: { _tag: "Cancelled" } } },
    ]);
    expect(sdk.calls).toStrictEqual([]);
  });

  test("exposes the startup cause when the session directory is a file", async () => {
    await withWorkspace(async ({ cwd }) => {
      const file = join(cwd, "not-a-directory");
      await writeFile(file, "offline fixture");
      const location = vi.spyOn(process, "cwd").mockReturnValue(file);
      const sdk = scriptedQuery({ steps: [] });
      try {
        const events = await runTurn(sdk.runSdkQuery, requestFixture(), { sdkEnvironment: {} });
        expect(failureOf(events)).toMatchObject({
          operation: "start",
          reason: { _tag: "WorkingDirectoryUnavailable" },
          cause: { message: "Session working directory is not a directory" },
        });
        expect(sdk.calls).toStrictEqual([]);
      } finally {
        location.mockRestore();
      }
    });
  });

  test("reports an iterator-open failure and aborts the SDK transport", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const records: Array<CacheUsageMetadata | undefined> = [];
    const query: RunSdkQuery = ({ options }) => {
      signals.push(options?.abortController?.signal);
      return iteratorThatCannotOpen();
    };
    const events = await runTurn(query, requestFixture(), {
      sdkEnvironment: {},
      cacheDiagnostics: () => (_usage, data) => void records.push(data),
    });
    expect(events).toMatchObject([
      { type: "failed", error: { operation: "iterate", reason: { _tag: "Unclassified" } } },
    ]);
    expect(signals.map((signal) => signal?.aborted)).toStrictEqual([true]);
    expect(records).toMatchObject([{ query: { outcome: "failed", modelRequests: 0 } }]);
  });

  test("classifies an iterator-open failure after caller abort as cancellation", async () => {
    const caller = new AbortController();
    const query: RunSdkQuery = () =>
      iteratorThatCannotOpen(() => {
        caller.abort();
      });
    await expect(
      runTurn(query, requestFixture(), {
        sdkEnvironment: {},
        signal: caller.signal,
      }),
    ).resolves.toMatchObject([
      { type: "failed", error: { operation: "iterate", reason: { _tag: "Cancelled" } } },
    ]);
  });

  test.each([{}, { validationRecovery: "pi-tool-loop" }] as const)(
    "keeps the tool handoff failure if opening the SDK throws after fallback (%j)",
    async (policy) => {
      const callbacks: Array<() => void> = [];
      const query: RunSdkQuery = () =>
        iteratorThatCannotOpen(() => {
          const [fallback] = callbacks;
          assert(fallback);
          fallback();
        });
      const run = createClaudeAgentSdkRunner({
        ...policy,
        claudeExecutable: "/offline/claude",
        sdkEnvironment: {},
        runSdkQuery: query,
        createMcpServer(config) {
          const tool = config.tools?.[0];
          assert(tool);
          callbacks.push(() => {
            void tool.handler({}, {});
          });
          return createSdkMcpServer(config);
        },
      });
      await expect(drain(run(requestFixture(), sonnet))).resolves.toMatchObject([
        { type: "failed", error: { _tag: "SdkResultError", category: "tool-contract" } },
      ]);
    },
  );

  test.each([
    [{}, undefined],
    [{ maxTokens: 0 }, undefined],
    [{ maxTokens: 1 }, "1"],
    [{ maxTokens: 1.9 }, "1"],
    [{ maxTokens: Number.POSITIVE_INFINITY }, undefined],
  ] as const)("sets the SDK output cap for %j to %s", async (input, expected) => {
    const options = await capturedParameters(requestFixture(), sonnet, input);
    expect(options.options?.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe(expected);
  });

  test("reports the canonical observed model in terminal cache diagnostics", async () => {
    const sdk = scriptedQuery({
      steps: [
        () =>
          streamEvent({
            type: "message_start",
            message: { id: "one", model: "claude-sonnet-5-6", usage: { input_tokens: 3 } },
          }),
        () => resultMessage(),
      ],
    });
    const report = vi.fn<(usage: unknown, data: CacheUsageMetadata | undefined) => void>();
    const events = await runTurn(sdk.runSdkQuery, requestFixture(), {
      sdkEnvironment: {},
      cacheDiagnostics: () => report,
    });
    expect(events.at(-1)).toStrictEqual({ type: "done", reason: "stop" });
    expect(report.mock.calls[0]?.[1]).toMatchObject({ observedModel: "claude-sonnet-5-6" });
  });
});
