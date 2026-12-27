import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, test } from "vitest";
import { thinkingLevelWithinCap } from "../thinking.ts";

function model(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: "physical",
    name: "Physical",
    api: "openai-responses",
    provider: "example",
    baseUrl: "https://example.invalid",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 8000,
    ...overrides,
  };
}

describe("thinkingLevelWithinCap", () => {
  test("lowers a request above the cap to the cap", () => {
    expect(thinkingLevelWithinCap(model(), "high", "low")).toBe("low");
  });

  test("keeps a request below the cap", () => {
    expect(thinkingLevelWithinCap(model(), "low", "high")).toBe("low");
  });

  test("lowers to the next supported level instead of rising above the cap", () => {
    const lacksMedium = model({ thinkingLevelMap: { medium: null } });

    expect(thinkingLevelWithinCap(lacksMedium, "high", "medium")).toBe("low");
  });

  test("skips every unsupported level on the way down", () => {
    const onlyMinimalAndHigh = model({ thinkingLevelMap: { low: null, medium: null } });

    expect(thinkingLevelWithinCap(onlyMinimalAndHigh, "max", "medium")).toBe("minimal");
  });

  test("gives no level when the model supports none within the cap", () => {
    const onlyHigh = model({
      thinkingLevelMap: { off: null, minimal: null, low: null, medium: null },
    });

    expect(thinkingLevelWithinCap(onlyHigh, "high", "medium")).toBeUndefined();
  });

  test("uses the lowest level within the cap when the model can't go as low as requested", () => {
    const alwaysThinks = model({ thinkingLevelMap: { off: null, minimal: null } });

    expect(thinkingLevelWithinCap(alwaysThinks, "off", "medium")).toBe("low");
  });

  test("turns thinking off for a model that cannot think", () => {
    expect(thinkingLevelWithinCap(model({ reasoning: false }), "high", "medium")).toBe("off");
  });

  test("keeps thinking off under any cap", () => {
    expect(thinkingLevelWithinCap(model(), "off", "max")).toBe("off");
  });

  test("keeps a supported request when there is no cap", () => {
    expect(thinkingLevelWithinCap(model(), "high", null)).toBe("high");
  });

  test("lowers an unsupported request when there is no cap", () => {
    const lacksMedium = model({ thinkingLevelMap: { medium: null } });

    expect(thinkingLevelWithinCap(lacksMedium, "medium", null)).toBe("low");
  });
});
