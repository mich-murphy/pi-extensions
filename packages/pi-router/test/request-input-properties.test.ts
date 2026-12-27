import assert from "node:assert/strict";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import {
  assertHegel,
  propertySettings,
  propertyTimeout,
} from "../../../test-support/hegel-settings.ts";
import type { RuleMessage } from "../contract.ts";
import { buildRuleRequest } from "../request-input.ts";

const LIMIT = 64_000;
const OMITTED = "OMITTED-DATA";
const ROLES = ["system", "user string", "user blocks", "assistant", "toolResult"] as const;
const SHORT = ["", " ", "hello", "a\nb", "…"];
const UNITS = ["a", "é", "😀", "\n", "\ud800"];

const USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistantMessage(content: AssistantMessage["content"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: OMITTED,
    provider: "p",
    model: "m",
    responseId: OMITTED,
    errorMessage: OMITTED,
    usage: USAGE,
    stopReason: "stop",
    timestamp: 0,
  };
}

function drawMessage(tc: TestCase): Message {
  const role = tc.draw(sampledFrom(ROLES), "role");
  const text = tc.draw(sampledFrom(SHORT), "text");
  const image = { type: "image" as const, data: OMITTED, mimeType: "image/png" };
  const textBlock = { type: "text" as const, text, textSignature: OMITTED };

  switch (role) {
    case "system": {
      return {
        role: "system",
        content: text,
        toolsAdded: [{ name: "read", description: text, parameters: { [OMITTED]: OMITTED } }],
        timestamp: 0,
      };
    }

    case "user string": {
      return { role: "user", content: text, timestamp: 0 };
    }

    case "user blocks": {
      return { role: "user", content: [textBlock, image], timestamp: 0 };
    }

    case "assistant": {
      return assistantMessage([
        textBlock,
        { type: "thinking", thinking: text, thinkingSignature: OMITTED, redacted: true },
        {
          type: "toolCall",
          id: "call",
          name: "read",
          arguments: { [OMITTED]: OMITTED },
          thoughtSignature: OMITTED,
          namespace: OMITTED,
          argumentsError: OMITTED,
        },
      ]);
    }

    case "toolResult": {
      return {
        role: "toolResult",
        toolCallId: "call",
        toolName: "read",
        content: [textBlock, image],
        details: { [OMITTED]: OMITTED },
        nestedCalls: { calls: [{ id: OMITTED, name: OMITTED, status: "ok" }], complete: true },
        isError: false,
        timestamp: 0,
      };
    }
  }

  throw new Error("unreachable role");
}

function build(messages: ReadonlyArray<Message>) {
  return buildRuleRequest({
    virtualModelId: "auto",
    messages,
    reasoningRequested: false,
    hasSessionId: true,
  });
}

function assertExactCut(original: string, output: string | undefined): void {
  const expected = original.length > LIMIT ? `${original.slice(0, LIMIT - 1)}…` : original;
  assert.ok(output === expected, `cut of ${original.length} units gave ${output?.length}`);
}

function textsOf(content: RuleMessage["content"]): ReadonlyArray<string | undefined> {
  return typeof content === "string"
    ? [content]
    : content.map((block) => ("text" in block ? block.text : undefined));
}

function expectedOutcome(original: string): "cut" | "whole" {
  return original.length > LIMIT ? "cut" : "whole";
}

describe("buildRuleRequest properties", () => {
  test("never lets omitted data into the output", { timeout: propertyTimeout(30_000) }, () => {
    assertHegel(propertySettings(200), (tc) => {
      const messages: Array<Message> = [];
      const count = tc.draw(integers({ minValue: 1, maxValue: 8 }), "count");

      while (messages.length < count) {
        messages.push(drawMessage(tc));
      }

      assert.ok(!JSON.stringify(build(messages)).includes(OMITTED));
    });
  });

  test(
    "cuts every documented text to exactly the limit",
    { timeout: propertyTimeout(60_000) },
    async () => {
      await reachRun(propertySettings(100), ["cut", "whole"], (tc, hit) => {
        const units = tc.draw(arrays(sampledFrom(UNITS), { minSize: 1, maxSize: 4 }), "units");
        const length = LIMIT + tc.draw(integers({ minValue: -3, maxValue: 3 }), "offset");
        const text = `${`x${units.join("").repeat(length)}`.slice(0, length - 1)}z`;
        const textBlock = { type: "text" as const, text };

        const request = build([
          { role: "system", content: text, timestamp: 0 },
          { role: "user", content: [textBlock], timestamp: 0 },
          assistantMessage([textBlock, { type: "thinking", thinking: text }]),
          {
            role: "toolResult",
            toolCallId: "call",
            toolName: "read",
            content: [textBlock],
            isError: false,
            timestamp: 0,
          },
          { role: "user", content: text, timestamp: 0 },
        ]);

        assertExactCut(text, request.context.systemPrompt);
        assertExactCut(text, request.lastUserText);

        for (const { content } of request.context.messages) {
          for (const output of textsOf(content)) {
            assertExactCut(text, output);
          }
        }

        hit(expectedOutcome(text));
      });
    },
  );
});
