import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import { queryDiagnostics } from "../sdk/query-diagnostics";

const counters = {
  assistantToolUses: 5,
  maxAssistantToolUses: 7,
  errorToolResults: 1,
  invalidGatewayCalls: 2,
  unexpectedToolCalls: 3,
  fallbackCalls: 0,
};

const countKinds = ["complete", "overflow", "partial", "unsafe"] as const;
const entryCounts = [7, 8, 9, 12] as const;
const apiErrors = ["overloaded", "rate_limit", "synthetic-private-error"] as const;

function drawCounts(tc: TestCase, kind: (typeof countKinds)[number]) {
  const number = tc.draw(integers({ minValue: 1, maxValue: 99_999 }), "token count");
  const invalid = tc.draw(
    sampledFrom([Number.NaN, Number.POSITIVE_INFINITY, -1, 2.5, Number.MAX_SAFE_INTEGER + 1]),
    "invalid count",
  );
  const input = { inputTokens: number };
  return {
    complete: {
      wire: { ...input, cacheReadInputTokens: 0, cacheCreationInputTokens: number },
      expected: { input: number, cacheRead: 0, cacheWrite: number, promptTokens: 2 * number },
    },
    overflow: {
      wire: {
        ...input,
        cacheReadInputTokens: Number.MAX_SAFE_INTEGER,
        cacheCreationInputTokens: 0,
      },
      expected: { input: number, cacheRead: Number.MAX_SAFE_INTEGER, cacheWrite: 0 },
    },
    partial: { wire: input, expected: { input: number } },
    unsafe: {
      wire: { cacheReadInputTokens: invalid, cacheCreationInputTokens: number },
      expected: { cacheWrite: number },
    },
  }[kind];
}

function drawRows(tc: TestCase, size: number, kind: (typeof countKinds)[number]) {
  return Array.from({ length: size }, (_, i) => {
    const { wire, expected } = drawCounts(tc, i === 0 ? kind : (countKinds[i % 4] ?? kind));
    const known = i % 2 === 0;
    const key = known ? `claude-haiku-4-5-${20_251_001 + i}` : `synthetic-private-model-${i}`;
    const canonicalModel = known ? "synthetic-private-canonical" : "claude-haiku-4-5-20251001";
    return {
      key,
      wire: { ...wire, canonicalModel, unknownTokens: 24 },
      expected: {
        model: known ? "claude-haiku-4-5" : `unknown-${i + 1}`,
        ...(!known && { canonicalModel: "claude-haiku-4-5" }),
        ...expected,
      },
    };
  });
}

const queryReach = ["8", "9", ...countKinds, ...apiErrors] as const;

function checkSummary(tc: TestCase, hit: (label: (typeof queryReach)[number]) => void) {
  const size = tc.draw(sampledFrom(entryCounts), "SDK model entries");
  const kind = tc.draw(sampledFrom(countKinds), "first count variant");
  const apiError = tc.draw(sampledFrom(apiErrors), "SDK API error");
  const outcome = tc.draw(sampledFrom(["completed", "failed"] as const), "outcome");
  const rows = drawRows(tc, size, kind);
  const modelUsage = Object.fromEntries(rows.map(({ key, wire }) => [key, wire]));
  assert.deepEqual(queryDiagnostics({ ...counters, outcome, modelUsage, apiError }), {
    ...counters,
    outcome,
    models: rows.slice(0, 8).map(({ expected }) => expected),
    modelEntriesOmitted: Math.max(0, size - 8),
    ...(apiError !== "synthetic-private-error" && { apiError }),
  });
  if (size === 8 || size === 9) {
    hit(`${size}`);
  }
  hit(kind);
  hit(apiError);
}

describe("query diagnostic properties", () => {
  test("query summaries project only bounded, safe and known per-model fields", async () => {
    await reachRun(propertySettings(95), queryReach, checkSummary);
  });
});
