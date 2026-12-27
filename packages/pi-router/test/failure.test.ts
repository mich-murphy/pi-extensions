import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, test } from "vitest";
import { finalRoutingError } from "../failure.ts";

function asResponse(errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "pi-virtual",
    provider: "router",
    model: "auto",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage,
    timestamp: 0,
  };
}

function reactions(errorMessage: string) {
  const response = asResponse(errorMessage);

  return { retries: isRetryableAssistantError(response), compacts: isContextOverflow(response) };
}

const NO_REACTION = { retries: false, compacts: false };
const summary = "The rule threw an error.";

describe("finalRoutingError", () => {
  test("keeps the rule's own text when Pi would not act on it", () => {
    const { message } = finalRoutingError({
      virtualModel: "router/auto",
      summary,
      detail: "missing setting",
    });

    expect(message).toBe(
      "Routing failed for router/auto: The rule threw an error. missing setting",
    );
  });

  test.each(["request timed out", "503", "overloaded", "ECONNRESET", "rate limit"])(
    "hides rule text that Pi would retry: %s",
    (detail) => {
      expect(reactions(detail).retries).toBe(true);

      const { message } = finalRoutingError({ virtualModel: "router/auto", summary, detail });

      expect(reactions(message)).toStrictEqual(NO_REACTION);
      expect(message).toContain("router/auto");
      expect(message).toContain(summary);
      expect(message).not.toContain(detail);
    },
  );

  test("hides rule text that would make Pi compact the session", () => {
    const detail = "context_length_exceeded";
    expect(reactions(detail).compacts).toBe(true);

    const { message } = finalRoutingError({ virtualModel: "router/auto", summary, detail });

    expect(reactions(message)).toStrictEqual(NO_REACTION);
  });

  test.each(["router/timeout", "router/fix-503"])(
    "leaves out a virtual model name that Pi would retry, but keeps the cause: %s",
    (virtualModel) => {
      expect(reactions(virtualModel).retries).toBe(true);

      const { message } = finalRoutingError({ virtualModel, summary, detail: "missing setting" });

      expect(message).toBe(`Routing failed: ${summary} missing setting`);
      expect(reactions(message)).toStrictEqual(NO_REACTION);
    },
  );

  test("points to a rule test when both the name and the rule text would be retried", () => {
    const { message } = finalRoutingError({
      virtualModel: "router/timeout",
      summary,
      detail: "overloaded",
    });

    expect(message).toContain(summary);
    expect(message).toContain("Test the rule");
    expect(message).not.toContain("overloaded");
    expect(reactions(message)).toStrictEqual(NO_REACTION);
  });

  test("stays final when the summary itself would be retried", () => {
    const { message } = finalRoutingError({
      virtualModel: "router/auto",
      summary: "The rule timed out.",
    });

    expect(reactions(message)).toStrictEqual(NO_REACTION);
  });
});
