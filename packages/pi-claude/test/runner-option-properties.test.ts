import process from "node:process";
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { TestCase } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { assert, describe, expect, test } from "vitest";
import type { Hit } from "../../../test-support/hegel-reach";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { RunSdkQuery } from "../sdk/runner";
import { drain, modelFixture, requestFixture, resultMessage, sonnet } from "./fixtures";

async function optionsFor(
  model: typeof sonnet,
  options: SimpleStreamOptions,
  env: Record<string, string>,
) {
  let captured: Parameters<RunSdkQuery>[0]["options"];
  const run = createClaudeAgentSdkRunner({
    claudeExecutable: "/offline/claude",
    sdkEnvironment: env,
    async *runSdkQuery(params) {
      captured = params.options;
      yield resultMessage();
    },
  });
  await drain(run(requestFixture(), model, options));
  assert(captured !== undefined);
  return captured;
}

const selectors = [
  ["claude-5.5-sonnet", "sonnet", "adaptive"],
  ["claude-5.5-opus", "opus", "adaptive"],
  ["claude-5.2-fable", "claude-fable-5-2", "adaptive"],
  ["claude-5.5-haiku", "haiku", "adaptive"],
  ["claude-4.5-haiku", "claude-haiku-4-5", "manual"],
  ["custom", "custom", "non-reasoning"],
] as const;

const levels = [
  { level: undefined, manual: undefined, effort: undefined },
  { level: "minimal", manual: "minimal", effort: "low", budget: 1024 },
  { level: "low", manual: "low", effort: "low", budget: 2048 },
  { level: "medium", manual: "medium", effort: "medium", budget: 8192 },
  { level: "high", manual: "high", effort: "high", budget: 16_384 },
  { level: "xhigh", manual: "high", effort: "xhigh", budget: 16_384 },
  { level: "max", manual: "high", effort: "max", budget: 16_384 },
] as const;

function drawOptions(tc: TestCase) {
  const [id, selector, mode] = tc.draw(sampledFrom(selectors), "selector");
  const level = tc.draw(sampledFrom(levels), "reasoning level");
  const cap = tc.draw(integers({ minValue: 2048, maxValue: 32_000 }), "model output cap");
  const serial = tc.draw(integers({ minValue: 1, maxValue: 20_000 }), "collision and suffix");
  const budget = tc.draw(
    sampledFrom([undefined, Number.NaN, -serial, serial + 0.75, 2 * cap]),
    "budget override",
  );
  const maxTokens = tc.draw(
    sampledFrom([undefined, Number.NaN, Number.POSITIVE_INFINITY, 0, serial + 0.75]),
    "maxTokens",
  );
  const model = {
    ...modelFixture({
      id: id === "custom" ? `custom-${serial}` : id,
      reasoning: mode !== "non-reasoning",
    }),
    maxTokens: cap,
  };
  const options: SimpleStreamOptions = {
    ...(level.level && { reasoning: level.level }),
    ...(level.manual && budget !== undefined && { thinkingBudgets: { [level.manual]: budget } }),
    ...(maxTokens !== undefined && { maxTokens }),
  };
  return {
    model,
    options,
    selector: id === "custom" ? model.id : selector,
    mode,
    cap,
    level,
    budget,
    maxTokens,
    inherited: String(serial + 50_000),
  };
}

function thinkingOracle({ mode, level, budget, cap }: ReturnType<typeof drawOptions>) {
  if (mode !== "manual") {
    return { effort: mode === "adaptive" ? level.effort : undefined, thinking: undefined };
  }
  if (!("budget" in level)) {
    return { effort: undefined, thinking: { type: "disabled" } };
  }
  const requested =
    budget !== undefined && Number.isFinite(budget) ? Math.trunc(budget) : level.budget;
  const allowed = Math.min(cap - 1024, Math.max(1024, requested));
  return { effort: undefined, thinking: { type: "enabled", budgetTokens: allowed } };
}

const outputKey = "CLAUDE_CODE_MAX_OUTPUT_TOKENS";
const retryKey = "CLAUDE_CODE_MAX_RETRIES";

const optionReach = [
  "manual off",
  "manual floor",
  "manual ceiling",
  "adaptive minimal",
  "non-reasoning",
  "override",
  "inherit",
] as const;

function markManualOptions(
  input: ReturnType<typeof drawOptions>,
  expected: ReturnType<typeof thinkingOracle>,
  hit: Hit<(typeof optionReach)[number]>,
) {
  const manual = expected.thinking;
  if (manual?.type === "disabled") {
    hit("manual off");
  }
  if (manual?.budgetTokens === 1024 && input.budget !== undefined && input.budget < 1024) {
    hit("manual floor");
  }
  if (manual?.budgetTokens === input.cap - 1024) {
    hit("manual ceiling");
  }
}

function markOptions(
  input: ReturnType<typeof drawOptions>,
  expected: ReturnType<typeof thinkingOracle>,
  hit: Hit<(typeof optionReach)[number]>,
) {
  markManualOptions(input, expected, hit);
  if (input.mode === "adaptive" && input.level.level === "minimal") {
    hit("adaptive minimal");
  }
  if (input.mode === "non-reasoning") {
    hit("non-reasoning");
  }
}

async function assertOptions(tc: TestCase, hit: Hit<(typeof optionReach)[number]>) {
  const input = drawOptions(tc);
  const prior = process.env[outputKey];
  const env = Object.freeze({ [outputKey]: input.inherited });
  const projected = await optionsFor(input.model, input.options, env);
  const expected = thinkingOracle(input);
  const maxTokens = input.maxTokens ?? 0;
  const override = Number.isFinite(maxTokens) && maxTokens >= 1;
  expect(projected.model).toBe(input.selector);
  expect({ effort: projected.effort, thinking: projected.thinking }).toStrictEqual(expected);
  expect(projected.env?.[outputKey]).toBe(
    override ? String(Math.trunc(maxTokens)) : input.inherited,
  );
  expect(process.env[outputKey]).toBe(prior);
  hit(override ? "override" : "inherit");
  markOptions(input, expected, hit);
}

const retryCases = ["missing", "negative", "nonfinite", "fractional", "positive", "zero"] as const;

async function assertRetries(tc: TestCase, hit: Hit<(typeof retryCases)[number]>) {
  const kind = tc.draw(sampledFrom(retryCases), "retry input");
  const base = tc.draw(integers({ minValue: 1, maxValue: 100_000 }), "integral part");
  const offset = tc.draw(sampledFrom([0.125, 0.5, 0.875]), "fractional part");
  const nonfinite = tc.draw(
    sampledFrom([Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]),
    "nonfinite value",
  );
  const retries = {
    missing: undefined,
    negative: -base,
    nonfinite,
    fractional: base + offset,
    positive: base,
    zero: 0,
  }[kind];
  const env = Object.freeze({ [retryKey]: String(base + 100_000) });
  const prior = process.env[retryKey];
  const projected = await optionsFor(
    sonnet,
    retries === undefined ? {} : { maxRetries: retries },
    env,
  );
  expect(projected.env?.[retryKey]).toBe(
    kind === "fractional" || kind === "positive" ? String(base) : "0",
  );
  expect(process.env[retryKey]).toBe(prior);
  hit(kind);
}

describe("Claude runner option properties", () => {
  test(
    "projects model routing, thinking budgets and output caps without mutating the host",
    { timeout: propertyTimeout(5000, 100) },
    async () => {
      await reachRun(propertySettings(100), optionReach, assertOptions);
    },
  );

  test(
    "projects Pi's retry budget even when the SDK environment supplies one",
    { timeout: propertyTimeout(5000, 35) },
    async () => {
      await reachRun(propertySettings(35), retryCases, assertRetries);
    },
  );
});
