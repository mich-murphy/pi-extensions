import { readFileSync } from "node:fs";
import { Result } from "effect";
import { assert, describe, expect, test } from "vitest";
import { testRule } from "../rule-test.ts";
import {
  choosing,
  customModel,
  decisionModel,
  fixture,
  staticModel,
  user,
} from "./router-fixture.ts";

const RULE_SOURCE_LIMIT_BYTES = 262_144;

const DEFAULT_RULE =
  "export default { route(input) { return { candidateId: input.defaultCandidateId }; } };";

const ASKS_THE_JUDGE = `export default {
  route() {
    return { classify: { model: "judge/jev", context: { state: {}, questions: { hard: { type: "bool", instructions: "Hard?", criteria: { true: "yes", false: "no" } } } } } };
  },
  afterClassify(input, result) {
    return { candidateId: input.defaultCandidateId, reason: result.ok ? String(result.answers.hard.probability) : result.code };
  },
};`;

const noSettings = { version: 1, fields: [] };
const oneNumber = { version: 1, fields: [{ key: "limit", label: "Limit", kind: "number" }] };

function inline(source: string, changes: object = {}) {
  return { source, config_schema: noSettings, config: {}, ...changes };
}

async function setup() {
  const router = await fixture();
  const options = { store: router.store, registry: router.registry, runRule: router.run };

  async function check(body: unknown) {
    const result = await testRule(body, options);
    assert(Result.isSuccess(result));

    return result.success;
  }

  async function refuse(body: unknown) {
    const result = await testRule(body, options);
    assert(Result.isFailure(result));

    return result.failure;
  }

  return { ...router, check, refuse };
}

describe("an inline draft", () => {
  test("runs with the settings it was sent", async () => {
    const { check } = await setup();
    const result = await check(
      inline(
        `export default { route(input) { return { candidateId: input.candidates.find((c) => c.routeId === "large/one").id, reason: String(input.profile.routing.config.limit) }; } };`,
        { config_schema: oneNumber, config: { limit: 7 } },
      ),
    );

    expect(result).toMatchObject({
      ok: true,
      rule: { mode: "inline" },
      decision: {
        candidateId: "large/one",
        routeId: "large/one",
        providerId: "large",
        upstreamModel: "one",
        billing: "byok",
        reason: "7",
      },
      input: { request: { messageCount: 1 } },
    });
  });

  test.each([
    { condition: '!("contextRewritingComponents" in input.profile)', model: { profile: "auto" } },
    { condition: "Object.keys(input.profile).length === 2", model: { request: { model: "auto" } } },
  ])(
    "uses the live profile shape without rewrite rules: $condition",
    async ({ condition, model }) => {
      const router = await setup();
      const source = `export default { route(input) {
      return { candidateId: input.defaultCandidateId, reason: (${condition}) ? "live shape" : "wrong shape" };
    } };`;
      await router.publish(source);
      await router.save(customModel);
      const sent = await router.ask([user("hello")]);
      expect(sent.state).toMatchObject({ decision: { reason: "live shape" } });
      await expect(router.check(inline(source, model))).resolves.toMatchObject({
        ok: true,
        decision: { reason: "live shape" },
        input: { profile: { rewriteRules: [] } },
      });
    },
  );

  test("reports the model's rewrite selection without rewriting the routing test conversation", async () => {
    const { check, store, run } = await setup();
    const rewrite = { rule_id: "shorten", kind: "custom" } as const;
    assert(
      Result.isSuccess(
        await store.publishRewrite({
          rule_id: rewrite.rule_id,
          name: "Shorten",
          description: "Changes text",
          priority: 1,
          source: "export default { rewrite() { throw Error('should not run'); } };",
        }),
      ),
    );
    assert(Result.isSuccess(await store.createModel({ ...staticModel, rewrite_rules: [rewrite] })));
    const result = await check(
      inline(DEFAULT_RULE, {
        profile: staticModel.id,
        request: { context: { messages: [user("Original text")] } },
      }),
    );

    expect(result).toMatchObject({
      ok: true,
      input: { profile: { rewriteRules: [rewrite] }, request: { lastUserText: "Original text" } },
    });
    expect(run).toHaveBeenCalledExactlyOnceWith(
      DEFAULT_RULE,
      expect.objectContaining({
        method: "route",
        input: expect.objectContaining({
          profile: expect.objectContaining({ contextRewritingComponents: [rewrite] }) as unknown,
        }) as unknown,
      }),
      undefined,
    );
  });

  test("changes no saved data and calls no model", async () => {
    const { check, classify, path, save } = await setup();
    await save(staticModel);
    const before = readFileSync(path, "utf8");
    await check(inline(ASKS_THE_JUDGE));

    expect(readFileSync(path, "utf8")).toBe(before);
    expect(classify).not.toHaveBeenCalled();
  });

  test("runs the rule every time", async () => {
    const { check, run } = await setup();
    const body = inline(DEFAULT_RULE, { request: { options: { sessionId: "same" } } });
    await check(body);
    await check(body);

    expect(run).toHaveBeenCalledTimes(2);
  });

  test.each([
    ["no config", { source: DEFAULT_RULE, config_schema: noSettings }, "config"],
    ["config that isn't an object", inline(DEFAULT_RULE, { config: 5 }), "config"],
    [
      "a malformed schema",
      inline(DEFAULT_RULE, { config_schema: { version: 1, fields: [{ key: "a" }] } }),
      "config_schema.fields[0]",
    ],
    [
      "source that is too large",
      inline(DEFAULT_RULE.padEnd(RULE_SOURCE_LIMIT_BYTES + 1)),
      "source",
    ],
  ])("is refused with %s", async (_name, body, field) => {
    const { refuse } = await setup();
    const failure = await refuse(body);

    assert(failure.error === "invalid_request");
    expect(failure.status).toBe(400);
    expect(failure.fields.map((problem) => problem.field)).toContain(field);
  });
});

describe("a published rule", () => {
  test("runs the active version with a virtual model's saved settings", async () => {
    const { check, publish, save } = await setup();
    await publish(DEFAULT_RULE);
    await publish(choosing("large/one"));
    await save(customModel);

    await expect(check({ rule_id: "my-rule", profile: "auto" })).resolves.toMatchObject({
      ok: true,
      rule: { mode: "active", ruleId: "my-rule", version: 2 },
      decision: { routeId: "large/one" },
      input: {
        profile: { id: "auto", routing: { ruleId: "my-rule", config: {} }, rewriteRules: [] },
      },
    });
  });

  test("can't be sent with its own schema", async () => {
    const { publish, refuse } = await setup();
    await publish(DEFAULT_RULE);

    await expect(
      refuse({ rule_id: "my-rule", config: {}, config_schema: noSettings }),
    ).resolves.toMatchObject({ status: 400, fields: [{ field: "config_schema" }] });
  });

  test("needs config or a virtual model", async () => {
    const { publish, refuse } = await setup();
    await publish(DEFAULT_RULE);

    await expect(refuse({ rule_id: "my-rule" })).resolves.toMatchObject({ status: 400 });
  });

  test("fails to resolve when the virtual model uses another rule", async () => {
    const { check, publish, save } = await setup();
    await publish(DEFAULT_RULE);
    await save(staticModel);

    await expect(check({ rule_id: "my-rule", profile: "auto" })).resolves.toMatchObject({
      ok: false,
      phase: "resolve",
    });
  });
});

describe("failures", () => {
  test.each([
    ["resolve", { rule_id: "missing", config: {} }],
    ["resolve", inline(DEFAULT_RULE, { profile: "missing" })],
    ["resolve", inline(DEFAULT_RULE, { request: { model: "missing/model" } })],
    ["configuration", inline(DEFAULT_RULE, { config_schema: oneNumber })],
    ["load", inline("export default {")],
    ["execute", inline(`export default { route() { throw new Error("broken"); } };`)],
    ["decision", inline(`export default { route() { return { candidateId: "nope" }; } };`)],
  ])("report the phase %s", async (phase, body) => {
    const { check } = await setup();

    await expect(check(body)).resolves.toMatchObject({ ok: false, phase });
  });

  test("report the phase aborted when the test is cancelled", async () => {
    const { registry, run, store } = await setup();
    const options = { store, registry, runRule: run, signal: AbortSignal.abort() };

    await expect(testRule(inline(DEFAULT_RULE), options)).resolves.toMatchObject({
      success: { ok: false, phase: "aborted" },
    });
  });

  test("report the phase setup when the sandbox can't start", async () => {
    const { check, run } = await setup();
    run.mockResolvedValue({ ok: false, phase: "setup", message: "No runtime" });

    await expect(check(inline(DEFAULT_RULE))).resolves.toMatchObject({
      ok: false,
      phase: "setup",
      message: "No runtime",
    });
  });

  test("list the settings that don't fit", async () => {
    const { check } = await setup();

    await expect(
      check(inline(DEFAULT_RULE, { config_schema: oneNumber, config: { limit: "7" } })),
    ).resolves.toMatchObject({ ok: false, details: { fields: [{ field: "limit" }] } });
  });
});

describe("the decision model", () => {
  test("is replaced by the answer in the test", async () => {
    const { check } = await setup();
    const classification = { ok: true, answers: { hard: { type: "bool", probability: 0.25 } } };

    await expect(check(inline(ASKS_THE_JUDGE, { classification }))).resolves.toMatchObject({
      ok: true,
      decision: { reason: "0.25" },
      classification: { ...classification, model: "judge/jev" },
    });
  });

  test("reports dry_run_no_mock without an answer", async () => {
    const { check } = await setup();

    await expect(check(inline(ASKS_THE_JUDGE))).resolves.toMatchObject({
      ok: true,
      decision: { reason: "dry_run_no_mock" },
    });
  });
});

describe("the sample request", () => {
  test("reaches the rule unchanged", async () => {
    const { check } = await setup();
    const result = await check(
      inline(DEFAULT_RULE, {
        request: {
          model: "large/one",
          context: {
            systemPrompt: "Be brief.",
            messages: [user("first"), user("second")],
            tools: [{ name: "read", description: "Reads a file" }],
          },
          options: { reasoning: "high", maxTokens: 100, sessionId: "secret-session" },
        },
      }),
    );

    expect(result.input?.request).toMatchObject({
      model: "large/one",
      messageCount: 2,
      toolNames: ["read"],
      reasoningRequested: true,
      maxOutputTokens: 100,
      hasSessionId: true,
      lastUserText: "second",
      context: {
        systemPrompt: "Be brief.",
        tools: [{ name: "read", description: "Reads a file" }],
      },
    });
    expect(JSON.stringify(result)).not.toContain("secret-session");
  });

  test("keeps its own model name when profile is set", async () => {
    const { check, save } = await setup();
    await save(decisionModel);

    await expect(
      check(inline(DEFAULT_RULE, { profile: "auto", request: { model: "large/one" } })),
    ).resolves.toMatchObject({
      input: { profile: { id: "auto" }, request: { model: "large/one" } },
    });
  });

  test("defaults to a Static model's target, and otherwise to the first candidate", async () => {
    const { check, registry, save } = await setup();
    const [first, target] = registry
      .getAvailable()
      .filter(({ provider }) => provider !== "router")
      .map(({ provider, id }) => `${provider}/${id}`);
    await save({ ...staticModel, routing_rule_config: { modelId: target } });

    await expect(check(inline(DEFAULT_RULE, { profile: "auto" }))).resolves.toMatchObject({
      decision: { routeId: target },
    });
    await save(decisionModel);
    await expect(check(inline(DEFAULT_RULE, { profile: "auto" }))).resolves.toMatchObject({
      decision: { routeId: first },
    });
  });
});
