import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Result } from "effect";
import { assert, describe, expect, test, vi } from "vitest";
import type { RunRule } from "../contract.ts";
import { testRewriteRule } from "../rewrite-test.ts";
import { bashExchange, fixture, staticModel, user } from "./router-fixture.ts";

const source = "export default { rewrite() { return { systemPrompt: 'Be brief.' }; } };";
const draft = {
  rule_id: "rewrite-me",
  name: "Rewrite",
  description: "Changes the prompt.",
  source,
  priority: 1,
};

async function setup() {
  const router = await fixture();

  async function check(body: unknown, runner: RunRule = router.run) {
    const result = await testRewriteRule(body, {
      store: router.store,
      registry: router.registry,
      runRule: runner,
    });
    assert(Result.isSuccess(result));

    return result.success;
  }

  return { ...router, check };
}

describe("rewrite rule test", () => {
  test("runs an inline rule without writing the store or calling a model", async () => {
    const { check, classify, path, save, runtime } = await setup();
    await save(staticModel);
    const stream = vi.spyOn(runtime, "streamSimple");
    const before = readFileSync(path, "utf8");
    await expect(check({ source })).resolves.toMatchObject({ ok: true, rule: { mode: "inline" } });

    expect(readFileSync(path, "utf8")).toBe(before);
    expect(classify).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
  });

  test.each([{}, { kind: "custom" }])(
    "tests the active published custom revision (%j)",
    async (kind) => {
      const { check, store } = await setup();
      assert(Result.isSuccess(await store.publishRewrite({ ...draft, source: "old" })));
      assert(Result.isSuccess(await store.publishRewrite(draft)));
      const result = await check({ ...kind, rule_id: draft.rule_id });

      expect(result).toMatchObject({
        ok: true,
        rule: { mode: "active", ruleId: draft.rule_id, version: 2 },
        rewritten: { context: { systemPrompt: "Be brief." } },
      });
    },
  );

  test.each(["compact_git_diff", "compact_git_status", "compact_grep"])(
    "runs built-in %s directly with or without kind",
    async (rule_id) => {
      const { check, run } = await setup();
      const result = { ok: true, rule: { mode: "builtin", ruleId: rule_id, rulesetVersion: 1 } };
      await expect(check({ rule_id })).resolves.toMatchObject(result);
      await expect(check({ rule_id, kind: "builtin" })).resolves.toMatchObject(result);
      expect(run).not.toHaveBeenCalled();
    },
  );

  test.each([
    {
      messages: [
        {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "private failure",
          timestamp: 1,
        },
      ],
      inspected: "request.context.messages[0].errorMessage",
      expected: "private failure",
    },
    {
      messages: [
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "call", name: "bash", arguments: {} }],
          thinkingLevel: "low",
          responseModel: "answer",
          responseId: "reply",
          providerThinkingLevel: "tiny",
          diagnostics: [
            {
              type: "run",
              timestamp: 1,
              error: { message: "saved", code: 17 },
              details: { test: true },
            },
          ],
          deferred: {
            provider: "small",
            modelId: "one",
            api: "offline-api",
            id: "wait",
            pollAfterMs: 10,
            expiresAt: 99,
            data: [1],
          },
          rawStopReason: "paused",
          endTurn: false,
          durationMs: 3,
        },
        {
          role: "toolResult",
          toolCallId: "call",
          toolName: "bash",
          content: [],
          durationMs: 6,
          nestedCalls: {
            complete: true,
            calls: [
              {
                id: "nested",
                name: "read",
                status: "error",
                durationMs: 1,
                error: "bad",
                arguments: { path: "sample" },
              },
            ],
          },
        },
      ],
      inspected:
        '[request.context.messages[0].diagnostics[0].error.message, request.context.messages[1].nestedCalls.calls[0].name, request.context.messages[1].durationMs].join("/")',
      expected: "saved/read/6",
    },
  ])(
    "passes known Pi message metadata to the sample rule: $expected",
    async ({ expected, inspected, messages }) => {
      const { check } = await setup();
      await expect(
        check({
          source: `export default { rewrite({request}) { return {systemPrompt: ${inspected}}; } };`,
          request: { context: { messages } },
        }),
      ).resolves.toMatchObject({
        ok: true,
        rewritten: { context: { messages, systemPrompt: expected } },
      });
    },
  );

  test.each(["none", "short", "long"])(
    "exposes cacheRetention %s to draft rewrite rules",
    async (cacheRetention) => {
      const { check } = await setup();
      await expect(
        check({
          source: `export default { rewrite({ request }) { return { systemPrompt: request.options.cacheRetention ?? "default" }; } };`,
          request: { options: { cacheRetention } },
        }),
      ).resolves.toMatchObject({
        ok: true,
        rewritten: { context: { systemPrompt: cacheRetention } },
      });
    },
  );

  test("reports rewritten context, identity, timing and every required impact field", async () => {
    const { check } = await setup();
    const sourceSha256 = createHash("sha256").update(source).digest("hex");
    const messages = [user("Keep this message.")];
    const result = await check({ source, request: { context: { messages } } });

    expect(result).toStrictEqual({
      ok: true,
      rule: { mode: "inline", sourceSha256 },
      sourceSha256,
      rewritten: { context: { messages, systemPrompt: "Be brief." } },
      diagnostics: { loadMs: expect.any(Number) as unknown, runMs: expect.any(Number) as unknown },
      impact: {
        policyId: "inline",
        policyVersion: 0,
        policySourceSha256: sourceSha256,
        changed: true,
        estimatedInputTokensBefore: expect.any(Number) as unknown,
        estimatedInputTokensAfter: expect.any(Number) as unknown,
        estimatedInputTokensDelta: expect.any(Number) as unknown,
        messagesBefore: 1,
        messagesAfter: 1,
        systemPromptChanged: true,
      },
    });
  });

  test("runs only the test rule and supplies no profile even for a virtual model", async () => {
    const { check, store } = await setup();
    assert(Result.isSuccess(await store.publishRewrite({ ...draft, source: "do not run" })));
    assert(
      Result.isSuccess(
        await store.createModel({
          ...staticModel,
          rewrite_rules: [
            { kind: "custom", rule_id: draft.rule_id },
            { kind: "builtin", rule_id: "compact_grep" },
          ],
        }),
      ),
    );
    const runner = vi
      .fn<RunRule>()
      .mockResolvedValue({ ok: true, value: { systemPrompt: "sample" }, loadMs: 1, runMs: 2 });
    const output = Array.from({ length: 32 }, (_, i) => `file:${i}:match`).join("\n");
    const {
      assistant: { errorMessage: _syntheticError, ...assistant },
      result,
    } = bashExchange("rg -n query", output);
    const messages = [user("Original"), assistant, result];
    const request = {
      model: staticModel.id,
      context: {
        messages,
        tools: [
          {
            name: "bash",
            description: "Shell",
            parameters: { type: "object", required: ["command"] },
          },
        ],
      },
      options: { maxTokens: 100, sessionId: "test", reasoning: "low" },
    };
    await expect(check({ rule_id: "compact_grep", request })).resolves.toMatchObject({
      ok: true,
      impact: { changed: true },
    });
    await expect(check({ source, request }, runner)).resolves.toMatchObject({
      ok: true,
      rewritten: { context: { messages } },
    });

    expect(runner).toHaveBeenCalledExactlyOnceWith(
      source,
      { method: "rewrite", input: { request } },
      undefined,
    );
  });

  test("preserves images, signed thinking, tool arguments, result details and tool schemas in samples", async () => {
    const { check } = await setup();
    const runner = vi
      .fn<RunRule>()
      .mockResolvedValue({ ok: true, value: { systemPrompt: "sample" }, loadMs: 1, runMs: 2 });
    const usage = {
      input: 9,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 14,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const messages = [
      {
        role: "user",
        content: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }],
        timestamp: 0,
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Think.", thinkingSignature: "signed" },
          { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "git status" } },
        ],
        api: "offline-api",
        provider: "small",
        model: "one",
        usage,
        stopReason: "toolUse",
        timestamp: 1,
      },
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "bash",
        isError: false,
        content: [{ type: "text", text: "Done" }],
        details: { code: 0 },
        timestamp: 2,
      },
    ];
    const tools = [
      {
        name: "bash",
        description: "Shell",
        parameters: { type: "object", properties: { command: { type: "string" } } },
      },
    ];
    const request = { model: "small/one", context: { messages, tools }, options: {} };
    await expect(check({ source, request }, runner)).resolves.toMatchObject({ ok: true });

    expect(runner).toHaveBeenCalledExactlyOnceWith(
      source,
      { method: "rewrite", input: { request } },
      undefined,
    );
  });

  test("defaults to the first available model and a synthetic user message", async () => {
    const { check } = await setup();
    const runner = vi
      .fn<RunRule>()
      .mockResolvedValue({ ok: true, value: { systemPrompt: "sample" }, loadMs: 1, runMs: 2 });
    await check({ source }, runner);

    expect(runner).toHaveBeenCalledExactlyOnceWith(
      source,
      {
        method: "rewrite",
        input: {
          request: {
            model: "small/one",
            context: { messages: [user("This is a sample message for testing a rewrite rule.")] },
            options: {},
          },
        },
      },
      undefined,
    );
  });

  test("reports resolve for a missing active rule", async () => {
    const { check, run } = await setup();
    await expect(check({ rule_id: "missing" })).resolves.toMatchObject({
      ok: false,
      phase: "resolve",
      message: expect.stringContaining("missing") as unknown,
    });
    expect(run).not.toHaveBeenCalled();
  });

  test.each(["setup", "load", "execute"] as const)(
    "reports %s when the sandbox fails in that phase",
    async (phase) => {
      const { check } = await setup();
      const runner = vi
        .fn<RunRule>()
        .mockResolvedValue({ ok: false, phase, message: "Sandbox failed" });
      await expect(check({ source }, runner)).resolves.toMatchObject({
        ok: false,
        phase,
        message: "Sandbox failed",
      });
    },
  );

  test("reports invalid_output using the real sandbox and output validator", async () => {
    const { check } = await setup();
    await expect(
      check({ source: "export default { rewrite() { return { messages: [] }; } };" }),
    ).resolves.toMatchObject({
      ok: false,
      phase: "invalid_output",
      message: expect.stringContaining("non-empty") as unknown,
    });
  });
});
