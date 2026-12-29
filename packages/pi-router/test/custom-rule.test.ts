import { describe, expect, test, vi } from "vitest";
import { CLASSIFY_LIMIT_BYTES } from "../contract.ts";
import type { Candidate, Classification, ConfigSchema, RuleInput } from "../contract.ts";
import { runCustomRule } from "../custom-rule.ts";
import type { CustomRuleJob } from "../custom-rule.ts";
import { runRule } from "../sandbox.ts";

function candidate(id: string): Candidate {
  return {
    id: `offline/${id}`,
    routeId: `offline/${id}`,
    providerId: "offline",
    upstreamModel: id,
    billing: "byok",
    api: "offline-api",
    name: id,
    reasoning: false,
    input: ["text"],
    supportsImages: false,
    supportsReasoning: false,
    contextWindow: 200_000,
    maxTokens: 8192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

const input: RuleInput = {
  version: 1,
  profile: {
    id: "auto",
    routing: { componentId: "my-rule", config: {} },
    contextRewritingComponents: [],
  },
  request: {
    model: "auto",
    estimatedInputTokens: 10,
    messageCount: 1,
    hasImages: false,
    hasTools: false,
    toolNames: [],
    reasoningRequested: false,
    hasSessionId: true,
    lastUserText: "hello",
    context: { messages: [{ role: "user", content: "hello" }] },
  },
  candidates: [candidate("small"), candidate("large")],
  defaultCandidateId: "offline/small",
};

const noSettings: ConfigSchema = { version: 1, fields: [] };

const anyNumber: unknown = expect.any(Number);

const namesTheModelSetting: unknown = expect.stringContaining("model");

const complex: Classification = {
  ok: true,
  model: "typesafe/jev-latest",
  answers: { complex: { type: "bool", probability: 0.9 } },
};

const CLASSIFY = `{ classify: { model: "typesafe/jev-latest", context: { state: { text: input.request.lastUserText }, questions: { complex: { type: "bool", instructions: "Hard?", criteria: { true: "yes", false: "no" } } } } } }`;

function job(source: string, changes: Partial<CustomRuleJob> = {}): CustomRuleJob {
  return {
    source,
    configSchema: noSettings,
    input,
    runRule,
    classify: async () => complex,
    ...changes,
  };
}

describe("a rule that picks a candidate", () => {
  test("returns the chosen candidate and its reason", async () => {
    const outcome = await runCustomRule(
      job(
        `export default { async route(input) { return { candidateId: input.candidates[1].id, reason: "bigger" }; } };`,
      ),
    );

    expect(outcome).toMatchObject({
      ok: true,
      decision: { candidateId: "offline/large", reason: "bigger" },
      candidate: { routeId: "offline/large" },
    });
  });

  test.each([
    ["an unknown candidate", `{ candidateId: "offline/missing" }`, "offline/missing"],
    ["no candidate", `{ reason: "none" }`, "candidateId"],
    ["a reason that isn't text", `{ candidateId: "offline/small", reason: 5 }`, "reason"],
  ])("fails for %s", async (_name, result, message) => {
    const outcome = await runCustomRule(job(`export default { route() { return ${result}; } };`));

    const containsMessage: unknown = expect.stringContaining(message);

    expect(outcome).toMatchObject({ ok: false, phase: "decision", message: containsMessage });
  });

  test("cuts a long reason instead of failing", async () => {
    const outcome = await runCustomRule(
      job(
        `export default { route(input) { return { candidateId: input.defaultCandidateId, reason: "r".repeat(250_000) }; } };`,
      ),
    );

    expect(outcome).toMatchObject({ ok: true, decision: { reason: `${"r".repeat(999)}…` } });
  });

  test("cuts a long unknown candidate ID in its error", async () => {
    const outcome = await runCustomRule(
      job(`export default { route() { return { candidateId: "c".repeat(250_000) }; } };`),
    );

    expect(outcome).toMatchObject({
      ok: false,
      phase: "decision",
      message: `The rule returned an unknown candidate: ${"c".repeat(999)}…`,
    });
  });

  test("fails when the rule throws", async () => {
    const outcome = await runCustomRule(
      job(`export default { route() { throw new Error("broken rule"); } };`),
    );

    expect(outcome).toMatchObject({ ok: false, phase: "execute", message: "broken rule" });
  });
});

describe("settings", () => {
  test("are checked before the rule runs", async () => {
    const run = vi.fn<typeof runRule>();
    const outcome = await runCustomRule(
      job("export default {};", {
        configSchema: { version: 1, fields: [{ key: "model", label: "Model", kind: "model" }] },
        runRule: run,
      }),
    );

    expect(outcome).toMatchObject({
      ok: false,
      phase: "configuration",
      fields: [{ field: namesTheModelSetting }],
    });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("a rule that calls a decision model", () => {
  const afterClassify = `afterClassify(input, result) { return { candidateId: input.candidates[result.ok ? 1 : 0].id, reason: result.ok ? String(result.answers.complex.probability) : result.code }; }`;
  const source = `export default { route(input) { return ${CLASSIFY}; }, ${afterClassify} };`;

  test("passes the request out and the answers back", async () => {
    const classify = vi.fn<CustomRuleJob["classify"]>(async () => complex);
    const outcome = await runCustomRule(job(source, { classify }));

    expect(classify).toHaveBeenCalledExactlyOnceWith({
      model: "typesafe/jev-latest",
      context: {
        state: { text: "hello" },
        questions: {
          complex: { type: "bool", instructions: "Hard?", criteria: { true: "yes", false: "no" } },
        },
      },
    });
    expect(outcome).toMatchObject({
      ok: true,
      decision: { candidateId: "offline/large", reason: "0.9" },
      classification: complex,
      diagnostics: { classifyMs: anyNumber },
    });
  });

  test("lets the rule handle a failed decision model", async () => {
    const outcome = await runCustomRule(
      job(source, {
        classify: async () => ({
          ok: false,
          model: "typesafe/jev-latest",
          code: "unavailable",
          message: "No key",
        }),
      }),
    );

    expect(outcome).toMatchObject({
      ok: true,
      decision: { candidateId: "offline/small", reason: "unavailable" },
    });
  });

  test("can't ask for a second classification, even alongside a candidate", async () => {
    const classify = vi.fn<CustomRuleJob["classify"]>(async () => complex);
    const outcome = await runCustomRule(
      job(
        `export default { route(input) { return ${CLASSIFY}; }, afterClassify(input) { return { candidateId: input.defaultCandidateId, ...${CLASSIFY} }; } };`,
        { classify },
      ),
    );

    expect(outcome).toMatchObject({ ok: false, phase: "decision" });
    expect(classify).toHaveBeenCalledOnce();
  });

  test.each([
    [{ only: "the only option" }, false, 0],
    [{ small: "small", large: "large" }, true, 1],
  ])(
    "requires two choice labels before calling the classifier: %j",
    async (criteria, ok, calls) => {
      const classify = vi.fn<CustomRuleJob["classify"]>(async () => complex);
      const outcome = await runCustomRule(
        job(
          `export default { route() { return { classify: { model: "typesafe/jev-latest", context: { state: {}, questions: { selected: { type: "choice", instructions: "Choose", criteria: ${JSON.stringify(criteria)} } } } } }; }, ${afterClassify} };`,
          { classify },
        ),
      );

      expect(classify).toHaveBeenCalledTimes(calls);
      expect(outcome.ok).toBe(ok);
    },
  );

  test("fails without calling the model when the payload is invalid", async () => {
    const classify = vi.fn<CustomRuleJob["classify"]>(async () => complex);
    const outcome = await runCustomRule(
      job(`export default { route() { return { classify: { model: "x" } }; } };`, { classify }),
    );

    expect(outcome).toMatchObject({ ok: false, phase: "decision" });
    expect(classify).not.toHaveBeenCalled();
  });

  test.each([
    [CLASSIFY_LIMIT_BYTES, true],
    [CLASSIFY_LIMIT_BYTES + 1, false],
  ])("accepts a payload of %i bytes: %s", async (bytes, ok) => {
    const padded = `export default { route(input) { const value = ${CLASSIFY}; value.classify.context.state.text = ""; value.classify.context.state.text = "x".repeat(${bytes} - JSON.stringify(value).length); return value; }, ${afterClassify} };`;
    const outcome = await runCustomRule(job(padded));

    expect(outcome.ok).toBe(ok);
  });

  test("stops when the request is cancelled during the call", async () => {
    const controller = new AbortController();
    const outcome = await runCustomRule(
      job(source, {
        signal: controller.signal,
        classify: async () => {
          controller.abort();

          return complex;
        },
      }),
    );

    expect(outcome).toMatchObject({ ok: false, phase: "aborted" });
  });
});
