import type {
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  ClassifierResult,
} from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Candidate, RuleMessage, RuleRequest } from "../contract.ts";
import { classifyInTime, decideRoute } from "../decision.ts";
import type { DecisionOptions } from "../decision.ts";

type Classify = ModelRegistry["classify"];

const CLASSIFIER: ClassifierModel<ClassifierApi> = {
  type: "classifier",
  id: "jev-latest",
  name: "Jev",
  api: "typesafe-system-one",
  provider: "typesafe",
  baseUrl: "https://example.test",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 64_000,
};

const ROUTES = [
  { modelId: "p/fast", criteria: "Quick questions" },
  { modelId: "p/strong", criteria: "Hard problems" },
  { modelId: "p/huge", criteria: "Long conversations" },
];

function candidate(routeId: string): Candidate {
  return {
    id: routeId,
    routeId,
    providerId: "p",
    upstreamModel: routeId,
    billing: "byok",
    api: "x",
    name: routeId,
    reasoning: false,
    input: ["text"],
    supportsImages: false,
    supportsReasoning: false,
    contextWindow: 1,
    maxTokens: 1,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

function request(messages: ReadonlyArray<RuleMessage>): RuleRequest {
  return {
    model: "auto",
    estimatedInputTokens: 321,
    messageCount: messages.length,
    hasImages: true,
    hasTools: true,
    toolNames: ["read"],
    reasoningRequested: true,
    hasSessionId: true,
    context: { systemPrompt: "SYSTEM-PROMPT", messages },
  };
}

function choosing(choice: string): ClassifierResult {
  return {
    api: "typesafe-system-one",
    provider: "typesafe",
    model: "jev-latest",
    answers: { route: { type: "choice", choice, probabilities: { [choice]: 1 }, confidence: 1 } },
    stopReason: "stop",
    timestamp: 0,
  };
}

function classifyWith(result: ClassifierResult) {
  return vi.fn<Classify>(async () => result);
}

function options(classify: Classify, overrides: Partial<DecisionOptions> = {}): DecisionOptions {
  return {
    routes: ROUTES,
    request: request([{ role: "user", content: "Fix it" }]),
    notFromUser: new Set(),
    onFallback: () => undefined,
    candidates: ROUTES.map(({ modelId }) => candidate(modelId)),
    classifier: CLASSIFIER,
    classify,
    ...overrides,
  };
}

function sentContext(classify: ReturnType<typeof classifyWith>): ClassifierContext {
  const context = classify.mock.calls[0]?.[1];

  if (context === undefined) {
    throw new Error("the classifier was not called");
  }

  return context;
}

describe("decideRoute", () => {
  test("routes to the chosen model", async () => {
    const classify = classifyWith(choosing("p/strong"));

    await expect(decideRoute(options(classify))).resolves.toStrictEqual({
      candidateId: "p/strong",
      reason: "The decision model chose p/strong",
    });
    expect(classify).toHaveBeenCalledTimes(1);
    expect(classify.mock.calls[0]?.[0]).toBe(CLASSIFIER);
  });

  test("offers only available routes, named by model", async () => {
    const classify = classifyWith(choosing("p/huge"));
    const candidates = [candidate("p/huge"), candidate("p/strong")];
    const decision = await decideRoute(options(classify, { candidates }));

    expect(sentContext(classify).questions).toHaveProperty(["route", "type"], "choice");
    expect(sentContext(classify).questions).toHaveProperty(["route", "criteria"], {
      "p/strong": "Hard problems",
      "p/huge": "Long conversations",
    });
    expect(decision.candidateId).toBe("p/huge");
  });

  test("keeps the mapping when criteria imitate route names", async () => {
    const routes = [
      { modelId: "p/fast", criteria: "p/strong" },
      { modelId: "p/strong", criteria: 'p/fast", "p/other": "' },
    ];

    const classify = classifyWith(choosing("p/strong"));

    await expect(decideRoute(options(classify, { routes }))).resolves.toStrictEqual({
      candidateId: "p/strong",
      reason: "The decision model chose p/strong",
    });
  });

  test.each([
    ["p/fast", "p/fast"],
    ["p/strong", "p/strong"],
    ["p/fast (2)", "p/fast"],
    ["p/fast (2) (2)", "p/fast (2)"],
    ["p/fast (3)", "p/fast"],
  ])("tells routes with the same or a similar model ID apart: %s", async (choice, expected) => {
    const classify = classifyWith(choosing(choice));

    const routes = [
      { modelId: "p/fast", criteria: "a" },
      { modelId: "p/strong", criteria: "b" },
      { modelId: "p/fast", criteria: "c" },
      { modelId: "p/fast (2)", criteria: "d" },
      { modelId: "p/fast", criteria: "e" },
    ];

    const candidates = ["p/fast", "p/strong", "p/fast (2)"].map((id) => candidate(id));
    const decision = await decideRoute(options(classify, { routes, candidates }));

    expect(decision).toStrictEqual({
      candidateId: expected,
      reason: `The decision model chose ${expected}`,
    });
    expect(sentContext(classify).questions).toHaveProperty(["route", "criteria"], {
      "p/fast": "a",
      "p/strong": "b",
      "p/fast (2)": "c",
      "p/fast (2) (2)": "d",
      "p/fast (3)": "e",
    });
  });

  test("skips the classifier when all available routes use one model", async () => {
    const classify = classifyWith(choosing("p/fast"));

    const routes = [
      { modelId: "p/gone", criteria: "a" },
      { modelId: "p/fast", criteria: "b" },
      { modelId: "p/fast", criteria: "c" },
    ];

    await expect(decideRoute(options(classify, { routes }))).resolves.toMatchObject({
      candidateId: "p/fast",
    });
    expect(classify).not.toHaveBeenCalled();
  });

  test("fails when no route is available", async () => {
    const classify = classifyWith(choosing("p/fast"));

    await expect(decideRoute(options(classify, { candidates: [] }))).rejects.toThrow(
      "None of the models in this Decision rule are available",
    );
    expect(classify).not.toHaveBeenCalled();
  });
});

describe("what the decision model receives", () => {
  test("sends stats and the six latest messages without private parts", async () => {
    const classify = classifyWith(choosing("p/fast"));

    await decideRoute(
      options(classify, {
        request: request([
          { role: "user", content: "TOO-OLD" },
          { role: "user", content: "1" },
          { role: "user", content: "2" },
          { role: "user", content: "3" },
          {
            role: "user",
            content: [
              { type: "text", text: "look" },
              { type: "image", mimeType: "image/png", omittedData: true },
            ],
          },
          {
            role: "assistant",
            content: [
              { type: "thinking", text: "PRIVATE-THOUGHT" },
              { type: "text", text: "ok" },
              { type: "toolCall", name: "read", id: "CALL-ID" },
            ],
          },
          { role: "toolResult", toolName: "read", content: [{ type: "text", text: "out" }] },
        ]),
      }),
    );

    expect(sentContext(classify)).not.toHaveProperty("images");
    expect(sentContext(classify).state).toStrictEqual({
      stats: {
        messageCount: 7,
        estimatedInputTokens: 321,
        hasImages: true,
        hasTools: true,
        reasoningRequested: true,
      },
      recentMessages: [
        { role: "user", text: "1" },
        { role: "user", text: "2" },
        { role: "user", text: "3" },
        { role: "user", text: "look", images: 1 },
        { role: "assistant", text: "ok", tools: "read" },
        { role: "toolResult", text: "out", tools: "read" },
      ],
    });
  });

  test("gives the latest user message 8,000 units and the others 1,000, keeping both ends", async () => {
    const classify = classifyWith(choosing("p/fast"));
    const long = `START${"x".repeat(20_000)}END`;

    await decideRoute(
      options(classify, {
        request: request([
          { role: "user", content: long },
          { role: "user", content: long },
          {
            role: "toolResult",
            toolName: "t".repeat(500),
            content: [{ type: "text", text: long }],
          },
        ]),
      }),
    );

    expect(sentContext(classify).state).toMatchObject({
      recentMessages: [
        { text: `START${"x".repeat(495)}…${"x".repeat(496)}END` },
        { text: `START${"x".repeat(3995)}…${"x".repeat(3996)}END` },
        {
          text: `START${"x".repeat(495)}…${"x".repeat(496)}END`,
          tools: `${"t".repeat(100)}…${"t".repeat(99)}`,
        },
      ],
    });
    expect(JSON.stringify(sentContext(classify).state).length).toBeLessThan(11_000);
  });

  test("labels messages the user didn't write and keeps the longer limit for the user's own", async () => {
    const classify = classifyWith(choosing("p/fast"));
    const long = "x".repeat(20_000);

    await decideRoute(
      options(classify, {
        notFromUser: new Set([1]),
        request: request([
          { role: "user", content: long },
          { role: "user", content: long },
        ]),
      }),
    );

    expect(sentContext(classify).state).toMatchObject({
      recentMessages: [
        { role: "user", text: `${"x".repeat(4000)}…${"x".repeat(3999)}` },
        { role: "context", text: `${"x".repeat(500)}…${"x".repeat(499)}` },
      ],
    });
  });

  test("never sends half of a surrogate pair", async () => {
    const classify = classifyWith(choosing("p/fast"));
    const content = `x${"😀".repeat(10_000)}`;
    await decideRoute(options(classify, { request: request([{ role: "user", content }]) }));

    expect(JSON.stringify(sentContext(classify).state)).not.toMatch(/\\ud[89a-f]/u);
  });
});

describe("fallback to the first available route", () => {
  const notAsked: ClassifierResult = { ...choosing("p/fast"), answers: {} };

  const wrongKind: ClassifierResult = {
    ...choosing("p/fast"),
    answers: { route: { type: "bool", probability: 1 } },
  };

  const failed: ClassifierResult = {
    ...choosing("p/huge"),
    stopReason: "error",
    errorMessage: "HTTP 500",
  };

  test.each([
    ["an unknown route", choosing("p/other"), "invalid answer"],
    ["a route that was not offered", choosing("p/fast"), "invalid answer"],
    ["a missing answer", notAsked, "invalid answer"],
    ["another kind of answer", wrongKind, "invalid answer"],
    ["an error result", failed, "HTTP 500"],
  ])("covers %s", async (_, result, reason) => {
    const candidates = [candidate("p/strong"), candidate("p/huge")];
    const onFallback = vi.fn<(problem: string) => void>();
    const decision = await decideRoute(options(classifyWith(result), { candidates, onFallback }));

    expect(onFallback).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(reason));
    expect(decision.candidateId).toBe("p/strong");
    expect(decision.reason).toContain(reason);
  });

  test("covers a classifier that rejects", async () => {
    const classify = vi.fn<Classify>(async () => {
      throw new Error("offline");
    });

    await expect(decideRoute(options(classify))).resolves.toStrictEqual({
      candidateId: "p/fast",
      reason: "The decision model failed: offline; using the first available route",
    });
  });

  test("shortens a long error", async () => {
    const onFallback = vi.fn<(problem: string) => void>();
    const classify = vi.fn<Classify>(async () => {
      throw new Error("x".repeat(5000));
    });
    const decision = await decideRoute(options(classify, { onFallback }));

    expect(onFallback.mock.calls[0]?.[0]).toHaveLength(1000);
    expect(decision.reason).toMatch(/x…; using the first available route$/u);
  });

  test("covers a decision model that is not in the catalog", async () => {
    const classify = classifyWith(choosing("p/strong"));

    await expect(decideRoute(options(classify, { classifier: undefined }))).resolves.toMatchObject({
      candidateId: "p/fast",
    });
    expect(classify).not.toHaveBeenCalled();
  });
});

function ignoringCancel() {
  return vi.fn<Classify>(async () => Promise.withResolvers<ClassifierResult>().promise);
}

function obeyingCancel() {
  return vi.fn<Classify>(async (_model, _context, given) => {
    const answer = Promise.withResolvers<ClassifierResult>();

    given?.signal?.addEventListener("abort", () => {
      answer.resolve({ ...choosing("p/strong"), answers: {}, stopReason: "aborted" });
    });

    return answer.promise;
  });
}

describe("time limit and abort", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test.each([
    ["ignores", ignoringCancel],
    ["obeys", obeyingCancel],
  ])("falls back after 2 seconds and cancels a call that %s the signal", async (_, make) => {
    const classify = make();
    const settled = vi.fn<(value: unknown) => void>();
    const pending = decideRoute(options(classify)).then(settled);
    await vi.advanceTimersByTimeAsync(1999);

    expect(settled).not.toHaveBeenCalled();
    expect(classify.mock.calls[0]?.[2]?.signal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await pending;

    expect(settled).toHaveBeenCalledWith({
      candidateId: "p/fast",
      reason: "The decision model took longer than 2000 ms; using the first available route",
    });
    expect(classify.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  });

  test.each([
    ["ignores", ignoringCancel],
    ["obeys", obeyingCancel],
  ])("rejects on a user abort when the call %s the signal", async (_, make) => {
    const classify = make();
    const controller = new AbortController();
    const pending = decideRoute(options(classify, { signal: controller.signal }));
    controller.abort(new Error("user pressed escape"));

    await expect(pending).rejects.toThrow("user pressed escape");
    expect(classify.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("reports a timeout even when the call settles the moment it is cancelled", async () => {
    const answer = Promise.withResolvers<ClassifierResult>();
    const classify = vi.fn<Classify>().mockReturnValue(answer.promise);
    const pending = decideRoute(options(classify));
    classify.mock.calls[0]?.[2]?.signal?.addEventListener("abort", () => {
      answer.resolve({ ...choosing("p/strong"), answers: {}, stopReason: "aborted" });
    });
    await vi.advanceTimersByTimeAsync(2000);

    await expect(pending).resolves.toMatchObject({
      reason: "The decision model took longer than 2000 ms; using the first available route",
    });
  });

  test("classifyInTime makes no call when the signal is already aborted", async () => {
    const classify = classifyWith(choosing("p/fast"));

    const call = {
      classifier: CLASSIFIER,
      classify,
      context: { state: {}, questions: {} },
      signal: AbortSignal.abort(new Error("already stopped")),
    };

    await expect(classifyInTime(call)).rejects.toThrow("already stopped");
    expect(classify).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("makes no call when the request is already aborted", async () => {
    const classify = classifyWith(choosing("p/fast"));
    const signal = AbortSignal.abort(new Error("already stopped"));

    await expect(decideRoute(options(classify, { signal }))).rejects.toThrow("already stopped");
    expect(classify).not.toHaveBeenCalled();
  });

  test("leaves no timer behind after an answer", async () => {
    await decideRoute(options(classifyWith(choosing("p/fast"))));

    expect(vi.getTimerCount()).toBe(0);
  });
});
