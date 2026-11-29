import { Result } from "effect";
import type { Schema } from "effect";
import { assert, describe, expect, test } from "vitest";
import { SdkProtocolError } from "../sdk/errors";
import { parseSdkMessage } from "../sdk/messages";
import type { SdkMessage } from "../sdk/messages";
import { resultMessage, streamEvent, textDelta } from "./fixtures";
import type { SdkResultFields } from "./fixtures";

type RateLimitFixture = {
  readonly type: "rate_limit_event";
  readonly rate_limit_info:
    | Schema.Json
    | undefined
    | { readonly status: string; readonly resetsAt: Schema.Json | undefined };
};

function parsed(
  input:
    | Schema.Json
    | ReturnType<typeof streamEvent>
    | ReturnType<typeof resultMessage>
    | RateLimitFixture
    | undefined,
): SdkMessage {
  const result = parseSdkMessage(input);

  if (Result.isFailure(result)) {
    throw result.failure;
  }

  return result.success;
}

function protocolError(
  input:
    | Schema.Json
    | ReturnType<typeof streamEvent>
    | ReturnType<typeof resultMessage>
    | RateLimitFixture
    | undefined,
): SdkProtocolError {
  const result = parseSdkMessage(input);

  if (Result.isSuccess(result)) {
    throw new Error("test setup: expected a protocol error");
  }

  expect(result.failure).toBeInstanceOf(SdkProtocolError);
  expect(result.failure._tag).toBe("SdkProtocolError");

  return result.failure;
}

function turnResult(fields: SdkResultFields) {
  const message = parsed(resultMessage(fields));

  if (message.type !== "result") {
    throw new Error("test setup: expected a result message");
  }

  return message.result;
}

function failedResult(fields: SdkResultFields) {
  const result = turnResult({ is_error: true, stop_reason: null, ...fields });

  if (result._tag !== "failed") {
    throw new Error("test setup: expected a failed result");
  }

  return result.error;
}

const usage = {
  input_tokens: 10,
  output_tokens: 2,
  cache_read_input_tokens: 3,
  cache_creation_input_tokens: 1,
};

describe("SDK stream messages", () => {
  test("translates official Agent SDK stream events without depending on private endpoints", () => {
    expect(parsed(textDelta("Hi"))).toStrictEqual({ type: "text_delta", text: "Hi" });
    expect(
      parsed(
        streamEvent({
          type: "content_block_delta",
          delta: { type: "thinking_delta", thinking: "Hmm" },
        }),
      ),
    ).toStrictEqual({ type: "thinking_delta", text: "Hmm" });
    expect(
      parsed(streamEvent({ type: "message_delta", delta: { stop_reason: null }, usage })),
    ).toStrictEqual({ type: "usage", usage });
  });

  test("reads the main-loop model and usage from message_start and assistant messages", () => {
    const message = { model: "claude-fable-5-1", usage };

    expect(parsed(streamEvent({ type: "message_start", message }))).toStrictEqual({
      modelRequestStart: {},
      type: "usage",
      model: "claude-fable-5-1",
      usage,
    });
    expect(parsed({ type: "assistant", message })).toStrictEqual({
      type: "usage",
      model: "claude-fable-5-1",
      usage,
    });
  });

  test("counts complete assistant tool-use blocks without retaining their payloads", () => {
    const message = parsed({
      type: "assistant",
      message: {
        usage,
        content: [
          { type: "text", text: "private text" },
          { type: "tool_use", id: "private id", name: "private name", input: { secret: true } },
          { type: "tool_use" },
          null,
        ],
      },
    });

    expect(message).toStrictEqual({ type: "usage", usage, assistantToolUses: 2 });
    expect(JSON.stringify(message)).not.toContain("private");
    expect(parsed({ type: "assistant", message: { usage, content: "malformed" } })).toStrictEqual({
      type: "usage",
      usage,
    });
  });

  test("counts user error tool_result blocks but ignores free-form and structured tool output", () => {
    const message = parsed({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            is_error: true,
            content: "private error",
            tool_use_id: "private id",
          },
          { type: "tool_result", is_error: true },
          { type: "tool_result", is_error: "true" },
          { type: "tool_result", is_error: false },
          { type: "text", text: "private text" },
          null,
        ],
      },
      tool_use_result: { secret: "private output" },
    });

    expect(message).toStrictEqual({ type: "tool_results", errorToolResults: 2 });

    for (const content of [null, 7, "private text", [{ type: "tool_result", is_error: false }]]) {
      expect(parsed({ type: "user", message: { content } })).toStrictEqual({ type: "ignored" });
    }
  });

  test.each([
    ["a user message", { type: "user" }],

    ["a stream event without a type", streamEvent({})],
  ])("ignores %s this provider does not consume", (_case, input) => {
    expect(parsed(input)).toStrictEqual({ type: "ignored" });
  });

  test.each([
    ["a non-object message", 5, "message"],

    [
      "a non-string text delta",
      streamEvent({ type: "content_block_delta", delta: { type: "text_delta", text: 4 } }),
      "stream_event.content_block_delta.text_delta",
    ],
  ])("rejects %s", (_case, input, messageType) => {
    expect(protocolError(input).messageType).toBe(messageType);
  });

  test("names the offending field without echoing its value", () => {
    const error = protocolError(
      streamEvent({ type: "message_delta", usage: { output_tokens: "secret-value" } }),
    );

    expect(error.message).toContain("event.usage.output_tokens");
    expect(error.message).not.toContain("secret-value");
  });
});

describe("subscription rate-limit messages", () => {
  test.each([8_640_000_000_001])(
    "ignores an invalid or unrepresentable reset without a protocol error (%s)",
    (resetsAt) => {
      expect(
        parsed({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt } }),
      ).toStrictEqual({ type: "usage_limit", rejected: true, resetsAt: undefined });
    },
  );
});

describe("usage accumulation", () => {
  test("accepts the null counts the API sends on message_delta", () => {
    const message = parsed(
      streamEvent({ type: "message_delta", usage: { input_tokens: null, output_tokens: 9 } }),
    );

    expect(message).toStrictEqual({
      type: "usage",
      usage: { input_tokens: null, output_tokens: 9 },
    });
  });
});

describe("terminal SDK result", () => {
  test.each<[string | null, "stop" | "length", string | undefined]>([
    ["pause_turn", "stop", undefined],
    ["stop_sequence", "stop", undefined],

    ["model_context_window_exceeded", "length", undefined],
  ])("maps stop_reason %s to %s", (stopReason, expected, terminalReason) => {
    expect(turnResult({ stop_reason: stopReason })).toStrictEqual({
      _tag: "completed",
      stopReason: expected,
      terminalReason,
    });
  });

  test("reads optional round-trips and per-model prompt counts leniently", () => {
    expect(
      parsed(
        resultMessage({
          num_turns: 3,
          modelUsage: {
            sonnet: { inputTokens: 1, cacheReadInputTokens: 2, cacheCreationInputTokens: 3 },
          },
        }),
      ),
    ).toMatchObject({
      type: "result",
      numTurns: 3,
      modelUsage: {
        sonnet: {
          inputTokens: 1,
          cacheReadInputTokens: 2,
          cacheCreationInputTokens: 3,
        },
      },
    });

    for (const num_turns of [-1, 1.5, "private", null, Infinity]) {
      expect(parsed(resultMessage({ num_turns }))).not.toHaveProperty("numTurns");
    }

    expect(
      parsed(
        resultMessage({
          modelUsage: {
            sonnet: {
              inputTokens: "private",
              cacheReadInputTokens: -1,
              cacheCreationInputTokens: Infinity,
              contextWindow: 200_000,
            },
            broken: "private",
          },
        }),
      ),
    ).toMatchObject({
      modelUsage: {
        sonnet: { contextWindow: 200_000 },
        broken: {},
      },
    });
  });

  test("carries optional authoritative usage from the terminal result", () => {
    expect(parsed(resultMessage({ usage }))).toMatchObject({ type: "result", usage });
    expect(parsed(resultMessage())).not.toHaveProperty("usage");
  });

  test("prefers the reported terminal_reason over the one implied by stop_reason", () => {
    expect(turnResult({ stop_reason: null, terminal_reason: "tool_deferred" })).toMatchObject({
      terminalReason: "tool_deferred",
    });
    expect(turnResult({ terminal_reason: "completed" })).toMatchObject({
      terminalReason: "completed",
    });
  });

  test("rejects unknown SDK stop reasons on an otherwise clean result", () => {
    const error = protocolError(resultMessage({ stop_reason: "future_reason" }));

    expect(error.message).toContain("unsupported stop_reason");
  });

  test("surfaces the SDK's own error result instead of silently reporting an empty stop", () => {
    expect(failedResult({ errors: ["context deadline exceeded", 7, "retry later"] }).message).toBe(
      "Claude Code stopped with an error but did not say why.",
    );
    expect(failedResult({ result: "The model refused to respond." }).message).toBe(
      "Claude Code stopped with an error but did not say why.",
    );
    expect(failedResult({}).message).toBe("Claude Code stopped with an error but did not say why.");
    expect(failedResult({ terminal_reason: "model_error" }).terminalReason).toBe("model_error");
  });

  test("treats a model refusal as a failure, like Pi's Anthropic provider", () => {
    const result = turnResult({ stop_reason: "refusal" });
    assert(result._tag === "failed");
    expect(result.error.message).toBe("Claude declined to answer this request.");
  });
});

function overageEvent(rate_limit_info: Schema.Json) {
  return parsed({ type: "rate_limit_event", rate_limit_info });
}

describe("overage rate-limit decoding", () => {
  test("reports overage for isUsingOverage or rateLimitType overage, preferring overageResetsAt", () => {
    expect(
      overageEvent({ status: "allowed", isUsingOverage: true, overageResetsAt: 1_792_548_000 }),
    ).toStrictEqual({
      type: "usage_limit",
      rejected: false,
      resetsAt: undefined,
      overage: { resetsAt: 1_792_548_000_000 },
    });
    expect(overageEvent({ status: "allowed", rateLimitType: "overage" })).toStrictEqual({
      type: "usage_limit",
      rejected: false,
      resetsAt: undefined,
      overage: { resetsAt: undefined },
    });
  });
});
