import assert from "node:assert/strict";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, composite, integers, sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import {
  assertHegel,
  propertySettings,
  propertyTimeout,
} from "../../../test-support/hegel-settings.ts";
import { turnKey } from "../turn-cache.ts";

const USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(content: AssistantMessage["content"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "a",
    provider: "p",
    model: "m",
    usage: USAGE,
    stopReason: "stop",
    timestamp: 0,
  };
}

function toolResult(value: string): Message {
  return {
    role: "toolResult",
    toolCallId: "call",
    toolName: "read",
    content: [{ type: "text", text: value }],
    isError: false,
    timestamp: 0,
  };
}

const VARIANTS = {
  "user string": (value: string): Message => ({ role: "user", content: value, timestamp: 0 }),
  "user text": (value: string): Message => ({
    role: "user",
    content: [{ type: "text", text: value }],
    timestamp: 0,
  }),
  "user image": (value: string): Message => ({
    role: "user",
    content: [{ type: "image", data: value, mimeType: "image/png" }],
    timestamp: 0,
  }),
  "assistant text": (value: string): Message => assistant([{ type: "text", text: value }]),
  "assistant thinking": (value: string): Message =>
    assistant([{ type: "thinking", thinking: value }]),
  "assistant call": (value: string): Message =>
    assistant([{ type: "toolCall", id: "call", name: "read", arguments: { value } }]),
} as const;

const VARIANT_NAMES = [
  "user string",
  "user text",
  "user image",
  "assistant text",
  "assistant thinking",
  "assistant call",
] as const;

const drafts = composite((tc) => ({
  variant: tc.draw(sampledFrom(VARIANT_NAMES), "variant"),
  value: tc.draw(text({ maxSize: 8 }), "value"),
}));

function drawHistory(tc: TestCase) {
  return tc.draw(arrays(drafts, { minSize: 1, maxSize: 6 }), "history");
}

function keyOf(messages: ReadonlyArray<Message>): string {
  const key = turnKey({
    sessionId: "s",
    virtualModelId: "auto",
    messages,
    fromExtensions: new Set(),
  });
  assert.ok(key !== undefined);

  return key;
}

const LATEST: Message = { role: "user", content: "latest", timestamp: 0 };

describe("turnKey properties", () => {
  test(
    "tool traffic after the user message never changes it",
    {
      timeout: propertyTimeout(30_000),
    },
    () => {
      assertHegel(propertySettings(200), (tc) => {
        const history = drawHistory(tc).map(({ variant, value }) => VARIANTS[variant](value));
        const outputs = tc.draw(
          arrays(text({ maxSize: 8 }), { minSize: 1, maxSize: 5 }),
          "outputs",
        );

        const traffic = outputs.flatMap((value) => [
          VARIANTS["assistant call"](value),
          toolResult(value),
          VARIANTS["assistant text"](value),
        ]);

        const started = [...history, LATEST];
        assert.equal(keyOf([...started, ...traffic]), keyOf(started));
      });
    },
  );

  test(
    "any change to earlier user or assistant content changes it",
    {
      timeout: propertyTimeout(30_000),
    },
    () => {
      assertHegel(propertySettings(200), (tc) => {
        const history = drawHistory(tc);
        const at = tc.draw(integers({ minValue: 0, maxValue: history.length - 1 }), "position");
        const added = tc.draw(text({ minSize: 1, maxSize: 3 }), "added");

        const before = history.map(({ variant, value }) => VARIANTS[variant](value));
        const target = history[at];
        assert.ok(target !== undefined);
        const after = before.with(at, VARIANTS[target.variant](`${target.value}${added}`));
        const removed = before.toSpliced(at, 1);

        assert.notEqual(keyOf([...after, LATEST]), keyOf([...before, LATEST]));
        assert.notEqual(keyOf([...removed, LATEST]), keyOf([...before, LATEST]));
      });
    },
  );
});
