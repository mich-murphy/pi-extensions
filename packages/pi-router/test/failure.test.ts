import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, test } from "vitest";
import { RULE_CPU_MS, RULE_WALL_MS } from "../contract.ts";
import { finalRewriteError, finalRoutingError } from "../failure.ts";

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

  test("strips terminal control characters from the summary and the detail", () => {
    const { message } = finalRoutingError({
      virtualModel: "router/auto",
      summary: "The rule\u001B[2J failed.",
      detail: "\u001B]52;c;UFdORUQ=\u0007\u009B31mSPOOF",
    });

    expect(message).toBe(
      "Routing failed for router/auto: The rule [2J failed.  ]52;c;UFdORUQ= 31mSPOOF",
    );
  });

  test("limits the summary and the detail to 1,000 characters each", () => {
    const { message } = finalRoutingError({
      virtualModel: "router/auto",
      summary: "s".repeat(5000),
      detail: "d".repeat(250_000),
    });

    expect(message).toBe(`Routing failed for router/auto: ${"s".repeat(999)}… ${"d".repeat(999)}…`);
  });

  test("hides rule text that Pi would retry only once it is cleaned", () => {
    const detail = "timed\u001B\u0007out";
    expect(reactions(detail).retries).toBe(false);

    const { message } = finalRoutingError({ virtualModel: "router/auto", summary, detail });

    expect(reactions(message)).toStrictEqual(NO_REACTION);
    expect(message).toContain("Test the rule");
  });

  test("keeps rule text whose retryable part is cut off", () => {
    const detail = `${"x".repeat(2000)} overloaded`;
    expect(reactions(detail).retries).toBe(true);

    const { message } = finalRoutingError({ virtualModel: "router/auto", summary, detail });

    expect(message).toContain("xxx…");
  });

  test("stays final when the summary itself would be retried", () => {
    const { message } = finalRoutingError({
      virtualModel: "router/auto",
      summary: "The rule timed out.",
    });

    expect(reactions(message)).toStrictEqual(NO_REACTION);
  });
});

describe("finalRewriteError", () => {
  test("W12: names the virtual model and rule without making Pi retry or compact", () => {
    const { message } = finalRewriteError("router/auto", {
      phase: "execute",
      rule_id: "redact",
      message: "503 overloaded context_length_exceeded",
    });
    expect(message).toContain("Rewriting failed for router/auto: Rule redact failed (execute).");
    expect(reactions(message)).toStrictEqual(NO_REACTION);
  });
  test("hides arbitrary setup failure text", () => {
    const { message } = finalRewriteError("router/auto", {
      phase: "setup",
      message: "private setup text",
    });
    expect(message).toBe(
      "Rewriting failed for router/auto: The rewrite rule failed (setup). Test the rule to see its error.",
    );
  });

  test.each([
    `The rule used more than ${RULE_CPU_MS} ms of CPU time.`,
    `The rule ran for longer than ${RULE_WALL_MS} ms.`,
    "The rule is waiting for a promise that never settles.",
  ])("keeps the exact sandbox limit: %s", (limit) => {
    const { message } = finalRewriteError("router/auto", {
      phase: "execute",
      rule_id: "redact",
      message: limit,
    });
    expect(message).toBe(
      `Rewriting failed for router/auto: Rule redact failed (execute). ${limit}`,
    );
    expect(reactions(message)).toStrictEqual(NO_REACTION);
  });
});
