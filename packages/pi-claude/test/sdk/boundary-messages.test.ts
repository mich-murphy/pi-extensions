import type { Schema } from "effect";
import { Result } from "effect";
import { assert, describe, expect, test } from "vitest";
import { parseSdkMessage } from "../../sdk/messages";
import { streamEvent } from "../fixtures";

const usage = {
  input_tokens: 10,
  output_tokens: 2,
  cache_read_input_tokens: 3,
  cache_creation_input_tokens: 1,
};

function parse(input: unknown) {
  return Result.getOrThrow(parseSdkMessage(input));
}

function protocolError(input: unknown) {
  return Result.getOrThrow(Result.flip(parseSdkMessage(input)));
}

function delta(payload: Schema.Json) {
  return streamEvent({ type: "content_block_delta", delta: payload });
}

function terminal(fields: object) {
  return { type: "result", is_error: false, ...fields };
}

function failure(fields: object) {
  const parsed = parse(terminal(fields));
  assert(parsed.type === "result");
  return parsed.result;
}

function optionalDelta(value: Schema.Json | undefined) {
  return value === undefined ? {} : { delta: value };
}

describe("SDK message decoding", () => {
  test.each([
    ["ordinary text", { type: "text_delta", text: "Hi" }, { type: "text_delta", text: "Hi" }],
    ["empty text", { type: "text_delta", text: "" }, { type: "text_delta", text: "" }],
    [
      "multiline text",
      { type: "text_delta", text: " \nλ " },
      { type: "text_delta", text: " \nλ " },
    ],
    [
      "thinking",
      { type: "thinking_delta", thinking: "Hmm" },
      { type: "thinking_delta", text: "Hmm" },
    ],
  ])("emits an exact incremental delta for %s", (_label, input, expected) => {
    expect(parse(delta(input))).toStrictEqual(expected);
  });

  test.each([
    [
      "identified request",
      { id: "req", model: "claude-fable-5-1" },
      { model: "claude-fable-5-1", modelRequestStart: { id: "req" } },
    ],
    [
      "anonymous request",
      { model: "claude-fable-5-1" },
      { model: "claude-fable-5-1", modelRequestStart: {} },
    ],
    ["malformed identity", { id: 7, model: "" }, { modelRequestStart: {} }],
    ["malformed model", { model: false }, { modelRequestStart: {} }],
  ])("reports start usage and identity for %s", (_label, fields, expected) => {
    expect(
      parse(streamEvent({ type: "message_start", message: { usage, ...fields } })),
    ).toStrictEqual({ type: "usage", usage, ...expected });
  });

  test.each([
    [
      "private blocks",
      [
        { type: "text", text: "private text" },
        { type: "tool_use", id: "private id", name: "private name", input: { secret: true } },
        { type: "tool_use" },
        null,
      ],
      { assistantToolUses: 2 },
    ],
    ["no calls", [{ type: "text", text: "Hi" }], { assistantToolUses: 0 }],
    ["malformed content", "malformed", {}],
    ["absent content", undefined, {}],
  ])("reports final assistant usage without replaying %s", (_label, content, expected) => {
    expect(
      parse({ type: "assistant", message: { model: "claude-fable-5-1", usage, content } }),
    ).toStrictEqual({ type: "usage", model: "claude-fable-5-1", usage, ...expected });
  });

  test.each([
    ["nonempty stop", { stop_reason: "end_turn" }, { requestStopped: true }],
    ["null stop", { stop_reason: null }, {}],
    ["missing stop", {}, {}],
    ["missing delta", undefined, {}],
    ["malformed delta", 5, {}],
    ["malformed stop", { stop_reason: 5 }, {}],
  ])("keeps nullable delta usage and the request state for %s", (_label, deltaValue, expected) => {
    const counts = { input_tokens: null, output_tokens: 9 };
    expect(
      parse(
        streamEvent({
          type: "message_delta",
          ...optionalDelta(deltaValue),
          usage: counts,
        }),
      ),
    ).toStrictEqual({ type: "usage", usage: counts, ...expected });
  });

  test("recognizes the retry event without exposing its fields", () => {
    expect(parse({ type: "system", subtype: "api_retry", detail: "private retry" })).toStrictEqual({
      type: "api_retry",
    });
  });

  test.each([
    ["empty stream event", streamEvent({})],
    ["message stop without a reason", streamEvent({ type: "message_stop" })],
    ["future system subtype", { type: "system", subtype: "future" }],
    ["future message type", { type: "future" }],
  ])("ignores %s", (_label, input) => {
    expect(parse(input)).toStrictEqual({ type: "ignored" });
  });

  test("counts only boolean user tool errors without retaining private fields", () => {
    expect(
      parse({
        type: "user",
        tool_use_result: { secret: "private top level" },
        message: {
          content: [
            {
              type: "tool_result",
              is_error: true,
              content: "private text",
              tool_use_id: "private id",
            },
            { type: "tool_result", is_error: true },
            { type: "tool_result", is_error: "true" },
            { type: "tool_result", is_error: false },
            { type: "text", is_error: true },
            null,
          ],
        },
      }),
    ).toStrictEqual({ type: "tool_results", errorToolResults: 2 });
  });

  test.each([
    ["null content", { content: null }],
    ["numeric content", { content: 7 }],
    ["private text content", { content: "private text" }],
    ["successful tool result", { content: [{ type: "tool_result", is_error: false }] }],
    ["missing user message", undefined],
  ])("ignores user events with %s", (_label, message) => {
    expect(parse({ type: "user", message })).toStrictEqual({ type: "ignored" });
  });

  test.each([
    ["primitive", 5],
    ["missing type", {}],
    ["numeric type", { type: 5 }],
  ])("rejects a malformed message envelope with %s", (_label, input) => {
    const error = protocolError(input);
    expect(error).toMatchObject({
      _tag: "SdkProtocolError",
      messageType: "message",
      detail: "type must be a string",
    });
    expect(error.message).toBe(
      "Claude Code sent a reply Pi could not read (message: type must be a string). Run `/claude status` to check versions.",
    );
  });

  test.each([
    ["text_delta", { text: 4 }, "text"],
    ["thinking_delta", { thinking: 4 }, "thinking"],
  ])("rejects non-string %s payloads", (type, fields, key) => {
    const kind = `stream_event.content_block_delta.${type}`;
    expect(protocolError(delta({ type, ...fields }))).toMatchObject({
      _tag: "SdkProtocolError",
      messageType: kind,
      detail: `event.delta.${key}: Expected string`,
    });
  });

  test.each([
    ["private string", "secret-value"],
    ["negative", -1],
    ["infinite", Infinity],
    ["NaN", Number.NaN],
  ])("rejects a %s required token count without rendering the value", (_label, count) => {
    const error = protocolError(
      streamEvent({ type: "message_delta", usage: { output_tokens: count } }),
    );
    expect(error).toMatchObject({
      _tag: "SdkProtocolError",
      messageType: "stream_event.message_delta",
    });
    expect(error.detail).toMatch(/^event\.usage\.output_tokens: /u);
    expect(error.message).not.toContain("secret-value");
  });

  test("keeps zero and null token counts but drops a malformed optional cache split", () => {
    expect(
      parse(
        streamEvent({
          type: "message_delta",
          usage: {
            input_tokens: 0,
            output_tokens: null,
            cache_read_input_tokens: 1.5,
            cache_creation: { ephemeral_1h_input_tokens: "private" },
          },
        }),
      ),
    ).toStrictEqual({
      type: "usage",
      usage: {
        input_tokens: 0,
        output_tokens: null,
        cache_read_input_tokens: 1.5,
        cache_creation: undefined,
      },
    });
  });

  test.each([
    ["normal epoch", 1_792_548_000, 1_792_548_000_000],
    ["upper boundary", 8_640_000_000_000, 8_640_000_000_000_000],
    ["above the boundary", 8_640_000_000_001, undefined],
    ["zero", 0, undefined],
    ["negative", -1, undefined],
    ["infinite", Infinity, undefined],
    ["string", "1792548000", undefined],
    ["null", null, undefined],
    ["absent", undefined, undefined],
  ])("keeps a plan rejection and validates its %s reset", (_label, resetsAt, expected) => {
    expect(
      parse({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt } }),
    ).toStrictEqual({ type: "usage_limit", rejected: true, resetsAt: expected });
  });

  test.each([
    ["allowed plan", { status: "allowed", resetsAt: 1 }, false, {}],
    ["unknown status", { status: "future", resetsAt: 1 }, false, {}],
    ["malformed info", "private", false, {}],
    ["rejected overage", { status: "rejected", rateLimitType: "overage", resetsAt: 2 }, true, {}],
    ["overage reset alone", { status: "allowed", overageResetsAt: 2 }, false, {}],
    [
      "active overage window",
      { status: "allowed", rateLimitType: "overage", resetsAt: 2 },
      false,
      { overage: "direct" },
    ],
    [
      "explicit overage usage",
      { status: "allowed", isUsingOverage: true },
      false,
      { overage: "limit-reached" },
    ],
    [
      "server-reported overage before any limit",
      { status: "allowed", isUsingOverage: false, overageInUse: true },
      false,
      { overage: "direct" },
    ],
    [
      "server-reported overage on a rejected plan",
      { status: "rejected", isUsingOverage: false, overageInUse: true },
      true,
      { overage: "limit-reached" },
    ],
    [
      "a limit reached with both overage flags",
      { status: "rejected", isUsingOverage: true, overageInUse: true },
      true,
      { overage: "limit-reached" },
    ],
    [
      "both overage flags false",
      { status: "allowed", isUsingOverage: false, overageInUse: false },
      false,
      {},
    ],
    ["a malformed server overage flag", { status: "allowed", overageInUse: "true" }, false, {}],
  ])("distinguishes plan reset and usage evidence for %s", (_label, info, rejected, extra) => {
    expect(parse({ type: "rate_limit_event", rate_limit_info: info })).toStrictEqual({
      type: "usage_limit",
      resetsAt: undefined,
      rejected,
      ...extra,
    });
  });

  test.each([
    ["missing stop", {}, "stop", undefined, {}],
    ["null stop", { stop_reason: null }, "stop", undefined, {}],
    ["end turn", { stop_reason: "end_turn" }, "stop", undefined, {}],
    ["pause", { stop_reason: "pause_turn" }, "stop", undefined, {}],
    ["stop sequence", { stop_reason: "stop_sequence" }, "stop", undefined, {}],
    ["tool use", { stop_reason: "tool_use" }, "stop", undefined, { reportedToolUse: true }],
    ["implicit deferral", { stop_reason: "tool_deferred" }, "stop", "tool_deferred", {}],
    [
      "explicit deferral",
      { stop_reason: null, terminal_reason: "tool_deferred" },
      "stop",
      "tool_deferred",
      {},
    ],
    [
      "explicit completion over implicit deferral",
      { stop_reason: "tool_deferred", terminal_reason: "completed" },
      "stop",
      "completed",
      {},
    ],
    ["output limit", { stop_reason: "max_tokens" }, "length", undefined, {}],
    ["context limit", { stop_reason: "model_context_window_exceeded" }, "length", undefined, {}],
    ["unknown terminal reason", { terminal_reason: "private reason" }, "stop", "unrecognized", {}],
  ])("decodes a clean result with %s", (_label, fields, stopReason, terminalReason, evidence) => {
    expect(parse(terminal(fields))).toStrictEqual({
      type: "result",
      modelUsage: {},
      result: {
        _tag: "completed",
        stopReason,
        terminalReason,
        ...evidence,
      },
    });
  });

  test("ignores a system notification without a subtype", () => {
    expect(parse({ type: "system", message: "unclassified SDK notice" })).toStrictEqual({
      type: "ignored",
    });
  });

  test("reports the first invalid result field rather than replacing it with a later issue", () => {
    const error = protocolError(terminal({ is_error: 1, stop_reason: [] }));
    expect(error.detail).toBe("is_error: Expected boolean");
  });

  test.each([
    ["unknown successful stop", { stop_reason: "future_reason" }, "unsupported stop_reason"],
    ["missing error flag", { is_error: undefined }, "is_error:"],
    ["nonboolean error flag", { is_error: "false" }, "is_error: Expected boolean"],
  ])("rejects a result with %s", (_label, fields, detail) => {
    const error = protocolError(terminal(fields));
    expect(error).toMatchObject({ _tag: "SdkProtocolError", messageType: "result" });
    expect(error.detail).toContain(detail);
    expect(error.message).not.toContain("future_reason");
  });

  test.each([
    ["opaque error array", { errors: ["context deadline exceeded", 7, "retry later"] }],
    ["opaque summary", { result: "The model refused to respond." }],
    ["no explanation", {}],
  ])("keeps a generic failed result safe with %s", (_label, fields) => {
    const result = failure({
      ...fields,
      is_error: true,
      stop_reason: null,
      terminal_reason: "model_error",
    });
    expect(result).toMatchObject({
      error: {
        _tag: "SdkResultError",
        category: "provider",
        terminalReason: "model_error",
        message: "Claude Code stopped with an error but did not say why.",
      },
    });
  });

  test("classifies a refusal even when the SDK reports a clean result", () => {
    expect(failure({ stop_reason: "refusal" })).toMatchObject({
      error: { _tag: "SdkResultError", category: "refusal" },
    });
  });

  test.each([
    ["single letter", "a", "a"],
    ["maximum length", `a${"_-".repeat(15)}z`, `a${"_-".repeat(15)}z`],
    ["over maximum length", `a${"_-".repeat(16)}`, undefined],
    ["invalid first character", "_cyber", undefined],
    ["uppercase", "Cyber", undefined],
    ["empty", "", undefined],
    ["numeric suffix", "cyber1", undefined],
  ])("sanitizes a refusal category with %s", (_label, input, category) => {
    expect(
      parse({
        type: "system",
        subtype: "model_refusal_no_fallback",
        api_refusal_category: input,
        api_refusal_explanation: "private explanation",
      }),
    ).toStrictEqual({ type: "refusal", category });
  });

  test.each([
    ["five hour line", "five_hour_line_reached", "usage-limit", true],
    ["rapid refill", "rapid_refill_breaker", "usage-limit", true],
    ["blocking limit", "blocking_limit", "usage-limit", true],
    ["conversation ended", "conversation_ended", "provider", true],
    ["unavailable deferral", "tool_deferred_unavailable", "tool-contract", false],
  ])("keeps the structured terminal reason for %s", (_label, terminalReason, category, isError) => {
    expect(failure({ terminal_reason: terminalReason, is_error: isError })).toMatchObject({
      error: { _tag: "SdkResultError", terminalReason, category },
    });
  });

  test.each([
    ["reported", 3, { numTurns: 3 }],
    ["zero", 0, { numTurns: 0 }],
    ["negative", -1, {}],
    ["fractional", 1.5, {}],
    ["string", "private", {}],
    ["null", null, {}],
    ["infinite", Infinity, {}],
    ["missing", undefined, {}],
  ])("preserves terminal usage and validates a %s turn count", (_label, numTurns, extra) => {
    expect(
      parse(
        terminal({
          usage,
          num_turns: numTurns,
          modelUsage: {
            good: { inputTokens: 1, cacheReadInputTokens: 2, cacheCreationInputTokens: 3 },
            partial: {
              inputTokens: "private",
              cacheReadInputTokens: -1,
              cacheCreationInputTokens: Infinity,
              contextWindow: 200_000,
            },
            broken: "private",
          },
        }),
      ),
    ).toStrictEqual({
      type: "result",
      result: { _tag: "completed", stopReason: "stop", terminalReason: undefined },
      usage,
      modelUsage: {
        good: { inputTokens: 1, cacheReadInputTokens: 2, cacheCreationInputTokens: 3 },
        partial: {
          contextWindow: 200_000,
          inputTokens: undefined,
          cacheReadInputTokens: undefined,
          cacheCreationInputTokens: undefined,
        },
        broken: {},
      },
      ...extra,
    });
  });

  test("omits absent usage and replaces a malformed model usage envelope", () => {
    expect(parse(terminal({ modelUsage: "private" }))).toStrictEqual({
      type: "result",
      result: { _tag: "completed", stopReason: "stop", terminalReason: undefined },
      modelUsage: {},
    });
  });
});
