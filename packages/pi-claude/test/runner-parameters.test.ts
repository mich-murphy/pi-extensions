import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import { assert, describe, expect, test } from "vitest";
import { buildAgentRequest } from "../agent-request";
import { models } from "../models";
import {
  contextFixture,
  drain,
  modelFixture,
  requestFixture,
  sdkContentRecords,
  sdkPromptFixture,
  sonnet,
  textBlock,
} from "./fixtures";
import { capturedParameters } from "./runner-fixture";

async function effortFor(id: string, reasoning: SimpleStreamOptions["reasoning"]) {
  const entry = models.find((candidate) => candidate.id === id);
  const probe = modelFixture({ id, reasoning: entry?.reasoning ?? false });
  const stream = reasoning === undefined ? {} : { reasoning };
  const { options } = await capturedParameters(requestFixture(), probe, stream);

  return options && "effort" in options ? options.effort : "omitted";
}

describe("SDK query parameters", () => {
  test("starts each Pi turn in a stateless, tool-less SDK session with the complete transcript", async () => {
    const request = requestFixture({
      promptBlocks: [textBlock("first turn"), textBlock("second turn")],
    });

    const { prompt, options } = await capturedParameters(request);

    const messages = await drain(sdkPromptFixture(prompt));
    expect(messages).toHaveLength(1);
    expect(sdkContentRecords(messages[0]).map((block) => block.text)).toStrictEqual([
      "first turn",
      "second turn",
    ]);
    expect(options).toMatchObject({
      persistSession: false,
      includePartialMessages: true,
      systemPrompt: request.systemPrompt,
      settingSources: [],
      tools: [],
      env: { PATH: "/bin" },
    });
    expect(options?.resume).toBeUndefined();
    expect(options?.sessionId).toBeUndefined();
    expect(options?.maxTurns).toBe(8);
    assert(options?.mcpServers !== undefined, "test setup: SDK query has no MCP servers");
    expect(Object.keys(options.mcpServers)).toStrictEqual(["pi"]);
  });

  test("maps Pi reasoning levels to SDK effort, and omits effort for Haiku 4.5 and for unset reasoning", async () => {
    const levels = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
    const efforts = ["low", "low", "medium", "high", "xhigh", "max"];

    const reasoningModels = [
      "claude-5.5-sonnet",
      "claude-5.5-opus",
      "claude-5.2-fable",
      "claude-5.5-haiku",
    ];

    const observed = await Promise.all(
      reasoningModels.map(async (id) => [
        id,
        await Promise.all(levels.map(async (level) => effortFor(id, level))),
      ]),
    );

    expect(Object.fromEntries(observed)).toStrictEqual(
      Object.fromEntries(reasoningModels.map((id) => [id, efforts])),
    );
    await expect(effortFor("claude-5.5-sonnet", undefined)).resolves.toBe("omitted");
    await expect(
      Promise.all(levels.map(async (level) => effortFor("claude-4.5-haiku", level))),
    ).resolves.toStrictEqual(levels.map(() => "omitted"));
  });

  test.each([
    ["xhigh", 16_384],
    ["max", 16_384],
  ] as const)(
    "uses a manual thinking budget for Haiku 4.5 at %s",
    async (reasoning, budgetTokens) => {
      const model = modelFixture({ id: "claude-4.5-haiku", reasoning: true });
      const { options } = await capturedParameters(requestFixture(), model, { reasoning });

      expect(options?.thinking).toStrictEqual({ type: "enabled", budgetTokens });
      expect(options?.effort).toBeUndefined();
    },
  );

  test("explicitly disables Haiku 4.5 thinking when Pi reasoning is off", async () => {
    const model = modelFixture({ id: "claude-4.5-haiku", reasoning: true });
    const { options } = await capturedParameters(requestFixture(), model);

    expect(options?.thinking).toStrictEqual({ type: "disabled" });
    expect(options?.effort).toBeUndefined();
  });

  test.each(["claude-haiku-4-5-20251001"])(
    "recognizes the manual thinking selector %s for custom models",
    async (id) => {
      const { options } = await capturedParameters(
        requestFixture(),
        modelFixture({ id, reasoning: true }),
        { reasoning: "low" },
      );

      expect(options?.thinking).toStrictEqual({ type: "enabled", budgetTokens: 2048 });
      expect(options?.effort).toBeUndefined();
    },
  );

  test.each([
    [128_000, 30_976],
    [Number.NaN, 2048],
  ])("bounds the custom manual thinking budget %s", async (budget, expected) => {
    const { options } = await capturedParameters(
      requestFixture(),
      { ...modelFixture({ id: "claude-4.5-haiku", reasoning: true }), maxTokens: 32_000 },
      { reasoning: "low", thinkingBudgets: { low: budget } },
    );

    expect(options?.thinking).toStrictEqual({ type: "enabled", budgetTokens: expected });
    expect(options?.effort).toBeUndefined();
  });

  test("does not enable thinking or effort for a custom non-reasoning model", async () => {
    const { options } = await capturedParameters(
      requestFixture(),
      modelFixture({ id: "custom", reasoning: false }),
      { reasoning: "high" },
    );

    expect(options?.thinking).toBeUndefined();
    expect(options?.effort).toBeUndefined();
  });

  test("sends at most four provider cache breakpoints, the last on the newest entry", async () => {
    const request = buildAgentRequest(
      contextFixture({
        systemPrompt: "s",
        messages: Array.from({ length: 41 }, (_, index) => ({
          role: "user",
          content: `entry ${index}`,
        })),
        tools: [],
      }),
    );

    const { prompt } = await capturedParameters(request);

    const [message] = await drain(sdkPromptFixture(prompt));
    const marked = sdkContentRecords(message).filter((block) => block.cache_control !== undefined);
    expect(marked).toHaveLength(4);
    expect(marked.at(-1)?.text).toContain("entry 40");
  });
});

describe("prompt cache settings", () => {
  test("names the session so the SDK skips its transcript-titling side request", async () => {
    const { options } = await capturedParameters(requestFixture());

    expect(options?.title).toMatch(/\S/u);
  });

  test.each([[{ cacheRetention: "none" }, undefined]] as const)(
    "maps stream options %j to every breakpoint's cache_control",
    async (retention, expected) => {
      const request = requestFixture({
        promptBlocks: [textBlock("a"), textBlock("b")],
        cacheBreakpoints: [0, 1],
      });

      const { prompt } = await capturedParameters(request, sonnet, retention);

      const [message] = await drain(sdkPromptFixture(prompt));
      expect(sdkContentRecords(message).map((block) => block.cache_control)).toStrictEqual([
        expected,
        expected,
      ]);
    },
  );
});

describe("SDK isolation options", () => {
  test("passes the exact isolation options", async () => {
    const { options } = await capturedParameters(requestFixture());
    assert(options !== undefined);
    expect(options.settingSources).toStrictEqual([]);
    expect(options.tools).toStrictEqual([]);
    expect(options.strictMcpConfig).toBe(true);
    expect(options.skills).toStrictEqual([]);
    expect(options.persistSession).toBe(false);
    expect(typeof options.title).toBe("string");
    assert(options.mcpServers !== undefined);
    expect(Object.keys(options.mcpServers)).toStrictEqual(["pi"]);
  });
});

describe("per-request output limit", () => {
  test.each([[4096, "4096"]])(
    "forwards an explicit maxTokens of %s to Claude Code",
    async (maxTokens, expected) => {
      const { options } = await capturedParameters(requestFixture(), sonnet, { maxTokens });
      expect(options?.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe(expected);
    },
  );

  test.each([0, Number.POSITIVE_INFINITY])(
    "ignores the non-positive or non-finite maxTokens %s",
    async (maxTokens) => {
      const { options } = await capturedParameters(requestFixture(), sonnet, { maxTokens });
      expect(options?.env).not.toHaveProperty("CLAUDE_CODE_MAX_OUTPUT_TOKENS");
    },
  );
});
