import { query } from "@anthropic-ai/claude-agent-sdk";
import { Type } from "typebox";
import { z } from "zod";
import { buildAgentRequest } from "../agent-request";
import type { AgentRequest } from "../agent-request";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { RunSdkQuery } from "../sdk/runner";
import { testClaudeExecutable } from "./claude-cli";
import { contextFixture, sonnet } from "./fixtures";
import type { MessageFixture } from "./fixtures";
import { captureCacheWire, compareCachePrefix } from "./offline-sdk-cache-wire";
import type { Capture } from "./offline-sdk-cache-wire";
import {
  eventsThroughTerminal,
  joinCleanups,
  offlineEnvironment,
  summarizeResult,
} from "./offline-sdk-observations";
import { replySse } from "./offline-sdk-sse";
import { startOfflineTransport } from "./offline-sdk-transport";

export const cachePlanSchema = z.strictObject({
  kind: z.literal("cache"),
  suffix: z.string().regex(/^[a-z0-9]{1,16}$/u),
  padding: z.number().int().min(120).max(260),
  extraHistory: z.number().int().min(0).max(3),
  baseInput: z.number().int().min(20).max(50),
});

type CachePlan = z.infer<typeof cachePlanSchema>;
const tool = {
  name: "read",
  description: "Read an inert fixture",
  parameters: Type.Object({ path: Type.String() }),
};

function fanoutEntries(turn: number): Array<MessageFixture> {
  const calls = Array.from({ length: 25 }, (_, index) => ({
    type: "toolCall" as const,
    id: `fanout-${turn}-${index}`,
    name: "read",
    arguments: { path: `fixture-${index}.txt` },
  }));

  return [
    { role: "assistant", content: [{ type: "text", text: `ACK${turn}` }, ...calls] },
    ...calls.map(({ id }, index) => ({
      role: "toolResult" as const,
      toolCallId: id,
      toolName: "read",
      isError: false,
      content: [{ type: "text" as const, text: `fixture result ${index}` }],
    })),
  ];
}

function initialHistory(count: number): Array<MessageFixture> {
  return Array.from({ length: count }, (_, index): Array<MessageFixture> => [
    { role: "user", content: `older request ${index}` },
    { role: "assistant", content: [{ type: "text", text: `older response ${index}` }] },
  ]).flat();
}

function cacheRequests(plan: CachePlan): ReadonlyArray<AgentRequest> {
  const systemPrompt = `Cache fixture ${plan.suffix}\n${"stable system instructions, no side effects. ".repeat(plan.padding)}`;
  const sessions = [
    { label: "steady", turns: 3, fanout: false },
    { label: "fresh", turns: 1, fanout: false },
    { label: "fanout", turns: 3, fanout: true },
  ];

  return sessions.flatMap(({ label, turns, fanout }) => {
    const messages = fanout ? initialHistory(12 + plan.extraHistory) : [];

    return Array.from({ length: turns }, (_, index) => {
      const turn = index + 1;
      messages.push({ role: "user", content: `${label} request ${turn}` });
      const request = buildAgentRequest(contextFixture({ systemPrompt, tools: [tool], messages }));
      messages.push(
        ...(fanout
          ? fanoutEntries(turn)
          : ([
              { role: "assistant", content: [{ type: "text", text: `ACK${turn}` }] },
            ] as Array<MessageFixture>)),
      );

      return request;
    });
  });
}

function tokenFixture(plan: CachePlan, step: number) {
  return { input: plan.baseInput + step, output: 19 + step, read: 181 + step, write: 43 + step };
}

function cacheRunner(baseUrl: string, results: Array<ReturnType<typeof summarizeResult>>) {
  async function* runSdkQuery(params: Parameters<RunSdkQuery>[0]) {
    for await (const message of query(params)) {
      if (message.type === "result") {
        results.push(summarizeResult(message));
      }

      yield message;
    }
  }

  return createClaudeAgentSdkRunner({
    claudeExecutable: testClaudeExecutable(),
    sdkEnvironment: offlineEnvironment(baseUrl),
    runSdkQuery,
  });
}

async function runCacheTurns(
  plan: CachePlan,
  requests: ReadonlyArray<AgentRequest>,
  baseUrl: string,
  enter: (query: number) => void,
) {
  const results: Array<ReturnType<typeof summarizeResult>> = [];
  const run = cacheRunner(baseUrl, results);
  const turns = [];
  const cleanups: Array<Promise<void>> = [];

  for (const [index, request] of requests.entries()) {
    enter(index + 1);
    results.length = 0;
    const events = await eventsThroughTerminal(
      run(request, sonnet, { reasoning: "low", signal: AbortSignal.timeout(4000) }),
      cleanups,
    );
    const terminal = events.at(-1);
    const usage = events.findLast((event) => event.type === "usage")?.usage;
    turns.push({
      done: terminal?.type === "done" && terminal.reason === "stop",
      usage:
        usage === undefined
          ? null
          : {
              input: usage.input,
              output: usage.output,
              read: usage.cacheRead,
              write: usage.cacheWrite,
            },
      results: [...results],
    });
  }

  await joinCleanups(cleanups);

  return turns;
}

function compareTurns(captures: ReadonlyArray<Capture>) {
  const prior = [-1, 0, 1, 0, -1, 4, 5];

  return prior.map((index, currentIndex) => {
    const previous = captures[index];
    const current = captures[currentIndex];

    return previous === undefined || current === undefined
      ? null
      : compareCachePrefix(previous, current, currentIndex !== 3);
  });
}

export async function runCachePlan(plan: z.infer<typeof cachePlanSchema>) {
  const requests = cacheRequests(plan);
  const captures: Array<Capture> = [];
  let current = 0;
  const transport = await startOfflineTransport(
    () => current,
    (body, response) => {
      const request = requests[current - 1];
      if (request === undefined) {
        throw new Error("missing cache request plan");
      }

      captures[current - 1] = captureCacheWire(body, request);
      const { model } = z.object({ model: z.string() }).parse(body);
      const turn = [1, 2, 3, 1, 1, 2, 3][current - 1];
      replySse(response, {
        serial: current,
        model,
        stop: "end_turn",
        blocks: [{ kind: "text", parts: [`ACK${String(turn)}`] }],
        usage: tokenFixture(plan, current),
      });
    },
    "messages-with-hello",
  );

  try {
    const turns = await runCacheTurns(plan, requests, transport.baseUrl, (index) => {
      current = index;
    });

    return {
      ledger: transport.report(),
      turns,
      wire: captures.map(
        ({ marksMatch, contentMatches, observed, expectedPositions, owned, resultCounts }) => ({
          marksMatch,
          contentMatches,
          observed,
          expectedPositions,
          providerBlocks: owned.length,
          resultCounts,
        }),
      ),
      comparisons: compareTurns(captures),
    };
  } finally {
    await transport.close();
  }
}
