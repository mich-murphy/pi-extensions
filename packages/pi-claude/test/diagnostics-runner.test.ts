import { join } from "node:path";
import process from "node:process";
import { describe, expect, test } from "vitest";
import { createAgentSdkStream } from "../bridge";
import type { BridgeEvent, TokenUsage } from "../bridge";
import { queryDiagnostics } from "../sdk/query-diagnostics";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { ModelObservation, QueryObserver, QueryUsageMetadata } from "../sdk/runner";
import {
  deliverToolUses,
  drain,
  installedHook,
  modelFixture,
  requestFixture,
  resultMessage,
  sonnet,
  streamEvent,
  textBlock,
  transcriptFixture,
  sdkContentRecords,
  sdkPromptFixture,
} from "./fixtures";
import { queryWith, runTurn } from "./runner-fixture";
import { withStderr } from "./support/diagnostics";
import { scriptedQuery } from "./support/sdk";
import { withWorkspace } from "./support/workspace";

const privateMarker = "synthetic-private-diagnostics";
const privateRequest = requestFixture({
  systemPrompt: `${privateMarker}-system`,
  promptBlocks: [textBlock(`${privateMarker}-prompt`)],
  cacheBreakpoints: [0],
});
const emptyQuery = {
  outcome: "completed",
  modelRequests: 0,
  models: [],
  modelEntriesOmitted: 0,
  assistantToolUses: 0,
  maxAssistantToolUses: 0,
  errorToolResults: 0,
  invalidGatewayCalls: 0,
  unexpectedToolCalls: 0,
  uncapturedBatchCalls: 0,
  sdkRejectedCalls: 0,
  fallbackCalls: 0,
} as const;

function observeQueries() {
  const observations: Array<{ usage: TokenUsage | undefined; query: QueryUsageMetadata["query"] }> =
    [];
  const queryObserver: QueryObserver =
    () =>
    (usage, { query }) => {
      observations.push({ usage, query });
    };
  return { queryObserver, observations };
}

function start(id: string, usage: Record<string, number | Record<string, number>>, model?: string) {
  return streamEvent({
    type: "message_start",
    message: { id, usage, ...(model === undefined ? null : { model }) },
  });
}

function stop(stopReason: string) {
  return streamEvent({ type: "message_delta", delta: { stop_reason: stopReason }, usage: {} });
}

function usageEvent(usage: TokenUsage) {
  return { type: "usage", usage };
}

function assistant(
  usage: Record<string, number> = {},
  details: {
    model?: string;
    error?: string;
    content?: Array<{ type: string; id: string; name: string; input: { path: string } }>;
  } = {},
) {
  const { error, ...message } = details;
  return { type: "assistant", error, message: { usage, ...message } };
}

function terminalTag(events: ReadonlyArray<BridgeEvent>) {
  const last = events.at(-1);
  return last?.type === "failed" ? last.error._tag : last?.type;
}

const modelInput = {
  "claude-haiku-4-5-20251001": {
    canonicalModel: `${privateMarker}-canonical`,
    inputTokens: 1,
    cacheReadInputTokens: 2,
    cacheCreationInputTokens: 3,
  },
  [`${privateMarker}-two`]: {
    canonicalModel: "claude-sonnet-5-5-20260101",
    inputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  },
  sonnet: {
    inputTokens: Number.MAX_SAFE_INTEGER,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  },
  [`${privateMarker}-four`]: {
    inputTokens: Number.MAX_SAFE_INTEGER,
    cacheReadInputTokens: 1,
    cacheCreationInputTokens: 0,
  },
  haiku: {
    inputTokens: Number.NaN,
    cacheReadInputTokens: Number.POSITIVE_INFINITY,
    cacheCreationInputTokens: -1,
  },
  [`${privateMarker}-six`]: {
    inputTokens: 2.5,
    cacheReadInputTokens: Number.MAX_SAFE_INTEGER + 1,
    cacheCreationInputTokens: 14,
  },
  opus: { inputTokens: 99_999, cacheReadInputTokens: 1 },
};
const sevenModels = [
  { model: "claude-haiku-4-5", input: 1, cacheRead: 2, cacheWrite: 3, promptTokens: 6 },
  {
    model: "unknown-2",
    canonicalModel: "claude-sonnet-5-5",
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    promptTokens: 0,
  },
  {
    model: "sonnet",
    input: 9_007_199_254_740_991,
    cacheRead: 0,
    cacheWrite: 0,
    promptTokens: 9_007_199_254_740_991,
  },
  { model: "unknown-4", input: 9_007_199_254_740_991, cacheRead: 1, cacheWrite: 0 },
  { model: "haiku" },
  { model: "unknown-6", cacheWrite: 14 },
  { model: "opus", input: 99_999, cacheRead: 1 },
];
const eightInput = { ...modelInput, [`${privateMarker}-eight`]: { canonicalModel: "haiku" } };
const eightModels = [...sevenModels, { model: "unknown-8", canonicalModel: "haiku" }];

describe("SDK query diagnostics", () => {
  test.each([
    {
      label: "seven rows and an overloaded error",
      input: modelInput,
      models: sevenModels,
      outcome: "failed",
      apiError: "overloaded",
      expectedApi: { apiError: "overloaded" },
      omitted: 0,
    },
    {
      label: "eight rows and a rate limit",
      input: eightInput,
      models: eightModels,
      outcome: "failed",
      apiError: "rate_limit",
      expectedApi: { apiError: "rate_limit" },
      omitted: 0,
    },
    {
      label: "nine rows and private provider wording",
      input: { ...eightInput, "claude-opus-5-5": {} },
      models: eightModels,
      outcome: "completed",
      apiError: privateMarker,
      expectedApi: {},
      omitted: 1,
    },
    {
      label: "twelve rows",
      input: { ...eightInput, "claude-opus-5-5": {}, decoy1: {}, decoy2: {}, decoy3: {} },
      models: eightModels,
      outcome: "failed",
      apiError: privateMarker,
      expectedApi: {},
      omitted: 4,
    },
  ] as const)(
    "keeps only bounded public model data for $label",
    ({ input, models, outcome, apiError, expectedApi, omitted }) => {
      const result = queryDiagnostics({
        outcome,
        numTurns: 7,
        modelRequests: 2,
        apiError,
        modelUsage: input,
        assistantToolUses: 3,
        maxAssistantToolUses: 2,
        errorToolResults: 1,
        invalidGatewayCalls: 4,
        unexpectedToolCalls: 5,
        fallbackCalls: 6,
      });
      expect(result).toStrictEqual({
        outcome,
        numTurns: 7,
        modelRequests: 2,
        models,
        modelEntriesOmitted: omitted,
        assistantToolUses: 3,
        maxAssistantToolUses: 2,
        errorToolResults: 1,
        invalidGatewayCalls: 4,
        unexpectedToolCalls: 5,
        fallbackCalls: 6,
        ...expectedApi,
      });
      expect(JSON.stringify(result)).not.toContain(privateMarker);
    },
  );
});

describe("query observations from a Claude turn", () => {
  test("reports the terminal cache hit", async () => {
    const { queryObserver, observations } = observeQueries();
    const events = await runTurn(
      queryWith(
        [],
        resultMessage({
          usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 95 },
        }),
      ),
      privateRequest,
      { queryObserver, sdkEnvironment: {} },
    );
    expect(events).toStrictEqual([
      usageEvent({ input: 5, output: 2, cacheRead: 95, cacheWrite: 0 }),
      { type: "done", reason: "stop" },
    ]);
    expect(observations).toStrictEqual([
      {
        usage: { input: 5, output: 2, cacheRead: 95, cacheWrite: 0 },
        query: emptyQuery,
      },
    ]);
  });

  test.each([3, 5004, 5005, 5006])("publishes usage for %i cached tokens", async (cacheRead) => {
    const usage = { input: 20_000 - cacheRead, output: 0, cacheRead, cacheWrite: 0 };
    const events = await runTurn(
      queryWith(
        [],
        resultMessage({ usage: { input_tokens: usage.input, cache_read_input_tokens: cacheRead } }),
      ),
      privateRequest,
      { sdkEnvironment: {} },
    );
    expect(events).toStrictEqual([usageEvent(usage), { type: "done", reason: "stop" }]);
  });

  test("records the failed capture and only aggregate tool, model and error data", async () => {
    await withWorkspace(async ({ cwd }) => {
      const { queryObserver, observations } = observeQueries();
      const path = join(cwd, `${privateMarker}-path`);
      const tool = (id: string) => ({
        type: "tool_use",
        id,
        name: `${privateMarker}-name`,
        input: { path },
      });
      const script = scriptedQuery({
        steps: [
          () =>
            streamEvent({
              type: "content_block_start",
              index: 0,
              content_block: tool(`${privateMarker}-partial`),
            }),
          () =>
            assistant(
              {},
              {
                error: "rate_limit",
                content: [tool(`${privateMarker}-a`), tool(`${privateMarker}-b`)],
              },
            ),
          () => ({
            type: "user",
            message: {
              content: [
                { type: "tool_result", is_error: true, content: `${privateMarker}-failed-result` },
                {
                  type: "tool_result",
                  is_error: false,
                  content: `${privateMarker}-successful-result`,
                },
              ],
            },
          }),
          () =>
            assistant(
              {},
              { error: "authentication_failed", content: [tool(`${privateMarker}-c`)] },
            ),
          async (params) => {
            await deliverToolUses(installedHook(params), [
              { id: `${privateMarker}-x`, toolName: `${privateMarker}-tool-x`, input: { path } },
              { id: `${privateMarker}-y`, toolName: `${privateMarker}-tool-y`, input: { path } },
            ]);
            return resultMessage({
              terminal_reason: "completed",
              num_turns: 3,
              usage: { input_tokens: 20, cache_read_input_tokens: 100 },
              errors: [`${privateMarker}-provider-wording`],
              result: `${privateMarker}-provider-result`,
              modelUsage: {
                sonnet: { inputTokens: 20, cacheReadInputTokens: 100, cacheCreationInputTokens: 0 },
                [`${privateMarker}-side-model`]: {
                  inputTokens: 7,
                  cacheReadInputTokens: 8,
                  cacheCreationInputTokens: 9,
                },
              },
            });
          },
        ],
      });
      const events = await runTurn(script.runSdkQuery, privateRequest, {
        claudeExecutable: path,
        queryObserver,
        sdkEnvironment: {},
      });
      expect(events.slice(0, -1)).toStrictEqual([
        usageEvent({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
        usageEvent({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
        usageEvent({ input: 20, output: 0, cacheRead: 100, cacheWrite: 0 }),
      ]);
      expect(terminalTag(events)).toBe("SdkProtocolError");
      expect(observations).toStrictEqual([
        {
          usage: { input: 20, output: 0, cacheRead: 100, cacheWrite: 0 },
          query: {
            ...emptyQuery,
            outcome: "failed",
            numTurns: 3,
            assistantToolUses: 3,
            maxAssistantToolUses: 2,
            errorToolResults: 1,
            unexpectedToolCalls: 2,
            apiError: "authentication_failed",
            models: [
              { model: "sonnet", input: 20, cacheRead: 100, cacheWrite: 0, promptTokens: 120 },
              { model: "unknown-2", input: 7, cacheRead: 8, cacheWrite: 9, promptTokens: 24 },
            ],
          },
        },
      ]);
      expect(JSON.stringify(observations)).not.toContain(privateMarker);
    });
  });

  test("reports a failed query without fabricating usage at empty EOF", async () => {
    const { queryObserver, observations } = observeQueries();
    const events = await runTurn(queryWith([]), privateRequest, {
      queryObserver,
      sdkEnvironment: {},
    });
    expect(events).toHaveLength(1);
    expect(terminalTag(events)).toBe("SdkMissingResultError");
    expect(observations).toStrictEqual([
      { usage: undefined, query: { ...emptyQuery, outcome: "failed" } },
    ]);
  });

  test("publishes repeated streamed snapshots but deduplicates identical terminal totals and request IDs", async () => {
    const { queryObserver, observations } = observeQueries();
    const events = await runTurn(
      queryWith(
        [],
        start("same", {
          input_tokens: 8,
          output_tokens: 1,
          cache_read_input_tokens: 9,
          cache_creation_input_tokens: 2,
        }),
        start("same", { output_tokens: 3 }),
        stop("end_turn"),
        resultMessage({ num_turns: 7, usage: { input_tokens: 8, output_tokens: 3 } }),
      ),
      privateRequest,
      { queryObserver, sdkEnvironment: {} },
    );
    expect(events).toStrictEqual([
      usageEvent({ input: 8, output: 1, cacheRead: 9, cacheWrite: 2 }),
      usageEvent({ input: 8, output: 3, cacheRead: 9, cacheWrite: 2 }),
      usageEvent({ input: 8, output: 3, cacheRead: 9, cacheWrite: 2 }),
      { type: "done", reason: "stop" },
    ]);
    expect(observations).toStrictEqual([
      {
        usage: { input: 8, output: 3, cacheRead: 9, cacheWrite: 2 },
        query: { ...emptyQuery, modelRequests: 1, numTurns: 7 },
      },
    ]);
  });

  test.each([
    {
      label: "terminal counters omitted",
      terminal: resultMessage(),
      events: [],
      expected: { input: 8, output: 3, cacheRead: 11, cacheWrite: 4, cacheWrite1h: 4 },
    },
    {
      label: "explicit zero replaces every counter",
      terminal: resultMessage({
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_creation: { ephemeral_1h_input_tokens: 0 },
        },
      }),
      events: [usageEvent({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 })],
      expected: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
    },
    {
      label: "one-hour split alone changes",
      terminal: resultMessage({ usage: { cache_creation: { ephemeral_1h_input_tokens: 1 } } }),
      events: [usageEvent({ input: 8, output: 3, cacheRead: 11, cacheWrite: 4, cacheWrite1h: 1 })],
      expected: { input: 8, output: 3, cacheRead: 11, cacheWrite: 4, cacheWrite1h: 1 },
    },
    {
      label: "one-hour split alone disappears",
      terminal: resultMessage({ usage: {} }),
      events: [usageEvent({ input: 8, output: 3, cacheRead: 11, cacheWrite: 4 })],
      expected: { input: 8, output: 3, cacheRead: 11, cacheWrite: 4 },
    },
  ])("records the final snapshot when $label", async ({ terminal, events, expected }) => {
    const { queryObserver, observations } = observeQueries();
    const observed = await runTurn(
      queryWith(
        [],
        start("one", {
          input_tokens: 8,
          output_tokens: 3,
          cache_read_input_tokens: 11,
          cache_creation_input_tokens: 4,
          cache_creation: { ephemeral_1h_input_tokens: 4 },
        }),
        terminal,
      ),
      privateRequest,
      { queryObserver, sdkEnvironment: {} },
    );
    expect(observed).toStrictEqual([
      usageEvent({ input: 8, output: 3, cacheRead: 11, cacheWrite: 4, cacheWrite1h: 4 }),
      ...events,
      { type: "done", reason: "stop" },
    ]);
    expect(observations).toStrictEqual([
      {
        usage: expected,
        query: { ...emptyQuery, modelRequests: 1 },
      },
    ]);
  });

  test("publishes replaced totals before a failed SDK result and records them once", async () => {
    const { queryObserver, observations } = observeQueries();
    const events = await runTurn(
      queryWith(
        [],
        start("one", { input_tokens: 50, output_tokens: 2 }),
        resultMessage({
          is_error: true,
          terminal_reason: "max_turns",
          num_turns: 0,
          usage: { input_tokens: 20, output_tokens: 1, cache_read_input_tokens: 10 },
        }),
      ),
      privateRequest,
      { queryObserver, sdkEnvironment: {} },
    );
    expect(events.slice(0, -1)).toStrictEqual([
      usageEvent({ input: 50, output: 2, cacheRead: 0, cacheWrite: 0 }),
      usageEvent({ input: 20, output: 1, cacheRead: 10, cacheWrite: 0 }),
    ]);
    expect(terminalTag(events)).toBe("SdkResultError");
    expect(observations).toStrictEqual([
      {
        usage: { input: 20, output: 1, cacheRead: 10, cacheWrite: 0 },
        query: { ...emptyQuery, outcome: "failed", modelRequests: 1, numTurns: 0 },
      },
    ]);
  });

  test("keeps whole multi-call terminal totals but removes obsolete cache splits from Pi", async () => {
    const { queryObserver, observations } = observeQueries();
    const run = createClaudeAgentSdkRunner({
      queryObserver,
      claudeExecutable: "/nonexistent/claude",
      sdkEnvironment: {},
      runSdkQuery: queryWith(
        [],
        start("a", {
          input_tokens: 10,
          cache_creation_input_tokens: 7,
          cache_creation: { ephemeral_1h_input_tokens: 7, ephemeral_5m_input_tokens: 0 },
        }),
        stop("max_tokens"),
        start("b", {
          input_tokens: 20,
          cache_creation_input_tokens: 3,
          cache_creation: { ephemeral_1h_input_tokens: 3, ephemeral_5m_input_tokens: 0 },
        }),
        resultMessage({
          num_turns: 2,
          usage: { input_tokens: 30, cache_creation_input_tokens: 10 },
        }),
      ),
    });
    const events: Array<BridgeEvent> = [];
    await withStderr(
      async () => {
        const stream = createAgentSdkStream({
          model: sonnet,
          context: transcriptFixture([{ role: "user", content: "offline" }]),
          options: undefined,
          async *run(_request, model, options) {
            for await (const event of run(privateRequest, model, options)) {
              events.push(event);
              yield event;
            }
          },
        });
        const piEvents = await drain(stream);
        expect(piEvents.map(({ type }) => type)).toStrictEqual(["start", "error"]);
        const final = await stream.result();
        expect(final.stopReason).toBe("error");
        expect(final.usage).toStrictEqual({
          input: 30,
          output: 0,
          cacheRead: 0,
          cacheWrite: 10,
          totalTokens: 40,
          cost: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0,
            totalFromProvider: false,
          },
        });
      },
      { isTTY: true },
    );
    expect(events.slice(0, -1)).toStrictEqual([
      usageEvent({
        input: 10,
        output: 0,
        cacheRead: 0,
        cacheWrite: 7,
        cacheWrite1h: 7,
        cacheWrite5m: 0,
      }),
      usageEvent({
        input: 10,
        output: 0,
        cacheRead: 0,
        cacheWrite: 7,
        cacheWrite1h: 7,
        cacheWrite5m: 0,
      }),
      usageEvent({
        input: 20,
        output: 0,
        cacheRead: 0,
        cacheWrite: 3,
        cacheWrite1h: 3,
        cacheWrite5m: 0,
      }),
      usageEvent({ input: 30, output: 0, cacheRead: 0, cacheWrite: 10 }),
    ]);
    expect(terminalTag(events)).toBe("SdkInternalContinuationError");
    expect(observations).toStrictEqual([
      {
        usage: { input: 30, output: 0, cacheRead: 0, cacheWrite: 10 },
        query: { ...emptyQuery, outcome: "failed", modelRequests: 2, numTurns: 2 },
      },
    ]);
  });
});

describe("runner model observations", () => {
  const limits = {
    "claude-sonnet-5-6": { contextWindow: 1_000_000, maxOutputTokens: 64_000 },
    "claude-haiku-4-5": { contextWindow: 200_000, maxOutputTokens: 12_000 },
    "claude-sonnet-5-5": { maxOutputTokens: 32_000 },
    "claude-opus-5-5": { contextWindow: 500_000 },
  };
  const decoy = assistant({}, { model: "claude-sonnet-5-6" });
  const terminal = resultMessage({ modelUsage: limits });

  test.each([
    {
      label: "the first start names a different dated family",
      requested: "claude-sonnet-5-6",
      finalTag: "done",
      before: [start("first", {}, "claude-haiku-4-5-20260101"), decoy],
      end: [terminal],
      expected: [
        {
          selector: "claude-sonnet-5-6",
          canonicalModel: "claude-haiku-4-5-20260101",
          contextWindow: 200_000,
          maxOutputTokens: 12_000,
        },
      ],
    },
    {
      label: "the assistant first names a model with no context limit",
      requested: "claude-opus-5-6",
      finalTag: "done",
      before: [start("first", {}), assistant({}, { model: "claude-sonnet-5-5" }), decoy],
      end: [terminal],
      expected: [
        {
          selector: "claude-opus-5-6",
          canonicalModel: "claude-sonnet-5-5",
          contextWindow: undefined,
          maxOutputTokens: 32_000,
        },
      ],
    },
    {
      label: "the assistant model has no output limit",
      requested: "claude-haiku-5-5",
      finalTag: "done",
      before: [assistant({}, { model: "claude-opus-5-5-20260101" }), decoy],
      end: [terminal],
      expected: [
        {
          selector: "claude-haiku-5-5",
          canonicalModel: "claude-opus-5-5-20260101",
          contextWindow: 500_000,
          maxOutputTokens: undefined,
        },
      ],
    },
    {
      label: "only result rows name models",
      requested: "claude-sonnet-5-6",
      finalTag: "done",
      before: [start("first", {})],
      end: [terminal],
      expected: [],
    },
    {
      label: "the SDK never returns a result",
      requested: "claude-sonnet-5-6",
      finalTag: "SdkMissingResultError",
      before: [start("first", {}, "claude-haiku-4-5")],
      end: [],
      expected: [],
    },
  ])(
    "observes only the first SDK identity on result when $label",
    async ({ before, end, expected, requested, finalTag }) => {
      const observations: Array<ModelObservation> = [];
      const countBeforeResult: Array<number> = [];
      const script = scriptedQuery({
        steps: [
          ...before.map((message) => () => message),
          ...end.map((message) => () => {
            countBeforeResult.push(observations.length);
            return message;
          }),
        ],
      });
      const run = createClaudeAgentSdkRunner({
        runSdkQuery: script.runSdkQuery,
        claudeExecutable: "/nonexistent/claude",
        sdkEnvironment: {},
        modelObserver: (observation) => observations.push(observation),
      });
      const events = await drain(run(privateRequest, modelFixture({ id: requested })));
      expect(countBeforeResult).toStrictEqual(end.map(() => 0));
      expect(observations).toStrictEqual(expected);
      expect(terminalTag(events)).toBe(finalTag);
    },
  );
});

const prompt = "offline cache retention check";
const request = requestFixture({ promptBlocks: [textBlock(prompt)], cacheBreakpoints: [0] });

async function cacheTurn(executable: string) {
  const frames: Array<unknown> = [];
  const script = scriptedQuery({
    steps: [
      async (params) => {
        const [message] = await drain(sdkPromptFixture(params.prompt));
        frames.push(sdkContentRecords(message));
        return resultMessage({
          usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 95 },
        });
      },
    ],
  });
  const events = await runTurn(script.runSdkQuery, request, {
    claudeExecutable: executable,
    sdkEnvironment: { PI_CACHE_RETENTION: process.env.PI_CACHE_RETENTION },
  });
  expect(events).toStrictEqual([
    { type: "usage", usage: { input: 5, output: 1, cacheRead: 95, cacheWrite: 0 } },
    { type: "done", reason: "stop" },
  ]);
  return frames;
}

describe("prompt cache retention", () => {
  test.each([
    ["long", [{ type: "text", text: prompt, cache_control: { type: "ephemeral", ttl: "1h" } }]],
    ["none", [{ type: "text", text: prompt }]],
  ] as const)("sends wire marks for %s retention", async (retention, expected) => {
    await withWorkspace(
      async ({ cwd }) => {
        await expect(cacheTurn(join(cwd, "no-claude"))).resolves.toStrictEqual([expected]);
      },
      { PI_CACHE_RETENTION: retention },
    );
  });
});
