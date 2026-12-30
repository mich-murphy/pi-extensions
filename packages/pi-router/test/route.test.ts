import { writeFileSync } from "node:fs";
import type { Message } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { Result, Schema } from "effect";
import { assert, describe, expect, test } from "vitest";
import { CHOICE_LIFETIME_MS } from "../contract.ts";
import { runRule } from "../sandbox.ts";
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
    expect(run.mock.calls[0]?.[1].input.profile).not.toHaveProperty("contextRewritingComponents");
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

const redactSelection = { kind: "custom", rule_id: "redact" } as const;
const redactRule = {
  ...redactSelection,
  version: 1,
  priority: 1,
  source: `export default { rewrite(input) {
  return { messages: input.request.context.messages.map(message => ({ ...message, content: typeof message.content === 'string' ? message.content.replaceAll('secret-marker', 'ok') : message.content.map(block => block.type === 'text' ? { ...block, text: block.text.replaceAll('secret-marker', 'ok') } : block) })) };
} };`,
};

async function routedRewrite(source: () => string, model: object = customModel) {
  const setup = await fixture();
  await setup.publishRewrite(redactRule.source);
  setup.run.mockImplementation(async (saved, call, signal) =>
    runRule(
      { rewrite: source, route: () => saved, afterClassify: () => saved }[call.method](),
      call,
      signal,
    ),
  );
  await setup.publish(`export default { route(i) {
    const target = i.request.lastUserText.includes("complex") ? "large/one" : "small/one";
    return { candidateId: i.candidates.find(c => c.routeId === target).id, reason: i.request.lastUserText };
  } };`);
  await setup.save({ ...model, rewrite_rules: [redactSelection] });
  const virtual = setup.registry.find("router", "auto");
  assert(virtual !== undefined);
  return { ...setup, virtual };
}

const randomRewrite = `export default { rewrite({ request }) {
  request.context.messages[0].content = (Math.random() < 0.5 ? "simple" : "complex") + Math.random();
} };`;

const readPreview = Schema.decodeUnknownSync(
  Schema.Struct({
    decision: Schema.Struct({ reason: Schema.String }),
  }),
);

function rewriteRuns({ run }: Awaited<ReturnType<typeof fixture>>) {
  return run.mock.calls.filter(([, call]) => call.method === "rewrite");
}

describe("routing with rewrite rules", () => {
  test("review 5: reruns the rewrite on an identical retry after an abandoned preview", async () => {
    const { ask, publish, registry, publishRewrite, run, save, streamUpstream } = await fixture();
    await publishRewrite(redactRule.source);
    await publish(choosing("small/one"));
    await save({ ...customModel, rewrite_rules: [redactSelection] });
    const messages = [user("secret-marker")];
    const abandoned = await ask(messages);
    const retry = await ask(messages, { state: abandoned.state, reason: "retry" });
    expect(retry.state).toBe(abandoned.state);
    const model = registry.getAll().find(({ provider, id }) => `${provider}/${id}` === retry.model);
    assert(model !== undefined);
    await registry.streamSimple(model, { messages }, { sessionId: "session-1" }).result();
    expect(run.mock.calls.map(([, call]) => call.method)).toStrictEqual([
      "rewrite",
      "route",
      "rewrite",
    ]);
    expect(streamUpstream.mock.calls.map(([, context]) => context.messages.at(-1))).toStrictEqual([
      user("ok"),
    ]);
  });

  test("W2/W6: reuses the routing choice on a retry but rewrites both provider requests", async () => {
    const { publish, publishRewrite, run, save, send, streamUpstream } = await fixture();
    await publishRewrite(redactRule.source);
    await publish(choosing("small/one"));
    await save({ ...customModel, rewrite_rules: [redactSelection] });
    const messages = [user("secret-marker")];
    const first = await send(messages);
    const retry = await send(messages, { state: first.state, reason: "retry" });
    expect(retry.state).toBe(first.state);
    expect(run.mock.calls.map(([, call]) => call.method)).toStrictEqual([
      "rewrite",
      "route",
      "rewrite",
    ]);
    expect(streamUpstream.mock.calls.map(([{ provider, id }]) => [provider, id])).toStrictEqual([
      ["small", "one"],
      ["small", "one"],
    ]);
    expect(streamUpstream.mock.calls.map(([, context]) => context.messages.at(-1))).toStrictEqual([
      user("ok"),
      user("ok"),
    ]);
  });

  test("W3/W4/W7: a custom route sees rewritten counts and text, and rewrite sees the capped thinking level", async () => {
    const { ask, publish, publishRewrite, run, save } = await fixture();
    await publishRewrite(redactRule.source);
    await publish(choosing("small/one"));
    await save({ ...customModel, max_thinking_level: "low", rewrite_rules: [redactSelection] });
    await ask([user("secret-marker")], { thinkingLevel: "high" });
    expect(run.mock.calls.map(([, call]) => call)).toMatchObject([
      { method: "rewrite", input: { request: { options: { reasoning: "low" } } } },
      {
        method: "route",
        input: {
          profile: { contextRewritingComponents: [redactSelection] },
          request: { lastUserText: "ok", messageCount: 1, estimatedInputTokens: 1 },
        },
      },
    ]);
  });

  describe.each([0, 42])("rewritten user text at timestamp %i", (timestamp) => {
    const source = `export default { rewrite({ request }) {
      Object.assign(request.context.messages[0], { content: "complex request", timestamp: ${timestamp} });
    } };`;
    const note = {
      role: "user",
      content: [{ type: "text", text: "extension note" }],
      timestamp: 7,
    } as const;

    async function setup(model: object) {
      const f = await routedRewrite(() => source, model);
      f.session.messages = [
        {
          role: "custom",
          customType: "note",
          content: "extension note",
          display: false,
          timestamp: 7,
        },
      ];
      return f;
    }

    test("Decision labels the rewritten message as user, not context", async () => {
      const f = await setup(decisionModel);
      await f.send([user("original request"), { ...note, content: [...note.content] }]);
      expect(f.classify.mock.calls[0]?.[1].state).toMatchObject({
        recentMessages: [
          { role: "user", text: "complex request" },
          { role: "context", text: "extension note" },
        ],
      });
    });

    test("custom routing uses the rewritten message as lastUserText", async () => {
      const f = await setup(customModel);
      await expect(
        f.send([user("original request"), { ...note, content: [...note.content] }]),
      ).resolves.toMatchObject({
        answer: { provider: "large", model: "one" },
      });
      expect(f.run.mock.calls.find(([, call]) => call.method === "route")?.[1]).toMatchObject({
        input: { request: { lastUserText: "complex request" } },
      });
    });
  });

  test("W3/W4: Decision sees rewritten text and keeps extension context attributed by role and timestamp", async () => {
    const { send, classify, publishRewrite, save, session } = await fixture();
    await publishRewrite(redactRule.source);
    await save({ ...decisionModel, rewrite_rules: [redactSelection] });
    session.messages = [
      {
        role: "custom",
        customType: "note",
        content: "secret-marker context",
        display: false,
        timestamp: 1,
      },
    ];
    const note: Message = {
      role: "user",
      content: [{ type: "text", text: "secret-marker context" }],
      timestamp: 2,
    };
    await send([user("my secret-marker question"), note], { reason: "direct" });
    expect(classify.mock.calls[0]?.[1].state).toMatchObject({
      recentMessages: [
        { role: "user", text: "my ok question" },
        { role: "context", text: "ok context" },
      ],
    });
  });

  test("review 6: keeps the real user attributed when a context message shares its timestamp", async () => {
    const { send, classify, publishRewrite, save, session } = await fixture();
    await publishRewrite(redactRule.source);
    await save({ ...decisionModel, rewrite_rules: [redactSelection] });
    session.messages = [
      {
        role: "custom",
        customType: "note",
        content: "ok context",
        display: false,
        timestamp: 1,
      },
    ];
    const note: Message = {
      role: "user",
      content: [{ type: "text", text: "ok context" }],
      timestamp: 0,
    };
    await send([user("my secret-marker question"), note], { reason: "direct" });
    expect(classify.mock.calls[0]?.[1].state).toMatchObject({
      recentMessages: [
        { role: "user", text: "my ok question" },
        { role: "context", text: "ok context" },
      ],
    });
  });
  test.each([
    { options: { sessionId: "private" }, condition: 'sessionId === "private"' },
    { options: { maxTokens: 17 }, condition: "maxTokens === 17" },
    { options: { cacheRetention: "none" as const }, condition: 'cacheRetention === "none"' },
  ])(
    "uses the direct caller's $condition to redact classifier and provider input",
    async ({ options, condition }) => {
      const setup = await routedRewrite(
        () => `export default { rewrite({ request }) {
      if (request.options.${condition}) request.context.messages[0].content = "clean";
    } };`,
        decisionModel,
      );
      const messages = [user("secret-marker")];
      await expect(
        setup.registry.streamSimple(setup.virtual, { messages }, options).result(),
      ).resolves.toMatchObject({ stopReason: "stop" });
      expect(setup.classify).toHaveBeenCalledTimes(1);
      expect(setup.classify.mock.calls[0]?.[1].state).toMatchObject({
        recentMessages: [{ role: "user", text: "clean" }],
      });
      expect(setup.streamUpstream).toHaveBeenCalledTimes(1);
      expect(setup.streamUpstream.mock.calls[0]?.[1].messages.at(-1)).toStrictEqual(user("clean"));
    },
  );

  test("a failing rewrite stops a direct Decision request before classification or provider dispatch", async () => {
    const setup = await routedRewrite(
      () => `export default { rewrite() { throw new Error("private text"); } };`,
      decisionModel,
    );
    const answer = await setup.registry
      .streamSimple(setup.virtual, { messages: [user("secret-marker")] })
      .result();
    expect(answer.stopReason).toBe("error");
    expect(answer.errorMessage).toContain("Test the rule to see its error.");
    expect(setup.classify).not.toHaveBeenCalled();
    expect(setup.streamUpstream).not.toHaveBeenCalled();
  });

  test("routes each direct send using its rewritten text and clamps output only after choosing a target", async () => {
    const setup = await routedRewrite(() => redactRule.source);
    const route = await setup.runtime.resolveModel(setup.virtual, [user("whole session")], {
      reason: "direct",
      thinkingLevel: "off",
    });
    expect(setup.run).not.toHaveBeenCalled();
    for (const text of ["simple secret-marker", "complex secret-marker"]) {
      await expect(
        setup.registry
          .streamSimple(
            route.model,
            { messages: [user(text)] },
            { cacheRetention: "none", sessionId: "s", maxTokens: 99_999 },
          )
          .result(),
      ).resolves.toMatchObject({ stopReason: "stop" });
    }
    expect(
      setup.streamUpstream.mock.calls.map(([model, context, options]) => [
        model.provider,
        context.messages.at(-1),
        options?.maxTokens,
      ]),
    ).toStrictEqual([
      ["small", user("simple ok"), 8192],
      ["large", user("complex ok"), 8192],
    ]);
    expect(setup.run.mock.calls.map(([, call]) => call)).toMatchObject([
      {
        method: "rewrite",
        input: { request: { options: { maxTokens: 99_999, cacheRetention: "none" } } },
      },
      {
        method: "route",
        input: { request: { maxOutputTokens: 99_999, lastUserText: "simple ok" } },
      },
      {
        method: "rewrite",
        input: { request: { options: { maxTokens: 99_999, cacheRetention: "none" } } },
      },
      {
        method: "route",
        input: { request: { maxOutputTokens: 99_999, lastUserText: "complex ok" } },
      },
    ]);
    expect(JSON.stringify(setup.run.mock.calls)).not.toContain("whole session");
  });

  test("sends exactly the randomized text that the custom rule used to choose the route", async () => {
    const setup = await routedRewrite(() => randomRewrite);
    const ports = new Map<unknown, string>([
      [true, "small"],
      [false, "large"],
    ]);
    for (const index of Array.from({ length: 6 }, (_unused, i) => i)) {
      const { answer } = await setup.send([user(`question ${index}`)]);
      const call = setup.run.mock.calls.at(-1)?.[1];
      assert(call?.method === "route");
      const text = call.input.request.lastUserText;
      assert(text !== undefined);
      expect(setup.streamUpstream.mock.calls.at(-1)?.[1].messages.at(-1)).toStrictEqual(user(text));
      expect(answer.provider).toBe(ports.get(text.startsWith("simple")));
    }
    expect(rewriteRuns(setup)).toHaveLength(6);
  });

  test("does not borrow an abandoned preview and reruns rules on hook-edited input", async () => {
    let number = 0;
    const setup = await routedRewrite(() => {
      number += 1;
      return `export default { rewrite({ request }) { request.context.messages[0].content += " rewrite ${number}"; } };`;
    });
    const messages = [user("question")];
    await setup.ask(messages);
    await expect(setup.send(messages)).resolves.toMatchObject({ answer: { stopReason: "stop" } });
    expect(rewriteRuns(setup)).toHaveLength(2);
    expect(setup.streamUpstream.mock.calls[0]?.[1].messages.at(-1)).toStrictEqual(
      user("question rewrite 2"),
    );
    const route = await setup.runtime.resolveModel(setup.virtual, messages, {
      reason: "user",
      thinkingLevel: "off",
    });
    await expect(
      setup.registry
        .streamSimple(
          route.model,
          { messages: [user("question hooked")] },
          { sessionId: "session-1" },
        )
        .result(),
    ).resolves.toMatchObject({ stopReason: "stop" });
    expect(rewriteRuns(setup)).toHaveLength(4);
    expect(setup.streamUpstream.mock.calls[1]?.[1].messages.at(-1)).toStrictEqual(
      user("question hooked rewrite 4"),
    );
  });

  test("four identical parallel requests dispatch the four specific previews consulted by routing", async () => {
    let number = 0;
    const setup = await routedRewrite(() => {
      number += 1;
      return `export default { rewrite({ request }) { request.context.messages[0].content = "simple ${number}"; } };`;
    });
    const messages = [user("same")];
    const routes = await Promise.all(
      Array.from({ length: 4 }, async () =>
        setup.runtime.resolveModel(setup.virtual, messages, {
          reason: "user",
          thinkingLevel: "off",
        }),
      ),
    );
    expect(new Set(routes.map(({ model }) => model.id)).size).toBe(4);
    const reasons = routes.map(({ state }) => {
      const { decision } = readPreview(state);
      expect(decision.reason).toMatch(/^simple [1-4]$/u);
      return decision.reason;
    });
    expect(new Set(reasons).size).toBe(4);
    for (const [index, { model }] of routes.entries()) {
      await expect(
        setup.registry.streamSimple(model, { messages }, { sessionId: "session-1" }).result(),
      ).resolves.toMatchObject({ stopReason: "stop" });
      expect(setup.streamUpstream.mock.calls.at(-1)?.[1].messages.at(-1)).toMatchObject({
        content: reasons[index],
      });
    }
    expect(rewriteRuns(setup)).toHaveLength(4);
  });

  test.each([
    {
      transform: "messages.toReversed()",
      expected: [
        { role: "context", text: "extension context" },
        { role: "user", text: "Explain the failure" },
      ],
    },
    {
      transform: "[messages[1], {...messages[0], content: 'Reworded request'}]",
      expected: [
        { role: "context", text: "extension context" },
        { role: "user", text: "Reworded request" },
      ],
    },
  ])(
    "matches exact attribution before positional fallback: $transform",
    async ({ transform, expected }) => {
      const setup = await routedRewrite(
        () =>
          `export default { rewrite({ request: { context: { messages } } }) { return ${transform}; } };`,
        decisionModel,
      );
      setup.session.messages = [
        {
          role: "custom",
          customType: "note",
          content: "extension context",
          display: false,
          timestamp: 7,
        },
      ];
      await setup.send([
        { role: "user", content: "Explain the failure", timestamp: 7 },
        { role: "user", content: [{ type: "text", text: "extension context" }], timestamp: 7 },
      ]);
      expect(setup.classify.mock.calls[0]?.[1].state).toMatchObject({ recentMessages: expected });
    },
  );

  test.each([
    {
      name: "matches rewritten colliding messages by position",
      transform: "messages",
      expected: [
        { role: "user", text: "Explain the failure" },
        { role: "context", text: "ok context" },
        { role: "user", text: "Follow up" },
      ],
    },
    {
      name: "treats a shortened group as context when it contained an extension message",
      transform: "messages.slice(1)",
      expected: [
        { role: "context", text: "ok context" },
        { role: "user", text: "Follow up" },
      ],
    },
    {
      name: "keeps unresolved text as context even when no other user text remains",
      transform: "messages.slice(1, 2)",
      expected: [{ role: "context", text: "ok context" }],
    },
  ])("$name", async ({ transform, expected }) => {
    const setup = await routedRewrite(
      () => `export default { rewrite({ request }) {
      const messages = request.context.messages;
      messages[1].content[0].text = "ok context";
      return ${transform};
    } };`,
      decisionModel,
    );
    setup.session.messages = [
      {
        role: "custom",
        customType: "note",
        content: "secret-marker context",
        display: false,
        timestamp: 0,
      },
    ];
    await expect(
      setup.send([
        user("Explain the failure"),
        { role: "user", content: [{ type: "text", text: "secret-marker context" }], timestamp: 0 },
        { ...user("Follow up"), timestamp: 1 },
      ]),
    ).resolves.toMatchObject({ answer: { stopReason: "stop" } });
    expect(setup.classify.mock.calls[0]?.[1].state).toMatchObject({ recentMessages: expected });
  });
});

describe("published rewrite rules", () => {
  test("W5: publishes a new rewrite version mid-turn without replacing the saved route", async () => {
    const { publish, run, send, save, store, streamUpstream } = await fixture();
    await publish(choosing("small/one"));
    const draft = {
      rule_id: "redact",
      name: "Redact",
      description: "Replaces the marker",
      priority: 1,
      source: redactRule.source,
    };
    assert(Result.isSuccess(await store.publishRewrite(draft)));
    await save({ ...customModel, rewrite_rules: [redactSelection] });
    const messages = [user("secret-marker")];
    const first = await send(messages);

    assert(
      Result.isSuccess(
        await store.publishRewrite({ ...draft, source: draft.source.replace("'ok'", "'NEW'") }),
      ),
    );
    const second = await send(messages, { state: first.state, reason: "retry" });
    expect(second.state).toBe(first.state);

    expect(run.mock.calls.map(([, call]) => call.method)).toStrictEqual([
      "rewrite",
      "route",
      "rewrite",
    ]);
    expect(streamUpstream.mock.calls.map(([{ provider, id }]) => [provider, id])).toStrictEqual([
      ["small", "one"],
      ["small", "one"],
    ]);
    expect(streamUpstream.mock.calls.map(([, context]) => context.messages.at(-1))).toStrictEqual([
      user("ok"),
      user("NEW"),
    ]);
  });
});
