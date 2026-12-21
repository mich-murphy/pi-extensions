import { assert, describe, expect, it, test } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { createCacheDiagnosticTracker } from "../cache-tracker";
import type { CacheDiagnostic } from "../cache-tracker";
import { textBlock } from "./fixtures";

describe("cache diagnostics", () => {
  it.effect("classifies prefix changes and the likely cause of a low cache read", () =>
    Effect.gen(function* () {
      const events: Array<CacheDiagnostic> = [];

      const tracker = yield* createCacheDiagnosticTracker((event) => {
        events.push(event);
      });

      const base = {
        promptBlocks: [textBlock("system"), textBlock("x".repeat(8000)), textBlock("continue")],
        cacheBreakpoints: [0, 1],
        toolDescription: "tools",
      };

      const otherTools = { ...base, toolDescription: "other tools" };

      const otherSystem = {
        ...otherTools,
        promptBlocks: [textBlock("changed"), ...base.promptBlocks.slice(1)],
      };

      const miss = { input: 3000, output: 1, cacheRead: 0, cacheWrite: 0 };

      tracker("claude/sonnet", base)(miss);
      yield* TestClock.adjust("2 hours");
      tracker("claude/sonnet", base)(miss);
      tracker("claude/sonnet", otherTools)(miss);
      tracker("claude/sonnet", otherSystem)(miss);
      tracker("claude/sonnet", otherSystem, { reasoning: "high" })(miss);
      tracker("claude/sonnet", otherSystem, { reasoning: "high", ttl: "none" })(miss);
      tracker("claude/sonnet", otherSystem, { reasoning: "high" })({ ...miss, input: 10 });
      tracker("other", otherSystem, { reasoning: "high" })({ ...miss, cacheRead: 9000 });

      expect(
        events.flatMap((event) => (event.type === "request" ? [event.prefixChange] : [])),
      ).toStrictEqual([
        "first",
        "appended",
        "tools-changed",
        "system-changed",
        "reasoning-changed",
        "appended",
        "appended",
        "model-changed",
      ]);
      expect(
        events.flatMap((event) => (event.type === "usage" ? [event.likelyMissCause] : [])),
      ).toStrictEqual([
        "first",
        "ttl-expired",
        "prefix-changed",
        "prefix-changed",
        "prefix-changed",
        "caching-disabled",
        "below-minimum",
        undefined,
      ]);
      expect(events[2]).toMatchObject({ type: "request", ttl: "5m", breakpoints: [0, 1] });
    }),
  );

  test.each([
    ["claude/claude-haiku-4-5", 4096, 4096, "first"],
    ["claude/claude-haiku", 512, 512, "first"],
    ["custom", 10, undefined, "first"],
  ] as const)(
    "uses the model minimum for %s with %i prompt tokens",
    (model, input, minimum, cause) => {
      const events: Array<CacheDiagnostic> = [];

      const tracker = Effect.runSync(
        createCacheDiagnosticTracker((event) => {
          events.push(event);
        }),
      );

      tracker(model, { promptBlocks: [textBlock("not a token estimate")], cacheBreakpoints: [0] })({
        input,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
      });
      expect(events[1]).toMatchObject({
        type: "usage",
        promptTokens: input,
        likelyMissCause: cause,
      });

      for (const event of events) {
        assert(event.type !== "query");
        expect(event.minimumCacheableTokens).toBe(minimum);
        expect(Object.hasOwn(event, "minimumCacheableTokens")).toBe(minimum !== undefined);
      }
    },
  );

  test.each([
    { input: 500, output: 1, cacheRead: 1, cacheWrite: 0 },
    { input: 500, output: 1, cacheRead: 0, cacheWrite: 1 },
  ])(
    "does not infer below-minimum from zero usage or contradict actual cache activity: %j",
    (usage) => {
      const events: Array<CacheDiagnostic> = [];

      const tracker = Effect.runSync(
        createCacheDiagnosticTracker((event) => {
          events.push(event);
        }),
      );

      tracker("claude/claude-haiku-4-5", {
        promptBlocks: [textBlock("prompt")],
        cacheBreakpoints: [0],
      })(usage);
      expect(events[1]).toMatchObject({ type: "usage", likelyMissCause: "first" });
    },
  );
});
