import type { Message, Tool } from "@earendil-works/pi-ai";
import { Result } from "effect";
import { Type } from "typebox";
import { assert, describe, expect, test } from "vitest";
import type { RewriteInput } from "../contract.ts";
import {
  buildRewriteInput,
  outgoingMessages,
  readRewriteOutput,
  rebuildMessages,
} from "../rewrite-input.ts";
import { runRewriteRule } from "../rewrite.ts";
import { runRule } from "../sandbox.ts";
import { bashExchange } from "./router-fixture.ts";

const image = { type: "image", data: "AAECAw==", mimeType: "image/png" } as const;
const user = { role: "user", content: "original", timestamp: 0 } as const;
const replacement = { ...user, content: "rewritten" };
const tool: Tool = {
  name: "bash",
  description: "Scripted Bash",
  parameters: Type.Object({
    command: Type.String(),
    nested: Type.Object({ count: Type.Integer() }),
  }),
};
const original: RewriteInput["request"]["context"] = {
  systemPrompt: "original prompt",
  messages: [user],
  tools: [tool],
};
const { assistant, result } = bashExchange("echo original", "original output");

async function returned(output: unknown) {
  const source = `export default { rewrite() { return ${JSON.stringify(output)}; } };`;
  const input = { request: { model: "auto", context: original, options: {} } };
  const run = await runRewriteRule({ rule: { kind: "inline", source }, input, runRule });
  return Result.map(run, ({ context }) => context);
}

describe("rewrite input and output", () => {
  test("C2–C4: a sandbox rule sees complete input and profile but not credentials, headers or environment", async () => {
    const messages: Array<Message> = [
      { role: "system", content: "first prompt", timestamp: 0 },
      { ...user, content: [image] },
      assistant,
      result,
      { role: "system", content: "additional prompt", toolsAdded: [tool], timestamp: 1 },
    ];
    const selection = { kind: "custom", rule_id: "redact" } as const;
    const input = buildRewriteInput({
      model: "auto",
      messages,
      reasoning: "low",
      profile: { id: "auto", max_thinking_level: "low", rewrite_rules: [selection] },
      options: {
        sessionId: "session",
        maxTokens: 55,
        cacheRetention: "none",
        apiKey: "key-marker",
        headers: { test: "header-marker" },
        env: { TEST: "env-marker" },
      },
    });
    const run = await runRewriteRule({
      rule: {
        kind: "inline",
        source:
          "export default { rewrite(input) { return { systemPrompt: JSON.stringify(input) }; } };",
      },
      input,
      runRule,
    });
    const { context } = Result.getOrThrow(run);
    assert(context.systemPrompt !== undefined);
    const visible: unknown = JSON.parse(context.systemPrompt);
    expect(visible).toStrictEqual({
      request: {
        model: "auto",
        context: {
          systemPrompt: "first prompt\n\nadditional prompt",
          messages: messages.slice(1, 4),
          tools: [tool],
        },
        options: { sessionId: "session", reasoning: "low", maxTokens: 55, cacheRetention: "none" },
      },
      profile: { id: "auto", maxThinkingLevel: "low", contextRewritingComponents: [selection] },
    });
  });

  test.each([
    { output: { messages: [replacement] }, expected: { ...original, messages: [replacement] } },
    { output: { systemPrompt: "new" }, expected: { ...original, systemPrompt: "new" } },
    {
      output: { messages: [replacement], systemPrompt: "new" },
      expected: { ...original, messages: [replacement], systemPrompt: "new" },
    },
    { output: [replacement], expected: { ...original, messages: [replacement] } },
  ])(
    "C6/C7: keeps every field the return value doesn't replace ($output)",
    async ({ output, expected }) => {
      expect(Result.getOrThrow(await returned(output))).toStrictEqual(expected);
    },
  );

  test("C8: applies request.context, context and top-level precedence independently for each field", async () => {
    const output = {
      messages: [user],
      systemPrompt: "top",
      context: { messages: [replacement], systemPrompt: "middle" },
      request: { context: { systemPrompt: "deep" } },
    };
    expect(Result.getOrThrow(await returned(output))).toStrictEqual({
      ...original,
      messages: [replacement],
      systemPrompt: "deep",
    });
    expect(
      Result.getOrThrow(await returned({ ...output, request: { context: { messages: [user] } } })),
    ).toStrictEqual({ ...original, systemPrompt: "middle" });
  });

  test.each([
    {},
    1,
    "text",
    { tools: [tool] },
    { messages: [] },
    { messages: [{ ...user, role: "system" }] },
    { messages: [{ ...user, content: 2 }] },
    { systemPrompt: null },
  ])("C11/C12: rejects malformed result %j", (value) => {
    expect(Result.isFailure(readRewriteOutput(original, value))).toBe(true);
  });

  test("C13: rejects removed or reordered tool calls while allowing pre-existing orphans", () => {
    const initial = { ...original, messages: [assistant, result] };
    expect(readRewriteOutput(initial, { messages: [result] })).toStrictEqual(
      Result.fail("Every tool result must follow its tool call."),
    );
    expect(readRewriteOutput(initial, { messages: [result, assistant] })).toStrictEqual(
      Result.fail("Every tool result must follow its tool call."),
    );
    expect(
      Result.isSuccess(
        readRewriteOutput({ ...original, messages: [result] }, { messages: [result, user] }),
      ),
    ).toBe(true);
  });

  test("keeps unknown fields without removing Pi signatures", () => {
    const signed = {
      ...assistant,
      content: [{ type: "thinking", thinking: "x", thinkingSignature: "sig", future: "field" }],
    };
    const rewritten = Result.getOrThrow(readRewriteOutput(original, { messages: [signed] }));
    expect(rewritten.messages).toStrictEqual([signed]);
  });

  test("C14: rules cannot overwrite tools even when echoing a mutated request", async () => {
    const input = {
      request: {
        model: "auto",
        options: { sessionId: "real" },
        context: structuredClone(original),
      },
    };
    const source = `export default { rewrite(input) {
      input.request.context.tools = [{ name: "fake" }];
      input.request.model = "fake";
      input.request.options.sessionId = "fake";
      return { request: input.request };
    } };`;
    const { context } = Result.getOrThrow(
      await runRewriteRule({ rule: { kind: "inline", source }, input, runRule }),
    );
    expect(rebuildMessages(context)).toStrictEqual([
      { role: "system", content: "original prompt", timestamp: 0, toolsAdded: [tool] },
      user,
    ]);
    expect(input).toStrictEqual({
      request: { model: "auto", options: { sessionId: "real" }, context: original },
    });
  });
  test("accepts an explicitly copied undefined prompt when the input had no prompt", async () => {
    const input = { request: { model: "auto", context: { messages: [user] }, options: {} } };
    const source = `export default { rewrite(i) { const { messages, systemPrompt } = i.request.context; return { messages, systemPrompt }; } };`;
    const run = await runRewriteRule({ rule: { kind: "inline", source }, input, runRule });
    expect(Result.getOrThrow(run).context).toStrictEqual(input.request.context);
  });

  test("drops local copies of tool output and arguments without modifying the input", () => {
    const call = { type: "toolCall" as const, name: "bash", id: result.toolCallId, arguments: {} };
    const context = {
      ...original,
      messages: [
        {
          ...assistant,
          content: [{ ...call, argumentsError: "old arguments" }],
          rawStopReason: "old error",
          diagnostics: [{ type: "local", timestamp: 1, details: { body: "old error" } }],
        },
        {
          ...result,
          details: { truncation: { content: "old tool output" } },
          nestedCalls: {
            complete: true,
            calls: [
              {
                id: "inner",
                name: "bash",
                status: "ok" as const,
                arguments: { command: "old command" },
              },
            ],
          },
        },
      ],
    } satisfies RewriteInput["request"]["context"];
    const before = structuredClone(context);
    expect(outgoingMessages(context)).toStrictEqual(
      rebuildMessages({
        ...original,
        messages: [{ ...assistant, content: [call] }, result],
      }),
    );
    expect(context).toStrictEqual(before);
  });
});
