import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { Effect } from "effect";
import { assert, describe, expect, test, vi } from "vitest";
import { createAgentSdkStream } from "../bridge";
import type { CacheDiagnostic } from "../cache-tracker";
import { createCacheDiagnosticTracker } from "../cache-tracker";
import type { SdkQueryError, SdkTurnFailure } from "../sdk/errors";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { RunSdkQuery } from "../sdk/runner";
import {
  contextFixture,
  deliverToolUses,
  drain,
  installedHook,
  requestFixture,
  resultMessage,
  sonnet,
  streamEvent,
  textDelta,
} from "./fixtures";
import {
  capturedParameters,
  expectResultFailure,
  failureOf,
  queryWith,
  runTurn,
  toolUses,
} from "./runner-fixture";
import type { SdkQueryParameters } from "./runner-fixture";

const DEFERRED = resultMessage({ stop_reason: "tool_deferred" });

const READ_PACKAGE = { name: "read", arguments: { path: "package.json" } };

type FallbackEnding = "clean-result" | "clean-eof" | "rejection";

async function* fallbackEnding(ending: FallbackEnding, params: SdkQueryParameters) {
  if (ending === "clean-result") {
    yield DEFERRED;
  }

  if (ending === "rejection") {
    params.options?.abortController?.signal.throwIfAborted();
  }
}

function expectQueryFailure(
  error: SdkTurnFailure,
  operation: SdkQueryError["operation"],
  reason: SdkQueryError["reason"],
): void {
  expect(error._tag).toBe("SdkQueryError");
  expect(error).toMatchObject({ operation, reason });
}

describe("turn streaming", () => {
  test("clears per-call cache splits from cumulative diagnostics and Pi usage when terminal split is absent", async () => {
    const diagnostics: Array<CacheDiagnostic> = [];

    const run = createClaudeAgentSdkRunner({
      claudeExecutable: "/usr/bin/claude",
      runSdkQuery: queryWith(
        [],
        streamEvent({
          type: "message_start",
          message: {
            usage: {
              input_tokens: 10,
              cache_creation_input_tokens: 7,
              cache_creation: { ephemeral_1h_input_tokens: 7, ephemeral_5m_input_tokens: 0 },
            },
          },
        }),
        streamEvent({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: {} }),
        streamEvent({
          type: "message_start",
          message: {
            usage: {
              input_tokens: 20,
              cache_creation_input_tokens: 3,
              cache_creation: { ephemeral_1h_input_tokens: 3, ephemeral_5m_input_tokens: 0 },
            },
          },
        }),
        resultMessage({
          num_turns: 2,
          usage: { input_tokens: 30, cache_creation_input_tokens: 10 },
        }),
      ),
      cacheDiagnostics: Effect.runSync(
        createCacheDiagnosticTracker((record) => diagnostics.push(record)),
      ),
    });

    const events = await drain(
      createAgentSdkStream({
        model: sonnet,
        context: contextFixture({ messages: [] }),
        options: {},
        run,
      }),
    );

    const terminal = events.at(-1);
    assert(terminal?.type === "error");
    expect(terminal.error.usage).toMatchObject({ input: 30, cacheWrite: 10 });
    expect(terminal.error.usage).not.toHaveProperty("cacheWrite1h");
    expect(diagnostics.at(-1)).toMatchObject({
      type: "usage",
      cacheWrite: 10,
      query: { numTurns: 2 },
    });
    expect(diagnostics.at(-1)).not.toHaveProperty("cacheWrite1h");
    expect(diagnostics.at(-1)).not.toHaveProperty("cacheWrite5m");
  });

  test("does not repeat terminal usage that matches the last streamed totals", async () => {
    const finalUsage = { input_tokens: 8, output_tokens: 3 };

    const events = await runTurn(
      queryWith(
        [],
        streamEvent({ type: "message_delta", usage: finalUsage }),
        resultMessage({ usage: finalUsage }),
      ),
    );

    expect(events).toStrictEqual([
      { type: "usage", usage: { input: 8, output: 3, cacheRead: 0, cacheWrite: 0 } },
      { type: "done", reason: "stop" },
    ]);
  });
});

function capturingFallback(capture: (fallback: () => Promise<void>) => void) {
  const createMcpServer: typeof createSdkMcpServer = (options) => {
    for (const tool of options.tools ?? []) {
      capture(async () => {
        await tool.handler({ path: "package.json" }, { signal: new AbortController().signal });
      });
    }

    return createSdkMcpServer(options);
  };

  return createMcpServer;
}

describe("deferred tool calls", () => {
  test.each(["clean-eof", "rejection"] as const)(
    "fails closed and aborts if the SDK executes the MCP fallback (%s)",
    async (ending) => {
      let fallback: (() => Promise<void>) | undefined;

      const createMcpServer = capturingFallback((captured) => {
        fallback = captured;
      });

      const records: Array<CacheDiagnostic> = [];
      {
        const events = await runTurn(
          async function* fakeQuery(params) {
            await deliverToolUses(installedHook(params), toolUses([READ_PACKAGE]));
            assert(fallback !== undefined);
            await fallback();
            expect(params.options?.abortController?.signal.aborted).toBe(true);
            yield* fallbackEnding(ending, params);
          },
          requestFixture(),
          {
            createMcpServer,
            cacheDiagnostics: Effect.runSync(
              createCacheDiagnosticTracker((record) => records.push(record)),
            ),
          },
        );

        expectResultFailure(failureOf(events), {
          terminalReason: "tool_deferred_unavailable",
          category: "tool-contract",
        });
        expect(records.at(-1)).toMatchObject({
          type: "query",
          query: { outcome: "failed", fallbackCalls: 1 },
        });
      }
    },
  );

  test("rejects tool_deferred when the hook captured no Pi call", async () => {
    const error = failureOf(await runTurn(queryWith([], DEFERRED)));

    expect(error._tag).toBe("SdkProtocolError");
    expect(error.message).toContain("tool handoff terminal result captured no calls");
  });

  test("rejects a captured Pi call unless the result confirms tool_deferred", async () => {
    const unconfirmed = resultMessage();
    const confirmedOther = resultMessage({ terminal_reason: "completed" });

    const missing = failureOf(await runTurn(queryWith([READ_PACKAGE], unconfirmed)));
    const completed = failureOf(await runTurn(queryWith([READ_PACKAGE], confirmedOther)));

    expect(missing._tag).toBe("SdkProtocolError");
    expect(missing.message).toContain("terminal_reason was missing");
    expect(completed.message).toContain("terminal_reason was completed");
  });
});

describe("turn failures", () => {
  test("rejects an unavailable working directory (not-directory) before opening the SDK", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-sdk-cwd-"));
    const cwd = join(root, "private-worktree");

    writeFileSync(cwd, "not a directory");
    const spy = vi.spyOn(process, "cwd").mockReturnValue(cwd);

    const query = vi.fn<RunSdkQuery>(queryWith([], resultMessage()));

    try {
      const error = failureOf(await runTurn(query));
      expect(query).not.toHaveBeenCalled();
      expectQueryFailure(error, "start", { _tag: "WorkingDirectoryUnavailable" });
      expect(error.message).toBe(
        "This session's folder is missing or unreadable. Restart Pi from an existing folder and resume it.",
      );
      expect(error.message).not.toContain(cwd);
    } finally {
      spy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("passes the existing working directory to the SDK unchanged", async () => {
    const params = await capturedParameters(requestFixture());
    expect(params.options?.cwd).toBe(process.cwd());
  });

  test("does not execute a captured tool call when SDK iteration fails", async () => {
    const events = await runTurn(async function* fakeQuery(params) {
      yield* queryWith([READ_PACKAGE])(params);
      throw new Error("transport disconnected");
    });

    const error = failureOf(events);

    expectQueryFailure(error, "iterate", { _tag: "Unclassified" });
    expect(error.message).not.toContain("transport disconnected");
  });

  test.each([["cloud_credential_error", "server_error"]])(
    "keeps authentication ahead of transient errors %s then %s",
    async (first, second) => {
      const events = await runTurn(
        queryWith(
          [],
          ...[first, second].map((error) => ({
            type: "assistant",
            message: { usage: {} },
            error,
          })),
          resultMessage({ is_error: true }),
        ),
      );

      const terminal = events.at(-1);
      assert(terminal?.type === "failed");
      expect(terminal.error.message).toContain("could not verify your account");
    },
  );
});

describe("SDK query cancellation", () => {
  test("does not start an SDK query for an already-aborted signal", async () => {
    let queryStarted = false;
    const controller = new AbortController();
    controller.abort("cancelled before start");

    const events = await runTurn(
      (params) => {
        queryStarted = true;

        return queryWith([])(params);
      },
      requestFixture(),
      { signal: controller.signal },
    );

    expect(queryStarted).toBe(false);
    expectQueryFailure(failureOf(events), "start", { _tag: "Cancelled" });
  });

  test("reports cancellation, not a missing result, on clean aborted EOF", async () => {
    const controller = new AbortController();

    const events = await runTurn(
      async function* fakeQuery() {
        yield textDelta("partial");
        controller.abort("private reason");
      },
      requestFixture(),
      { signal: controller.signal },
    );

    expect(events[0]).toStrictEqual({ type: "text_delta", text: "partial" });
    expectQueryFailure(failureOf(events.slice(1)), "iterate", { _tag: "Cancelled" });
  });

  test("does not publish text yielded by the pull that cancels the turn", async () => {
    const controller = new AbortController();
    const events = await runTurn(
      async function* () {
        controller.abort();
        yield textDelta("late");
      },
      requestFixture(),
      { signal: controller.signal },
    );
    expectQueryFailure(failureOf(events), "iterate", { _tag: "Cancelled" });
  });

  test("ends the turn and requests close while the SDK read is still pending", async () => {
    const controller = new AbortController();
    const entered = Promise.withResolvers<undefined>();
    const read = Promise.withResolvers<IteratorResult<unknown>>();
    const closed: Array<boolean | undefined> = [];
    const completed = runTurn(
      ({ options }) => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            entered.resolve(undefined);
            return read.promise;
          },
          return: async () => {
            closed.push(options?.abortController?.signal.aborted);
            return { done: true, value: undefined };
          },
        }),
      }),
      requestFixture(),
      { signal: controller.signal },
    );

    await entered.promise;
    controller.abort();
    try {
      expectQueryFailure(failureOf(await completed), "iterate", { _tag: "Cancelled" });
      expect(closed).toStrictEqual([true]);
    } finally {
      read.reject(new Error("late SDK failure"));
    }
  });

  test("direct return joins cleanup if the cancelled SDK read has since settled", async () => {
    const controller = new AbortController();
    const entered = Promise.withResolvers<undefined>();
    const read = Promise.withResolvers<undefined>();
    const closing = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const run = createClaudeAgentSdkRunner({
      claudeExecutable: "/offline/claude",
      async *runSdkQuery() {
        try {
          entered.resolve(undefined);
          await read.promise;
          yield textDelta("too late");
        } finally {
          closing.resolve(undefined);
          await release.promise;
        }
      },
    });
    const stream = run(requestFixture(), sonnet, { signal: controller.signal });
    const iterator = stream[Symbol.asyncIterator]();
    const first = iterator.next();
    await entered.promise;
    controller.abort();
    await expect(first).resolves.toMatchObject({ done: false, value: { type: "failed" } });
    read.resolve(undefined);
    await nextTurn();
    assert(typeof iterator.return === "function");
    const acknowledged = vi.fn<() => void>();
    const stopped = iterator.return().then(acknowledged);
    try {
      await closing.promise;
      await nextTurn();
      expect(acknowledged).not.toHaveBeenCalled();
    } finally {
      release.resolve(undefined);
      await stopped;
    }
    expect(acknowledged).toHaveBeenCalledOnce();
  });

  test("an interrupted stream observer cannot replace an admitted failed result", async () => {
    const controller = new AbortController();
    const limit = resultMessage({ is_error: true, terminal_reason: "blocking_limit" });
    const observed = vi.fn<() => void>(() => {
      controller.abort();
    });
    const events = await runTurn(queryWith([], limit), requestFixture(), {
      signal: controller.signal,
      onProviderStreamEvent: observed,
    });
    expect(observed).toHaveBeenCalledOnce();
    expectResultFailure(failureOf(events), { category: "usage-limit" });
  });

  test("keeps an explicit failed terminal result ahead of caller cancellation", async () => {
    const controller = new AbortController();

    const events = await runTurn(
      async function* fakeQuery() {
        controller.abort("private reason");
        yield resultMessage({ is_error: true, terminal_reason: "blocking_limit" });
      },
      requestFixture(),
      { signal: controller.signal },
    );

    expectResultFailure(failureOf(events), { category: "usage-limit" });
  });

  test("forwards cancellation during iteration and ends Pi with one aborted event", async () => {
    let markTextYielded: (() => void) | undefined;

    const textYielded = new Promise<void>((resolve) => {
      markTextYielded = resolve;
    });

    let sdkSignal: AbortSignal | undefined;

    const run = createClaudeAgentSdkRunner({
      claudeExecutable: "/usr/bin/claude",
      runSdkQuery: async function* runSdkQuery(params) {
        const signal = params.options?.abortController?.signal;
        assert(signal !== undefined, "test setup: SDK abort signal missing");
        sdkSignal = signal;
        yield textDelta("Partial");
        markTextYielded?.();
        await once(signal, "abort");
        signal.throwIfAborted();
      },
    });

    const controller = new AbortController();

    const context = contextFixture({
      systemPrompt: "Be concise.",
      messages: [{ role: "user", content: "Hello" }],
      tools: [],
    });

    const eventsPromise = drain(
      createAgentSdkStream({ model: sonnet, context, options: { signal: controller.signal }, run }),
    );

    await textYielded;
    const cancellationReason = new Error("cancelled by test");

    controller.abort(cancellationReason);
    const events = await eventsPromise;

    expect(sdkSignal?.reason).toBe(cancellationReason);
    expect(events.map((event) => event.type)).toStrictEqual([
      "start",
      "text_start",
      "text_delta",
      "text_end",
      "error",
    ]);
    const terminal = events.at(-1);
    assert(terminal?.type === "error", "test setup: expected Pi error event");
    expect(terminal.reason).toBe("aborted");
    expect(terminal.error.content).toStrictEqual([{ type: "text", text: "Partial" }]);
  });
});
