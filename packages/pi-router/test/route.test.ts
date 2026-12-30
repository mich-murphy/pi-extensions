import { writeFileSync } from "node:fs";
import type { Message } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { assert, describe, expect, test } from "vitest";
import { CHOICE_LIFETIME_MS } from "../contract.ts";
import {
  MISSING_KEY,
  choosing,
  chose,
  customModel,
  decisionModel,
  failedMessage,
  fixture,
  staticModel,
  user,
} from "./router-fixture.ts";

describe("Static", () => {
  test("always uses the selected model", async () => {
    const { ask, save } = await fixture();
    await save(staticModel);

    await expect(ask([user("hi")])).resolves.toMatchObject({ model: "small/one" });
  });

  test("fails instead of switching when its model is unavailable", async () => {
    const { ask, registry, removeProvider, save } = await fixture();
    await save(staticModel);
    await removeProvider("small");

    expect(registry.getAvailable().some(({ provider }) => provider === "large")).toBe(true);
    await expect(ask([user("hi")])).rejects.toThrow("The selected model is unavailable. small/one");
  });
});

describe("Virtual model settings", () => {
  test("a disabled model fails the request", async () => {
    const { ask, save } = await fixture();
    await save({ ...staticModel, enabled: false });

    await expect(ask([user("hi")])).rejects.toThrow("disabled or deleted");
  });

  test("a deleted model fails the request", async () => {
    const { ask } = await fixture();

    await expect(ask([user("hi")])).rejects.toThrow("disabled or deleted");
  });

  test("damaged settings fail the request", async () => {
    const { ask, path } = await fixture();
    writeFileSync(path, "{");

    await expect(ask([user("hi")])).rejects.toThrow("The router settings can't be read.");
  });

  test("Decision ignores a target that cannot honor the cap, including for fallback", async () => {
    const { ask, save, classify } = await fixture({
      smallThinkingLevelMap: { off: null, minimal: null, low: null, medium: null },
    });
    classify.mockImplementation(
      async () => Promise.withResolvers<ReturnType<typeof chose>>().promise,
    );
    await save({ ...decisionModel, max_thinking_level: "medium" });

    await expect(ask([user("Decision")], { thinkingLevel: "high" })).resolves.toMatchObject({
      model: "large/one",
      thinkingLevel: "medium",
    });
    expect(classify).not.toHaveBeenCalled();
  });

  test("the thinking cap lowers higher requests and leaves lower ones alone", async () => {
    const { ask, save } = await fixture();
    await save({ ...staticModel, max_thinking_level: "medium" });

    await expect(ask([user("hi")], { thinkingLevel: "high" })).resolves.toMatchObject({
      thinkingLevel: "medium",
    });
    await expect(ask([user("hi")], { thinkingLevel: "low" })).resolves.toMatchObject({
      thinkingLevel: "low",
    });
  });
});

describe("Thinking levels the target lacks", () => {
  test("are lowered, not raised, when there is no maximum", async () => {
    const { ask, save } = await fixture({ thinkingLevelMap: { medium: null } });
    await save(staticModel);

    await expect(ask([user("hi")], { thinkingLevel: "medium" })).resolves.toMatchObject({
      thinkingLevel: "low",
    });
  });

  test("fail the request when every level is above the maximum", async () => {
    const { ask, save } = await fixture({ thinkingLevelMap: { off: null, minimal: null } });
    await save({ ...staticModel, max_thinking_level: "minimal" });

    await expect(ask([user("hi")], { thinkingLevel: "high" })).rejects.toThrow(
      "small/one needs a level above minimal.",
    );
  });
});

describe("Decision", () => {
  test("runs once per user message", async () => {
    const { ask, classify, save } = await fixture();
    await save(decisionModel);
    const first = await ask([user("one")]);
    const followUp = await ask([user("one"), failedMessage("dropped")], { state: first.state });

    expect(first.model).toBe("large/one");
    expect(followUp.model).toBe("large/one");
    expect(classify).toHaveBeenCalledOnce();

    classify.mockResolvedValue(chose("small/one"));

    await expect(ask([user("one"), user("two")], { state: first.state })).resolves.toMatchObject({
      model: "small/one",
    });
    expect(classify).toHaveBeenCalledTimes(2);
  });

  test("changed settings apply to the next message, not the reply in progress", async () => {
    const { ask, classify, save } = await fixture();
    await save(decisionModel);
    const first = await ask([user("one")]);
    await save({
      ...decisionModel,
      routing_rule_config: {
        ...decisionModel.routing_rule_config,
        routes: decisionModel.routing_rule_config.routes.map((route) => ({
          ...route,
          modelId: "small/one",
        })),
      },
    });

    await expect(ask([user("one")], { state: first.state })).resolves.toMatchObject({
      model: "large/one",
    });
    expect(classify).toHaveBeenCalledOnce();
    await expect(ask([user("one"), user("two")], { state: first.state })).resolves.toMatchObject({
      model: "small/one",
    });
  });

  test("expires a choice an hour after it was made, even when it is reused", async () => {
    const { ask, classify, clock, save } = await fixture();
    await save(decisionModel);
    const first = await ask([user("one")]);
    clock.now += CHOICE_LIFETIME_MS - 1;
    const reused = await ask([user("one")], { state: first.state });

    expect(classify).toHaveBeenCalledOnce();

    clock.now += 1;
    await ask([user("one")], { state: reused.state });

    expect(classify).toHaveBeenCalledTimes(2);
  });

  test("chooses again when the chosen model becomes unavailable", async () => {
    const { ask, removeProvider, save } = await fixture();
    await save(decisionModel);
    const first = await ask([user("one")]);
    await removeProvider("large");

    await expect(ask([user("one")], { state: first.state })).resolves.toMatchObject({
      model: "small/one",
    });
  });

  test("uses the first route when the decision model has no credentials", async () => {
    const { ask, classify, runtime, save } = await fixture();
    await save(decisionModel);
    runtime.registerProvider("judge", { apiKey: MISSING_KEY });

    await expect(ask([user("one")])).resolves.toMatchObject({ model: "small/one" });
    expect(classify).not.toHaveBeenCalled();
  });

  test("runs on every request when there is no session ID", async () => {
    const { ask, classify, save } = await fixture({ sessionId: "" });
    await save(decisionModel);
    const first = await ask([user("one")]);
    await ask([user("one")], { state: first.state });

    expect(first.state).toBeUndefined();
    expect(classify).toHaveBeenCalledTimes(2);
  });
});

describe("a conversation too long for the chosen Decision route", () => {
  test("keeps the route for a message", async () => {
    const { ask, classify, save } = await fixture({ smallContextWindow: 100_000 });
    classify.mockResolvedValue(chose("small/one"));
    await save(decisionModel);

    await expect(ask([user("x".repeat(600_000))])).resolves.toMatchObject({ model: "small/one" });
  });

  test("sends a summary to a route with room", async () => {
    const { ask, classify, save } = await fixture({ smallContextWindow: 100_000 });
    classify.mockResolvedValue(chose("small/one"));
    await save(decisionModel);
    const summaryRequest = [user("x".repeat(600_000))];

    await expect(ask(summaryRequest, { reason: "direct" })).resolves.toMatchObject({
      model: "large/one",
    });
  });

  test("leaves room for the compaction reserve in a summary", async () => {
    const { ask, classify, save, session } = await fixture({ smallContextWindow: 100_000 });
    classify.mockResolvedValue(chose("small/one"));
    await save(decisionModel);
    const summaryRequest = [user("x".repeat(200_000))];

    await expect(ask(summaryRequest, { reason: "direct" })).resolves.toMatchObject({
      model: "small/one",
    });

    session.reserve = 60_000;

    await expect(ask(summaryRequest, { reason: "direct" })).resolves.toMatchObject({
      model: "large/one",
    });
  });

  test("still offers every route for a summary that fits none", async () => {
    const { ask, classify, save } = await fixture({ smallContextWindow: 100_000 });
    classify.mockResolvedValue(chose("small/one"));
    await save(decisionModel);
    const summaryRequest = [user("x".repeat(2_000_000))];

    await expect(ask(summaryRequest, { reason: "direct" })).resolves.toMatchObject({
      model: "small/one",
    });
  });

  test("leaves custom rules free to pick any model for a summary", async () => {
    const { ask, publish, save } = await fixture({ smallContextWindow: 100_000 });
    await publish(choosing("small/one"));
    await save(customModel);
    const summaryRequest = [user("x".repeat(600_000))];

    await expect(ask(summaryRequest, { reason: "direct" })).resolves.toMatchObject({
      model: "small/one",
    });
  });
});

describe("a direct request", () => {
  test("labels an extension's message even when its saved time differs", async () => {
    const { ask, classify, save, session } = await fixture();
    await save(decisionModel);
    session.messages = [
      { role: "custom", customType: "note", content: "a note", display: false, timestamp: 1 },
    ];
    const note: Message = {
      role: "user",
      content: [{ type: "text", text: "a note" }],
      timestamp: 2,
    };
    await ask([user("my question"), note], { reason: "direct" });

    expect(classify.mock.calls[0]?.[1].state).toMatchObject({
      recentMessages: [
        { role: "user", text: "my question" },
        { role: "context", text: "a note" },
      ],
    });
  });
});

describe("Decision call costs", () => {
  const usage = {
    input: 100,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 101,
    cost: { input: 0.01, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
  };
  const record = { kind: "router", provider: "judge", model: "jev", usage };

  test("are recorded once per decision call, under the decision model", async () => {
    const { ask, classify, recordUsage, save } = await fixture();
    classify.mockResolvedValue({ ...chose("large/one"), usage });
    await save(decisionModel);
    const first = await ask([user("one")]);
    await ask([user("one")], { state: first.state });

    expect(recordUsage.mock.calls).toStrictEqual([[record]]);
  });

  test("are recorded for a custom rule's decision call", async () => {
    const { ask, classify, publish, recordUsage, save } = await fixture();
    classify.mockResolvedValue({ ...chose("large/one"), usage });
    await publish(
      `export default {
        route() { return { classify: { model: "judge/jev", context: { state: {}, questions: { hard: { type: "bool", instructions: "Hard?", criteria: { true: "yes", false: "no" } } } } } }; },
        afterClassify(input) { return { candidateId: input.defaultCandidateId }; },
      };`,
    );
    await save(customModel);
    await ask([user("one")]);

    expect(recordUsage.mock.calls).toStrictEqual([[record]]);
  });
});

describe("Custom rules", () => {
  test("receive the settings, request and candidates of a real request", async () => {
    const { ask, publish, registry, run, save } = await fixture();
    await publish(choosing("large/one"), [{ key: "limit", label: "Limit", kind: "number" }]);
    await save({ ...customModel, routing_rule_config: { limit: 7 } });
    await ask([user("hello")], { thinkingLevel: "low" });
    const ids = registry
      .getAvailable()
      .filter(({ provider }) => provider !== "router")
      .map(({ provider, id }) => `${provider}/${id}`);

    expect(ids).toContain("small/one");
    expect(run.mock.calls[0]?.[1].input).toMatchObject({
      profile: { id: "auto", routing: { config: { limit: 7 } } },
      request: {
        model: "auto",
        lastUserText: "hello",
        reasoningRequested: true,
        hasSessionId: true,
      },
      candidates: ids.map((id) => ({ id })),
      defaultCandidateId: ids[0],
    });
    expect(JSON.stringify(run.mock.calls)).not.toContain("session-1");
  });

  test("a new version applies to the next message, not the reply in progress", async () => {
    const { ask, publish, run, save } = await fixture();
    await publish(choosing("small/one"));
    await save(customModel);
    const first = await ask([user("one")]);
    await publish(choosing("large/one"));

    await expect(ask([user("one")], { state: first.state })).resolves.toMatchObject({
      model: "small/one",
    });
    expect(run).toHaveBeenCalledOnce();
    await expect(ask([user("one"), user("two")], { state: first.state })).resolves.toMatchObject({
      model: "large/one",
    });
  });

  test("fails once, without wording that Pi would retry", async () => {
    const { ask, publish, save } = await fixture();
    await publish(`export default { route() { throw new Error("request timed out"); } };`);
    await save(customModel);
    const error: unknown = await ask([user("one")]).catch((error_: unknown) => error_);

    assert(error instanceof Error);
    expect(error.message).toContain("The routing rule failed (execute).");
    expect(isRetryableAssistantError(failedMessage("request timed out"))).toBe(true);
    expect(isRetryableAssistantError(failedMessage(error.message))).toBe(false);
  });

  test("lets the rule fall back when its decision model and a configured model are gone", async () => {
    const { ask, classify, publish, removeProvider, runtime, save } = await fixture();
    await publish(
      `export default {
        route(input) {
          return { classify: { model: input.profile.routing.config.judge, context: { state: {}, questions: { hard: { type: "bool", instructions: "Hard?", criteria: { true: "yes", false: "no" } } } } } };
        },
        afterClassify(input, result) {
          if (result.ok || result.code !== "model_unavailable") throw new Error("expected an unavailable model");
          const { strong } = input.profile.routing.config;
          const find = (id) => input.candidates.find((c) => c.routeId === id);
          return { candidateId: (find(strong) ?? find("small/one")).id };
        },
      };`,
      [
        { key: "judge", label: "Judge", kind: "classifier" },
        { key: "strong", label: "Strong", kind: "model" },
      ],
    );
    await save({
      ...customModel,
      routing_rule_config: { judge: "judge/jev", strong: "large/one" },
    });
    runtime.registerProvider("judge", { apiKey: MISSING_KEY });
    await removeProvider("large");

    await expect(ask([user("one")])).resolves.toMatchObject({ model: "small/one" });
    expect(classify).not.toHaveBeenCalled();
  });

  test("a cancelled request doesn't run the rule", async () => {
    const { ask, publish, run, save } = await fixture();
    await publish(choosing("small/one"));
    await save(customModel);

    await expect(ask([user("one")], { signal: AbortSignal.abort() })).rejects.toThrow(/abort/iu);
    expect(run).not.toHaveBeenCalled();
  });
});
