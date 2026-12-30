import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, composite, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Result } from "effect";
import { describe, expect, test } from "vitest";
import { assertHegel, propertySettings } from "../../../../test-support/hegel-settings";
import type { TokenUsage } from "../../bridge";
import modelIds from "../../model-ids.json";
import {
  applyUsage,
  contextWindowFor,
  maxOutputTokensFor,
  parseSdkMessage,
} from "../../sdk/messages";
import type { ReportedUsage } from "../../sdk/messages";

const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const primary = [
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
] as const;
const split = ["ephemeral_1h_input_tokens", "ephemeral_5m_input_tokens"] as const;

const counts = sampledFrom([undefined, null, 0, 1, 2, 3, 4, 5, 6]);

const snapshot = composite((tc) => {
  const main = Object.fromEntries(primary.map((field) => [field, tc.draw(counts, field)]));
  const cacheCreation = Object.fromEntries(split.map((field) => [field, tc.draw(counts, field)]));
  return tc.draw(booleans(), "report TTL split")
    ? { ...main, cache_creation: cacheCreation }
    : main;
});

function lastNumber(values: ReadonlyArray<number | null | undefined>) {
  return values.findLast((count) => typeof count === "number") ?? undefined;
}

function expectedUsage(reports: ReadonlyArray<ReportedUsage>, splitReports = reports) {
  const fields = Object.fromEntries(
    (
      [
        ["input", "input_tokens"],
        ["output", "output_tokens"],
        ["cacheRead", "cache_read_input_tokens"],
        ["cacheWrite", "cache_creation_input_tokens"],
      ] as const
    ).map(([name, wire]) => [name, lastNumber(reports.map((report) => report[wire])) ?? 0]),
  );
  const ttl = (
    [
      ["cacheWrite1h", "ephemeral_1h_input_tokens"],
      ["cacheWrite5m", "ephemeral_5m_input_tokens"],
    ] as const
  ).flatMap<readonly [string, number]>(([name, wire]) => {
    const count = lastNumber(splitReports.map((report) => report.cache_creation?.[wire]));
    return count === undefined ? [] : [[name, count]];
  });
  const extras: Partial<Pick<TokenUsage, "cacheWrite1h" | "cacheWrite5m">> =
    Object.fromEntries(ttl);
  return { ...fields, ...extras };
}

function foldUsage(reports: ReadonlyArray<ReportedUsage>) {
  let usage: TokenUsage = zero;
  for (const report of reports) {
    usage = applyUsage(usage, report);
  }
  return usage;
}

function readLimits(modelUsage: unknown, selector: string) {
  const message = Result.getOrThrow(
    parseSdkMessage({ type: "result", is_error: false, modelUsage }),
  );
  assert.equal(message.type, "result");
  return [
    contextWindowFor(message.modelUsage, selector),
    maxOutputTokensFor(message.modelUsage, selector),
  ];
}

function verifyValidLimits(tc: TestCase) {
  const base = tc.draw(
    sampledFrom(["claude-haiku-4-5", "claude-fable-5-1", modelIds.sonnet, "claude-x-2"]),
    "base model",
  );
  const date = tc.draw(integers({ minValue: 20_200_101, maxValue: 20_991_231 }), "snapshot suffix");
  const dated = `${base}-${date}`;
  const select = tc.draw(sampledFrom([base, dated, `${base}-20251001`]), "model selector");
  const key = tc.draw(sampledFrom([base, dated]), "model usage key");
  const canonicalModel = tc.draw(sampledFrom([base, dated]), "canonical model");
  const context = tc.draw(integers({ minValue: 1, maxValue: 2_000_000 }), "context window");
  const output = tc.draw(integers({ minValue: 1, maxValue: 2_000_000 }), "maximum output");
  const rows = {
    [key]: { contextWindow: context },
    decoy: { canonicalModel: "claude-decoy-9", maxOutputTokens: 1 },
    alias: { canonicalModel, maxOutputTokens: output },
    "claude-other-1-20250101": { maxOutputTokens: 987 },
  };
  assert.deepEqual(readLimits(rows, select), [context, output]);
  assert.deepEqual(readLimits(rows, "claude-other-1"), [undefined, 987]);
}

describe("SDK usage accounting", () => {
  test("uses the last numeric report independently for every token counter", () => {
    assertHegel(propertySettings(), (tc) => {
      const reports = tc.draw(arrays(snapshot, { minSize: 0, maxSize: 6 }), "reports");
      assert.deepEqual(foldUsage(reports), expectedUsage(reports));
    });
  });

  test("replaces the reported TTL splits at turn scope but retains missing primary totals", () => {
    assertHegel(propertySettings(), (tc) => {
      const prior = tc.draw(snapshot, "prior call");
      const terminal = tc.draw(snapshot, "turn report");
      assert.deepEqual(
        applyUsage(applyUsage(undefined, prior), terminal, "turn"),
        expectedUsage([prior, terminal], [terminal]),
      );
    });
  });

  test("matches each model limit independently by dated key or canonical model", () => {
    assertHegel(propertySettings(), verifyValidLimits);
  });

  test.each([
    ["null", null],
    ["zero", 0],
    ["negative", -1],
    ["fractional", 1.5],
    ["numeric string", "64000"],
    ["NaN", Number.NaN],
    ["infinite", Infinity],
  ])("rejects a %s model limit without discarding the valid sibling limit", (_label, bad) => {
    expect(
      readLimits(
        { [modelIds.sonnet]: { contextWindow: bad, maxOutputTokens: 64_000 } },
        modelIds.sonnet,
      ),
    ).toStrictEqual([undefined, 64_000]);
    expect(
      readLimits(
        { [modelIds.sonnet]: { contextWindow: 200_000, maxOutputTokens: bad } },
        modelIds.sonnet,
      ),
    ).toStrictEqual([200_000, undefined]);
  });
});
