import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { convertToLlm, estimateTokens, SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { buildRuleRequest } from "../request-input.ts";

const USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const IMAGE = { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" };

function user(content: Extract<Message, { role: "user" }>["content"]): Message {
  return { role: "user", content, timestamp: 1 };
}

function assistant(content: AssistantMessage["content"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "opus",
    usage: USAGE,
    stopReason: "stop",
    timestamp: 2,
  };
}

function toolResult(text: string): Message {
  return {
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "read",
    content: [{ type: "text", text }],
    details: { path: "hidden" },
    isError: false,
    timestamp: 3,
  };
}

function build(messages: ReadonlyArray<Message>) {
  return buildRuleRequest({
    virtualModelId: "auto",
    messages,
    reasoningRequested: false,
    hasSessionId: true,
  });
}

describe("buildRuleRequest", () => {
  test("describes a full conversation with only the documented fields", () => {
    const request = buildRuleRequest({
      virtualModelId: "auto",
      messages: [
        {
          role: "system",
          content: "Base",
          sections: { rules: "Old rules" },
          toolsAdded: [
            { name: "read", description: "Read a file", parameters: { type: "object" } },
            { name: "bash", description: "Run", parameters: { type: "object" } },
          ],
          timestamp: 0,
        },
        user([{ type: "text", text: "Look" }, IMAGE]),
        assistant([
          { type: "thinking", thinking: "Hmm", thinkingSignature: "sig", redacted: false },
          { type: "text", text: "Reading", textSignature: "sig" },
          { type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
        ]),
        toolResult("contents"),
        {
          role: "system",
          content: "",
          sections: { rules: "New rules" },
          toolsRemoved: [{ name: "bash" }],
          timestamp: 4,
        },
      ],
      reasoningRequested: true,
      maxOutputTokens: 500,
      hasSessionId: false,
    });

    expect(request).toStrictEqual({
      model: "auto",
      estimatedInputTokens: request.estimatedInputTokens,
      messageCount: 3,
      hasImages: true,
      hasTools: true,
      toolNames: ["read"],
      reasoningRequested: true,
      maxOutputTokens: 500,
      hasSessionId: false,
      lastUserText: "Look",
      context: {
        systemPrompt: "Base\n\nNew rules",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Look" },
              { type: "image", mimeType: "image/png", omittedData: true },
            ],
            timestamp: 1,
          },
          {
            role: "assistant",
            content: [
              { type: "thinking", text: "Hmm", redacted: false },
              { type: "text", text: "Reading" },
              { type: "toolCall", name: "read", id: "call-1" },
            ],
            model: "anthropic/opus",
            timestamp: 2,
          },
          {
            role: "toolResult",
            content: [{ type: "text", text: "contents" }],
            toolCallId: "call-1",
            toolName: "read",
            isError: false,
            timestamp: 3,
          },
        ],
        tools: [{ name: "read", description: "Read a file" }],
      },
    });
  });

  test("omits every optional field when the request has none", () => {
    expect(build([])).toStrictEqual({
      model: "auto",
      estimatedInputTokens: 0,
      messageCount: 0,
      hasImages: false,
      hasTools: false,
      toolNames: [],
      reasoningRequested: false,
      hasSessionId: true,
      context: { messages: [] },
    });
  });

  test("finds images inside tool results", () => {
    const result: Message = {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [IMAGE],
      isError: false,
      timestamp: 3,
    };

    expect(build([user("hi"), result]).hasImages).toBe(true);
  });

  test("adds up Pi's own token estimates, before any cut", () => {
    const messages = [user("x".repeat(100_000)), toolResult("abcdefgh")];

    expect(build(messages).estimatedInputTokens).toBe(
      messages.map((message) => estimateTokens(message)).reduce((sum, tokens) => sum + tokens, 0),
    );
  });

  test("counts the system prompt and tool schemas in the token estimate", () => {
    const system: Message = {
      role: "system",
      content: "p".repeat(400),
      toolsAdded: [{ name: "t", description: "d", parameters: { note: "s".repeat(400) } }],
      timestamp: 0,
    };

    expect(build([system]).estimatedInputTokens).toBeGreaterThan(200);
  });

  test("treats Pi's compaction summary as a user message", () => {
    const session = SessionManager.inMemory("/repo", { id: "session-a" });
    session.appendMessage({ role: "user", content: "old", timestamp: 1 });
    session.appendCompaction("the summary", null, 10);
    const request = build(convertToLlm(session.buildSessionProjection().messages));

    expect(request.lastUserText).toContain("the summary");
    expect(request.messageCount).toBe(1);
  });
});

describe("lastUserText", () => {
  test("skips messages that extensions added", () => {
    const note = user("a note");

    const request = buildRuleRequest({
      virtualModelId: "auto",
      messages: [user("ask"), note],
      fromExtensions: new Set([note]),
      reasoningRequested: false,
      hasSessionId: true,
    });

    expect(request.lastUserText).toBe("ask");
    expect(request.messageCount).toBe(2);
  });

  test("joins text blocks with newlines, ignores images and trims the ends", () => {
    const content = [
      { type: "text" as const, text: "  first " },
      IMAGE,
      { type: "text" as const, text: "second\n" },
    ];

    expect(build([user(content)]).lastUserText).toBe("first \nsecond");
  });

  test("skips empty and image-only messages to reach an earlier one", () => {
    expect(build([user("earlier"), user([IMAGE]), user("  \n ")]).lastUserText).toBe("earlier");
  });

  test("is unaffected by assistant messages and tool results", () => {
    const messages = [user("ask"), assistant([{ type: "text", text: "reply" }]), toolResult("out")];

    expect(build(messages).lastUserText).toBe("ask");
  });

  test("is omitted when no user message has text", () => {
    expect(build([user([IMAGE]), user("")])).not.toHaveProperty("lastUserText");
  });

  test("trims before it cuts, so padding never costs text", () => {
    const text = "y".repeat(64_000);

    expect(build([user(`   ${text}   `)]).lastUserText).toBe(text);
  });
});
