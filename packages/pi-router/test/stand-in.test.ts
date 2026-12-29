import { normalizeContext } from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { Result } from "effect";
import { Type } from "typebox";
import { assert, describe, expect, test, vi } from "vitest";
import { RULE_CPU_MS, RULE_WALL_MS } from "../contract.ts";
import { registerStandIn } from "../stand-in.ts";
import {
  bashExchange,
  choosing,
  customModel,
  failedMessage,
  fixture,
  staticModel,
  user,
} from "./router-fixture.ts";

const selection = { kind: "custom", rule_id: "redact" } as const;
const redact = `export default { rewrite(input) { return { messages: JSON.parse(JSON.stringify(input.request.context.messages).replaceAll('secret-marker', 'clean')) }; } };`;
const unchanged =
  "export default { rewrite(input) { return { messages: input.request.context.messages }; } };";
const initialRule = {
  ...selection,
  version: 1,
  priority: 1,
  source: redact,
};

async function rewriteFixture(rule = initialRule, model: "static" | "custom" = "static") {
  const setup = await fixture();
  await setup.publishRewrite(rule.source);
  await setup.publish(choosing("small/one"));
  await setup.save({
    ...(model === "static" ? staticModel : customModel),
    rewrite_rules: [selection],
  });

  async function standIn(messages: Array<Message>) {
    const route = await setup.ask(messages);
    const selected = setup.registry
      .getAll()
      .find(({ provider, id }) => `${provider}/${id}` === route.model);
    assert(selected !== undefined);
    return selected;
  }
  return { ...setup, standIn };
}

function explicitUndefined<Block extends object>(block: Block, ...keys: Array<keyof Block>): Block {
  const result = { ...block };
  for (const key of keys) {
    Object.defineProperty(result, key, { value: undefined });
  }
  return result;
}

const promptDeletions = [
  { name: "normal", prompt: "secret prompt", text: "question", returned: "undefined" },
  {
    name: "summary-shaped",
    prompt: "summarize secret context",
    text: "session transcript",
    returned: "null",
  },
].map(({ name, prompt, text, returned }) => ({
  name,
  messages: [
    { role: "system", content: prompt, timestamp: 0 },
    user(text),
  ] satisfies Array<Message>,
  text,
  rule: {
    ...initialRule,
    source: `export default { rewrite(input) { delete input.request.context.systemPrompt; return ${returned}; } };`,
  },
}));

const invalidMutations = [
  { name: "deleted", mutation: "delete input.request.context.messages", returned: "null" },
  { name: "empty", mutation: "input.request.context.messages = []", returned: "undefined" },
].map(({ name, mutation, returned }) => ({
  name,
  rule: {
    ...initialRule,
    source: `export default { rewrite(input) { ${mutation}; return ${returned}; } };`,
  },
}));

const summaryRequest: Array<Message> = [
  { role: "system", content: "summarize", timestamp: 0 },
  user("session transcript: secret-marker"),
];

describe("rewrite stand-in", () => {
  test("review 3: virtual routing isolates caller credentials and keeps hook and target headers", async () => {
    const setup = await rewriteFixture({ ...initialRule, source: unchanged });
    const virtual = setup.registry.find("router", "auto");
    assert(virtual !== undefined);
    const context = { messages: [user("question")] };
    const headersSeen: Array<unknown> = [];
    const options = {
      apiKey: "caller-key",
      headers: { "x-caller": "virtual-only" },
      env: { CALLER_ENV: "virtual-only" },
      transformHeaders: async (headers: Record<string, string | null>) => {
        headersSeen.push(structuredClone(headers));
        return { ...headers, "x-hook": "added" };
      },
    };
    await setup.save(staticModel);
    const plain = await setup.registry.streamSimple(virtual, context, options).result();
    await setup.save({ ...staticModel, rewrite_rules: [selection] });
    const rewritten = await setup.registry.streamSimple(virtual, context, options).result();
    const expected = {
      apiKey: "offline",
      headers: { "x-target": "configured", "x-hook": "added" },
      env: undefined,
    };
    expect(plain).toMatchObject({ provider: "small", model: "one", stopReason: "stop" });
    expect(rewritten).toMatchObject({ provider: "small", model: "one", stopReason: "stop" });
    expect(
      setup.streamUpstream.mock.calls.map((call) => {
        const sent = call[2];
        return { apiKey: sent?.apiKey, headers: sent?.headers, env: sent?.env };
      }),
    ).toStrictEqual([expected, expected]);
    expect(headersSeen).toStrictEqual([{ "x-target": "configured" }, {}]);
  });

  test.each(promptDeletions)(
    "review 1: deletes the system prompt in the $name preview",
    async ({ messages, rule }) => {
      const setup = await rewriteFixture(rule, "custom");
      await setup.publish(`export default { route(input) {
      if (input.request.context.systemPrompt !== undefined) throw new Error('preview restored the secret');
      return { candidateId: input.candidates.find((c) => c.routeId === 'small/one').id };
    } };`);
      await expect(setup.ask(messages)).resolves.toMatchObject({ thinkingLevel: "off" });
      expect(setup.streamUpstream).not.toHaveBeenCalled();
    },
  );

  test.each(promptDeletions)(
    "review 1: deletes the system prompt in the $name send",
    async ({ messages, rule, text }) => {
      const setup = await rewriteFixture(rule);
      const model = await setup.standIn(messages);
      await expect(
        setup.registry.streamSimple(model, { messages }).result(),
      ).resolves.toMatchObject({ stopReason: "stop" });
      expect(setup.streamUpstream.mock.calls.map(([, context]) => context.messages)).toStrictEqual([
        [{ role: "system", content: "", timestamp: 0, toolsAdded: [] }, user(text)],
      ]);
    },
  );

  test.each(invalidMutations)(
    "review 1: rejects $name messages in a summary-shaped preview",
    async ({ rule }) => {
      const setup = await rewriteFixture(rule, "custom");
      await expect(setup.ask(summaryRequest)).rejects.toThrow("non-empty Pi conversation");
      expect(setup.streamUpstream).not.toHaveBeenCalled();
    },
  );

  test.each(invalidMutations)(
    "review 1: rejects $name messages in a summary-shaped send",
    async ({ rule }) => {
      const setup = await rewriteFixture(rule);
      const model = await setup.standIn(summaryRequest);
      await expect(
        setup.registry.streamSimple(model, { messages: summaryRequest }).result(),
      ).resolves.toMatchObject({
        stopReason: "error",
        errorMessage: expect.stringContaining("non-empty Pi conversation") as unknown,
      });
      expect(setup.streamUpstream).not.toHaveBeenCalled();
    },
  );

  test.each([
    { name: "new user", rewrite: "[u, a, u, r]" },
    { name: "new assistant", rewrite: "[u, a, {...a, content: []}, r]" },
    { name: "duplicate result", rewrite: "[u, a, r, r]" },
    { name: "aborted assistant", rewrite: "[u, {...a, stopReason: 'aborted'}, r]" },
    { name: "errored assistant", rewrite: "[u, {...a, stopReason: 'error'}, r]" },
  ])(
    "review 2: rejects a $name that leaves a new orphan before opening the provider",
    async ({ rewrite }) => {
      const setup = await rewriteFixture({
        ...initialRule,
        source: `export default { rewrite(input) {
      const [u, a, r] = input.request.context.messages;
      return ${rewrite};
    } };`,
      });
      const { assistant, result } = bashExchange("echo x", "x");
      const messages = [user("search"), assistant, result];
      const model = await setup.standIn(messages);
      await expect(
        setup.registry.streamSimple(model, { messages }).result(),
      ).resolves.toMatchObject({
        stopReason: "error",
        errorMessage: expect.stringContaining(
          "Every tool result must follow its tool call",
        ) as unknown,
      });
      expect(setup.streamUpstream).not.toHaveBeenCalled();
    },
  );

  test("review 2: keeps multiple outstanding results and an original orphan", async () => {
    const setup = await rewriteFixture({ ...initialRule, source: unchanged });
    const first = bashExchange("echo one", "one", "one");
    const second = bashExchange("echo two", "two", "two");
    const orphan = bashExchange("echo orphan", "orphan", "orphan").result;
    const messages = [
      user("question"),
      orphan,
      {
        ...first.assistant,
        content: [...first.assistant.content, ...second.assistant.content],
      },
      second.result,
      first.result,
    ];
    const expected = structuredClone(messages);
    const model = await setup.standIn(messages);
    await expect(setup.registry.streamSimple(model, { messages }).result()).resolves.toMatchObject({
      stopReason: "stop",
    });
    expect(setup.streamUpstream.mock.calls[0]?.[1].messages.slice(1)).toStrictEqual(expected);
  });

  test("review 4: a no-op built-in accepts explicit undefined fields and preserves signed blocks", async () => {
    const builtin = { kind: "builtin", rule_id: "compact_grep" } as const;
    const setup = await rewriteFixture();
    await setup.save({ ...staticModel, rewrite_rules: [builtin] });
    const { assistant, result } = bashExchange("echo x", "x");
    const messages: Array<Message> = [
      user("question"),
      {
        ...assistant,
        content: [
          explicitUndefined(
            { type: "text" as const, text: "answer", textSignature: "unused" },
            "textSignature",
          ),
          explicitUndefined(
            {
              type: "thinking" as const,
              thinking: "notes",
              thinkingSignature: "unused",
              redacted: false,
            },
            "thinkingSignature",
            "redacted",
          ),
          { type: "thinking", thinking: "sealed", thinkingSignature: "sig", redacted: true },
          explicitUndefined(
            {
              type: "toolCall" as const,
              id: result.toolCallId,
              name: "bash",
              arguments: { command: "echo x" },
              thoughtSignature: "unused",
              namespace: "unused",
              argumentsError: "unused",
            },
            "thoughtSignature",
            "namespace",
            "argumentsError",
          ),
        ],
      },
      result,
    ];
    const expected = structuredClone(messages);
    const model = await setup.standIn(messages);
    await expect(setup.registry.streamSimple(model, { messages }).result()).resolves.toMatchObject({
      stopReason: "stop",
    });
    const expectedAssistant = expected[1];
    assert(expectedAssistant?.role === "assistant");
    const expectedCall = expectedAssistant.content[3];
    assert(expectedCall?.type === "toolCall");
    delete expectedCall.argumentsError;
    expect(setup.streamUpstream.mock.calls[0]?.[1].messages.slice(1)).toStrictEqual(expected);
  });

  test.each([
    { name: "normal request", input: [user("secret-marker")] },
    {
      name: "summary-shaped request",
      input: [
        { role: "system" as const, content: "summarize this session", timestamp: 0 },
        user("session transcript: secret-marker"),
      ],
    },
  ])(
    "W10: failing redaction never forwards a $name and names the virtual model",
    async ({ input }) => {
      const setup = await rewriteFixture({
        ...initialRule,
        source: "export default { rewrite() { throw new Error('redaction failed'); } };",
      });
      const model = await setup.standIn(input);
      const answer = await setup.registry.streamSimple(model, { messages: input }).result();
      const redactionError: unknown = expect.stringContaining("Rule redact failed");
      expect(answer).toMatchObject({
        provider: "router",
        model: "auto",
        stopReason: "error",
        errorMessage: redactionError,
      });
      expect(setup.streamUpstream).not.toHaveBeenCalled();
    },
  );

  test.each([
    {
      name: "throw",
      error: "(execute)",
      source: "export default { rewrite() { throw new Error('bad rewrite'); } };",
    },
    {
      name: "timeout",
      error: `The rule ran for longer than ${RULE_WALL_MS} ms.`,
      source:
        "export default { rewrite() { return Object.assign([], { toJSON() { while (true) {} } }); } };",
    },
    {
      name: "invalid conversation",
      error: "Every tool result must follow its tool call.",
      source:
        "export default { rewrite(input) { return [input.request.context.messages.at(-1)]; } };",
    },
  ])("W9: blocks the provider on $name", async ({ error, source }) => {
    const setup = await rewriteFixture({ ...initialRule, source });
    const { assistant, result } = bashExchange("echo secret-marker", "secret-marker");
    const messages = [user("secret-marker"), assistant, result];
    const model = await setup.standIn(messages);
    const answer = await setup.registry.streamSimple(model, { messages }).result();
    expect(answer).toMatchObject({ model: "auto", stopReason: "error" });
    expect(answer.errorMessage).toContain(error);
    expect(setup.streamUpstream).not.toHaveBeenCalled();
  });

  test("uses a preview only while the full input still matches, including text added by a hook", async () => {
    const setup = await rewriteFixture(initialRule, "custom");
    const model = await setup.standIn([user("first")]);
    await setup.registry
      .streamSimple(
        model,
        { messages: [user("first plus secret-marker")] },
        { sessionId: "session-1" },
      )
      .result();
    expect(setup.run.mock.calls.map(([, call]) => call.method)).toStrictEqual([
      "rewrite",
      "route",
      "rewrite",
    ]);
    expect(setup.streamUpstream.mock.calls[0]?.[1].messages.at(-1)).toStrictEqual(
      user("first plus clean"),
    );
  });

  test("reruns a kept preview when a new version is published before streaming", async () => {
    const setup = await rewriteFixture(initialRule, "custom");
    const input = [user("secret-marker")];
    const model = await setup.standIn(input);
    await setup.publishRewrite(redact.replace("'clean'", "'new redaction'"));
    await setup.registry
      .streamSimple(model, { messages: input }, { sessionId: "session-1" })
      .result();
    expect(setup.run.mock.calls.map(([, call]) => call.method)).toStrictEqual([
      "rewrite",
      "route",
      "rewrite",
    ]);
    expect(setup.streamUpstream.mock.calls[0]?.[1].messages.at(-1)).toStrictEqual(
      user("new redaction"),
    );
  });

  test.each([
    { spelling: "cancelled without a send signal", sendOptions: {} },
    {
      spelling: "cancelled with a different send signal",
      sendOptions: { signal: new AbortController().signal },
    },
  ])("does not stream a retained preview $spelling", async ({ sendOptions }) => {
    const setup = await rewriteFixture({ ...initialRule, source: unchanged }, "custom");
    const virtual = setup.registry.find("router", "auto");
    assert(virtual !== undefined);
    const owner = new AbortController();
    const messages = [user("secret-marker")];
    const { model } = await setup.runtime.resolveModel(virtual, messages, {
      reason: "user",
      thinkingLevel: "off",
      signal: owner.signal,
    });
    owner.abort(new Error("Request abandoned"));
    await setup.publishRewrite(redact);
    const answer = await setup.registry
      .streamSimple(model, { messages }, { sessionId: "session-1", ...sendOptions })
      .result();
    expect(answer.stopReason).toBe("error");
    expect(answer.errorMessage).toContain("Request abandoned");
    expect(setup.streamUpstream).not.toHaveBeenCalled();
  });

  test("reruns an abandoned preview after the priority of a selected rule changes", async () => {
    const setup = await rewriteFixture(initialRule, "custom");
    await setup.publishRewrite(
      `export default { rewrite({request}) { const first = request.context.messages[0]; first.content = first.content.replace("clean", "final"); } };`,
      "second",
    );
    await setup.save({
      ...customModel,
      rewrite_rules: [selection, { kind: "custom", rule_id: "second" }],
    });
    const messages = [user("secret-marker")];
    const model = await setup.standIn(messages);
    assert(Result.isSuccess(await setup.store.updateRewritePriority("custom", "second", 0)));
    expect(setup.registry.find(model.provider, model.id)).toBeUndefined();
    const answer = await setup.registry
      .streamSimple(model, { messages }, { sessionId: "session-1" })
      .result();
    expect(answer).toMatchObject({ stopReason: "stop", provider: "small", model: "one" });
    expect(setup.streamUpstream.mock.calls[0]?.[1].messages.at(-1)).toStrictEqual(user("clean"));
    expect(setup.run.mock.calls.map(([, call]) => call.method)).toStrictEqual([
      "rewrite",
      "rewrite",
      "route",
      "rewrite",
      "rewrite",
    ]);
  });

  test("keeps the pending route but not a preview that used a revoked rule", async () => {
    const setup = await rewriteFixture(initialRule, "custom");
    const messages = [user("secret-marker")];
    const model = await setup.standIn(messages);
    await setup.save({
      ...customModel,
      rewrite_rules: [{ kind: "builtin", rule_id: "compact_git_diff" }],
    });
    assert(Result.isSuccess(await setup.store.revokeRewrite(selection.rule_id)));
    const answered = await setup.registry
      .streamSimple(model, { messages }, { sessionId: "session-1" })
      .result();
    expect(answered).toMatchObject({ provider: "small", model: "one", stopReason: "stop" });
    expect(setup.streamUpstream.mock.calls[0]?.[1].messages.at(-1)).toStrictEqual(
      user("secret-marker"),
    );
  });

  test.each(["user", "direct"] as const)(
    "isolates a pending %s stand-in from another Pi runtime",
    async (reason) => {
      const a = await rewriteFixture();
      const b = await rewriteFixture();
      const messages = [user("secret-marker")];
      const virtual = a.registry.find("router", "auto");
      assert(virtual !== undefined);
      registerStandIn(b.registry);
      const { model } = await a.runtime.resolveModel(virtual, messages, {
        reason,
        thinkingLevel: "off",
      });
      expect(a.registry.getProvider(model.provider)?.getModels()).toContain(model);
      expect(b.registry.getProvider(model.provider)?.getModels()).not.toContain(model);
      expect(b.registry.find(model.provider, model.id)).toBeUndefined();
      const rejected = await b.registry.streamSimple(model, { messages }).result();
      expect(rejected.errorMessage).toContain("can't be used directly");
      expect(a.streamUpstream).not.toHaveBeenCalled();
      expect(b.streamUpstream).not.toHaveBeenCalled();
      await expect(a.registry.streamSimple(model, { messages }).result()).resolves.toMatchObject({
        stopReason: "stop",
        provider: "small",
        model: "one",
      });
    },
  );

  test("preserves incremental system messages when rewriting changes nothing", async () => {
    const setup = await rewriteFixture({ ...initialRule, source: unchanged });
    const tool = {
      name: "bash",
      description: "tool",
      parameters: Type.Object({ command: Type.String() }),
    };
    const messages: Array<Message> = [
      user("original"),
      { role: "system", timestamp: 1, content: "one", toolsAdded: [tool] },
      user("next"),
      { role: "system", timestamp: 2, content: "two" },
    ];
    const model = await setup.standIn(messages);
    const answer = await setup.registry
      .streamSimple(
        model,
        { messages },
        {
          apiKey: "stand-in-key",
          maxTokens: 12,
          sessionId: "test",
          headers: { test: "hook-value" },
        },
      )
      .result();
    await setup.save(staticModel);
    const virtual = setup.registry.find("router", "auto");
    assert(virtual !== undefined);
    await expect(
      setup.registry.streamSimple(virtual, { messages }).result(),
    ).resolves.toMatchObject({ stopReason: "stop" });
    const [sent, plain] = setup.streamUpstream.mock.calls;
    const withoutRules = plain?.[1].messages;
    const withRules = sent?.[1].messages;
    expect(withoutRules).toStrictEqual(messages);
    expect(withRules).toStrictEqual(withoutRules);
    expect(sent?.[2]).toMatchObject({
      apiKey: "offline",
      maxTokens: 12,
      sessionId: "test",
      headers: { test: "hook-value" },
    });
    expect(answer).toMatchObject({
      provider: "small",
      model: "one",
      stopReason: "stop",
      diagnostics: [
        {
          type: "pi_messages_rewrite",
          details: {
            policyId: "auto",
            policyVersion: 0,
            changed: false,
            tokenCountChange: 0,
            messageCountChange: 0,
            systemPromptChanged: false,
          },
        },
      ],
    });
  });

  test("cancellation stops the rewrite before opening the upstream stream", async () => {
    const setup = await rewriteFixture();
    const controller = new AbortController();
    const messages = [user("secret-marker")];
    const model = await setup.standIn(messages);
    setup.run.mockImplementationOnce(async () => {
      controller.abort();
      return { ok: true, value: { messages }, loadMs: 0, runMs: 0 };
    });
    const answer = await setup.registry
      .streamSimple(model, { messages }, { signal: controller.signal })
      .result();
    expect(answer).toMatchObject({ stopReason: "aborted", model: "auto" });
    expect(setup.streamUpstream).not.toHaveBeenCalled();
  });
  test.each([
    `{ systemPrompt: "new", messages: i.request.context.messages.filter }`,
    `{ messages: [{ role: "user", content: "clean", timestamp: 0 }], systemPrompt: undefined }`,
    `{ request: { context: { messages: () => 1 } }, messages: i.request.context.messages }`,
    `(() => { const m = [...i.request.context.messages]; m.toJSON = () => undefined; return { systemPrompt: "new", messages: m }; })()`,
    `{ systemPrompt: "new", messages: undefined }`,
    `{ systemPrompt: "new", context: { messages: Symbol("m") } }`,
    `(i.request.context.messages = () => 1, undefined)`,
    `Object.create({ get messages() { return undefined; } }, { systemPrompt: { value: "new" } })`,
    `(i.request.context.systemPrompt = null, undefined)`,
  ])("fails closed when an explicit replacement is invalid: %s", async (output) => {
    const setup = await rewriteFixture({
      ...initialRule,
      source: `export default { rewrite(i) { return ${output}; } };`,
    });
    const messages: Array<Message> = [
      { role: "system", content: "private prompt", timestamp: 0 },
      user("secret-marker"),
    ];
    const { answer } = await setup.send(messages);
    expect(answer.stopReason).toBe("error");
    expect(answer.errorMessage).toContain("invalid_output");
    expect(setup.streamUpstream).not.toHaveBeenCalled();
  });

  test.each([
    `{ systemPrompt: new Date(0) }`,
    `{ request: { context: { systemPrompt: { toJSON() { return "not a string"; } } } } }`,
    `{ messages: { toJSON() { return i.request.context.messages; } }, systemPrompt: "new" }`,
    `{ context: { messages: { toJSON: () => i.request.context.messages } } }`,
    `(i.request.context.systemPrompt = new Date(0), null)`,
  ])("rejects fields that acquire the right type only in JSON: %s", async (output) => {
    const setup = await rewriteFixture({
      ...initialRule,
      source: `export default { rewrite(i) { return ${output}; } };`,
    });
    const { answer } = await setup.send([user("secret-marker")]);
    expect(answer.errorMessage).toContain("invalid_output");
    expect(setup.streamUpstream).not.toHaveBeenCalled();
  });

  test.each([
    `{ systemPrompt: "private fallback", context: { systemPrompt: undefined }, messages }`,
    `{ context: { systemPrompt: "private fallback", messages }, request: { context: { systemPrompt: undefined } } }`,
  ])("never restores a shallower prompt shadowed by undefined: %s", async (output) => {
    const setup = await rewriteFixture({
      ...initialRule,
      source: `export default { rewrite({ request: { context: { messages } } }) { return ${output}; } };`,
    });
    await expect(setup.send([user("question")])).resolves.toMatchObject({
      answer: { stopReason: "stop" },
    });
    expect(setup.streamUpstream.mock.calls[0]?.[1].messages[0]).toMatchObject({
      role: "system",
      content: "",
    });
  });

  test.each([
    [
      `assistant.responseId = { invalid: true }; assistant.thinkingLevel = "impossible"; assistant.endTurn = "yes";`,
    ],
    [`assistant.responseId = 1;`],
    [`assistant.thinkingLevel = "impossible";`],
    [`assistant.endTurn = "yes";`],
    [
      `assistant.deferred = { provider: "small", modelId: "one", api: "offline-api", id: "job", pollAfterMs: "later" };`,
    ],
    [`assistant.providerThinkingLevel = 3;`],
    [`assistant.usage.reasoning = "many";`],
    [`assistant.usage.cost.totalFromProvider = "true";`],
    [`tool.usage = "not usage";`],
    [`tool.usage = { ...assistant.usage, cacheWrite1h: "many" };`],
    [`tool.durationMs = "later";`],
  ])("blocks invalid provider-facing message fields: %s", async (mutation) => {
    const setup = await rewriteFixture({
      ...initialRule,
      source: `export default { rewrite({ request }) {
      const assistant = request.context.messages.find(m => m.role === "assistant");
      const tool = request.context.messages.find(m => m.role === "toolResult");
      ${mutation}
    } };`,
    });
    const { assistant, result } = bashExchange("echo marker", "marker");
    const { answer } = await setup.send([user("question"), assistant, result]);
    expect(answer.errorMessage).toContain("invalid_output");
    expect(setup.streamUpstream).not.toHaveBeenCalled();
  });

  test("accepts explicit undefined metadata and keeps unknown future fields on rewritten messages", async () => {
    const setup = await rewriteFixture();
    await setup.save({
      ...staticModel,
      rewrite_rules: [{ kind: "builtin", rule_id: "compact_git_diff" }],
    });
    const pair = bashExchange("printf marker", "marker");
    const assistant = explicitUndefined(
      {
        ...pair.assistant,
        thinkingLevel: "off" as const,
        endTurn: false,
        responseId: "unused",
        futureField: { remains: true },
      },
      "thinkingLevel",
      "endTurn",
      "responseId",
    );
    const tool = explicitUndefined(
      { ...pair.result, usage: pair.assistant.usage, durationMs: 1, futureField: "remains" },
      "usage",
      "durationMs",
    );
    await expect(setup.send([user("question"), assistant, tool])).resolves.toMatchObject({
      answer: { stopReason: "stop" },
    });
    expect(setup.streamUpstream.mock.calls[0]?.[1].messages.slice(-2)).toStrictEqual([
      assistant,
      tool,
    ]);
  });

  test.each([`i.request.context.messages`, `() => 1`, `new Date(0)`])(
    "rejects an invalid context container despite a valid prompt: %s",
    async (value) => {
      const setup = await rewriteFixture({
        ...initialRule,
        source: `export default { rewrite(i) { return { systemPrompt: "new", context: ${value} }; } };`,
      });
      const { answer } = await setup.send([user("secret-marker")]);
      expect(answer.stopReason).toBe("error");
      expect(answer.errorMessage).toContain("invalid_output");
      expect(setup.streamUpstream).not.toHaveBeenCalled();
    },
  );

  test.each([`"bad"`, `{ context: 5 }`, `{ context: /invalid/ }`])(
    "rejects an invalid request container despite a valid prompt: %s",
    async (value) => {
      const setup = await rewriteFixture({
        ...initialRule,
        source: `export default { rewrite() { return { systemPrompt: "new", request: ${value} }; } };`,
      });
      const { answer } = await setup.send([user("secret-marker")]);
      expect(answer.stopReason).toBe("error");
      expect(answer.errorMessage).toContain("invalid_output");
      expect(setup.streamUpstream).not.toHaveBeenCalled();
    },
  );

  test("reads a stateful request.context getter only once rather than restoring original text", async () => {
    const source = `export default { rewrite() {
      let reads = 0;
      return { systemPrompt: "new", request: { get context() {
        reads += 1;
        return reads === 1 ? { messages: [{ role: "user", content: "clean", timestamp: 0 }] } : undefined;
      } } };
    } };`;
    const setup = await rewriteFixture({ ...initialRule, source });
    await expect(setup.send([user("secret-marker")])).resolves.toMatchObject({
      answer: { stopReason: "stop" },
    });
    expect(
      setup.streamUpstream.mock.calls.map(([, context]) => context.messages.at(-1)),
    ).toStrictEqual([user("clean")]);
  });

  test("a used loop stand-in is neither discoverable nor callable with caller headers", async () => {
    const setup = await rewriteFixture();
    const messages = [user("secret-marker")];
    const model = await setup.standIn(messages);
    await expect(setup.registry.streamSimple(model, { messages }).result()).resolves.toMatchObject({
      stopReason: "stop",
    });
    const reused = await setup.registry
      .streamSimple(model, { messages }, { headers: { "x-caller": "caller-only" } })
      .result();
    expect(reused.stopReason).toBe("error");
    expect(reused.errorMessage).toContain("can't be used directly");
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(setup.registry.find(model.provider, model.id)).toBeUndefined();
    expect(setup.registry.getAll()).not.toContain(model);
    expect(setup.registry.getAvailable()).not.toContain(model);
    expect(setup.streamUpstream).toHaveBeenCalledTimes(1);
  });

  test("a stand-in disappears synchronously when streaming starts", async () => {
    const setup = await rewriteFixture();
    const messages = [user("question")];
    const model = await setup.standIn(messages);
    const provider = setup.runtime.getProvider(model.provider);
    assert(provider?.streamSimple !== undefined);
    expect(setup.registry.find(model.provider, model.id)).toBe(model);
    const stream = provider.streamSimple(model, normalizeContext({ messages }));
    expect(setup.registry.find(model.provider, model.id)).toBeUndefined();
    await expect(stream.result()).resolves.toMatchObject({ stopReason: "stop" });
  });

  test("a copied stand-in cannot consume the original model's request", async () => {
    const setup = await rewriteFixture();
    const messages = [user("secret-marker")];
    const model = await setup.standIn(messages);
    const answer = await setup.registry.streamSimple({ ...model }, { messages }).result();
    expect(answer.stopReason).toBe("error");
    expect(answer.errorMessage).toContain("can't be used directly");
    expect(setup.streamUpstream).not.toHaveBeenCalled();
    await expect(setup.registry.streamSimple(model, { messages }).result()).resolves.toMatchObject({
      stopReason: "stop",
    });
    expect(setup.streamUpstream).toHaveBeenCalledTimes(1);
  });

  test("a replacement provider still dispatches a request owned by the original router instance", async () => {
    const setup = await rewriteFixture();
    const messages = [user("secret-marker")];
    const model = await setup.standIn(messages);
    const original = setup.registry.getProvider("router-rewrite");
    assert(original !== undefined);
    const stream = vi.spyOn(original, "streamSimple");
    const next = new ModelRegistry(setup.runtime);
    registerStandIn(next, true);
    expect(next.getProvider("router-rewrite")).not.toBe(original);

    await expect(next.streamSimple(model, { messages }).result()).resolves.toMatchObject({
      stopReason: "stop",
    });
    await expect(setup.send(messages)).resolves.toMatchObject({ answer: { stopReason: "stop" } });
    expect(
      setup.streamUpstream.mock.calls.map(([, context]) => context.messages.at(-1)),
    ).toStrictEqual([user("clean"), user("clean")]);
    expect(stream).not.toHaveBeenCalled();
  });

  test("a kept direct stand-in fails if the model was disabled before streaming", async () => {
    const setup = await rewriteFixture();
    const virtual = setup.registry.find("router", "auto");
    assert(virtual !== undefined);
    const messages = [user("question")];
    const route = await setup.runtime.resolveModel(virtual, messages, {
      reason: "direct",
      thinkingLevel: "off",
    });
    await setup.save({ ...staticModel, enabled: false });
    const answer = await setup.registry.streamSimple(route.model, { messages }).result();
    expect(answer).toMatchObject({ stopReason: "error", provider: "router", model: "auto" });
    expect(answer.errorMessage).toContain("disabled or deleted");
    expect(setup.streamUpstream).not.toHaveBeenCalled();
  });

  test("a live exception fails closed and never saves the rewrite input in the error text", async () => {
    const setup = await rewriteFixture({
      ...initialRule,
      source: `export default { rewrite(i) { throw new Error(i.request.context.messages[0].content); } };`,
    });
    await expect(setup.send([user("secret-marker")])).resolves.toMatchObject({
      answer: {
        stopReason: "error",
        errorMessage:
          "Rewriting failed for router/auto: Rule redact failed (execute). Test the rule to see its error.",
      },
    });
    expect(setup.streamUpstream).not.toHaveBeenCalled();
  });

  test.each([
    ["while (true) {}", `The rule used more than ${RULE_CPU_MS} ms of CPU time.`],
    [
      "return { messages: Object.assign([], { toJSON() { while (true) {} } }) };",
      `The rule ran for longer than ${RULE_WALL_MS} ms.`,
    ],
    ["return new Promise(() => {});", "The rule is waiting for a promise that never settles."],
  ])("reports a sandbox limit without opening the provider: %s", async (body, message) => {
    const setup = await rewriteFixture({
      ...initialRule,
      source: `export default { rewrite() { ${body} } };`,
    });
    const { answer } = await setup.send([user("question")]);
    expect(answer.stopReason).toBe("error");
    expect(answer.errorMessage).toBe(
      `Rewriting failed for router/auto: Rule redact failed (execute). ${message}`,
    );
    expect(setup.streamUpstream).not.toHaveBeenCalled();
  });

  test("drops an old saved exception from the next provider request", async () => {
    const setup = await rewriteFixture({ ...initialRule, source: unchanged });
    const failed = failedMessage("previous private error");
    await expect(setup.send([user("first"), failed, user("continue")])).resolves.toMatchObject({
      answer: { stopReason: "stop" },
    });
    expect(setup.streamUpstream).toHaveBeenCalledTimes(1);
    expect(setup.streamUpstream.mock.calls[0]?.[1].messages[2]).not.toHaveProperty("errorMessage");
    expect(failed.errorMessage).toBe("previous private error");
  });
});
