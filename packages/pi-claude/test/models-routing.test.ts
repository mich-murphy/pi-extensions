import { describe, expect, test } from "vitest";
import {
  formatModelStatus,
  minimumCacheableTokensFor,
  modelFamilyOf,
  models,
  providerModel,
  sdkModelSelectorFor,
  undatedModelId,
} from "../models";
import type { SdkModelConfig } from "../models";

describe("Claude model routing and metadata", () => {
  test.each([
    ["claude-sonnet-5-6", "claude-sonnet-5-6", "sonnet"],
    ["claude-opus-5-6", "claude-opus-5-6", "opus"],
    ["claude-fable-5-2", "claude-fable-5-2", "fable"],
    ["claude-haiku-5-5", "claude-haiku-5-5", "haiku"],
    ["claude-opus-6-2", "claude-opus-6-2", "opus"],
    ["claude-opus-6-2-20270115", "claude-opus-6-2-20270115", "opus"],
    ["claude-6-2-opus", "claude-6-2-opus", "opus"],
    ["claude-6-2-opus-00000000", "claude-6-2-opus-00000000", "opus"],
    ["claude-6-2-opus-99999999", "claude-6-2-opus-99999999", "opus"],
    ["claude-sonnet-3", "claude-sonnet-3", "sonnet"],
    ["claude-9-haiku", "claude-9-haiku", "haiku"],
    ["claude-opus-12-34", "claude-opus-12-34", "opus"],
    ["claude-12-34-opus", "claude-12-34-opus", "opus"],
    ["claude-12.34-haiku", "haiku", undefined],
    ["xclaude-opus-6-2", "xclaude-opus-6-2", undefined],
    ["xclaude-5.5-haiku", "xclaude-5.5-haiku", undefined],
    ["claude-sonnet", "sonnet", undefined],
    ["claude-opus", "opus", undefined],
    ["claude-fable", "fable", undefined],
    ["claude-haiku", "haiku", undefined],
    ["claude-5.5-sonnet", "sonnet", undefined],
    ["claude-5.5-opus", "opus", undefined],
    ["claude-5.5-fable", "fable", undefined],
    ["claude-4.5-haiku", "haiku", undefined],
    ["opus", "opus", undefined],
    ["relay-experimental", "relay-experimental", undefined],
    ["claude-other-6-2", "claude-other-6-2", undefined],
    ["claude-6-2-other", "claude-6-2-other", undefined],
    ["claude-OPUS-6-2", "claude-OPUS-6-2", undefined],
    ["claude-6-opus", "claude-6-opus", "opus"],
    ["claude-6.2.1-opus", "claude-6.2.1-opus", undefined],
    ["claude-opus-6.2", "claude-opus-6.2", undefined],
    ["claude-opus-", "claude-opus-", undefined],
    ["claude-opus-6-rc", "claude-opus-6-rc", undefined],
    ["claude-6-2-opus-2027011", "claude-6-2-opus-2027011", undefined],
    ["claude-6-2-opus-202701150", "claude-6-2-opus-202701150", undefined],
    ["claude-6-2-opus-20270115-20270116", "claude-6-2-opus-20270115-20270116", undefined],
  ] as const)("routes %s as %s and infers family %s", (id, selector, family) => {
    expect([sdkModelSelectorFor(id), modelFamilyOf(id)]).toStrictEqual([selector, family]);
  });

  test.each([
    ["claude-opus-6-2", "claude-opus-6-2"],
    ["claude-opus-6-2-00000000", "claude-opus-6-2"],
    ["claude-opus-6-2-99999999", "claude-opus-6-2"],
    ["claude-opus-6-2-2027011", "claude-opus-6-2-2027011"],
    ["claude-opus-6-2-202701150", "claude-opus-6-2-202701150"],
    ["claude-opus-6-2-20270115-x", "claude-opus-6-2-20270115-x"],
    ["claude-opus-6-2-20270115-1", "claude-opus-6-2-20270115-1"],
    ["claude-opus-6-2-20270115-20270116", "claude-opus-6-2-20270115"],
  ] as const)(
    "strips at most one terminal eight-digit suffix from %s to yield %s",
    (id, expected) => {
      expect(undatedModelId(id)).toBe(expected);
    },
  );

  test.each([
    ["claude-sonnet-5-6", 512],
    ["claude-opus-5-6", 512],
    ["claude-fable-5-2", 512],
    ["claude-haiku-5-5", 512],
    ["sonnet", 512],
    ["opus", 512],
    ["fable", 512],
    ["haiku", 512],
    ["claude-sonnet", 512],
    ["claude-opus", 512],
    ["claude-fable", 512],
    ["claude-haiku", 512],
    ["claude-5.5-sonnet", 512],
    ["claude-5.5-opus", 512],
    ["claude-5.1-fable", 512],
    ["claude-4.5-haiku", 512],
    ["claude-sonnet-5-5", 512],
    ["claude-opus-5-5", 512],
    ["claude-fable-5", 512],
    ["claude-fable-5-1", 512],
    ["claude-mythos-5", 512],
    ["claude-mythos-5-1", 512],
    ["claude-mythos-5-2", 512],
    ["claude-opus-5", 512],
    ["claude-opus-4-8", 1024],
    ["claude-opus-4-1", 1024],
    ["claude-opus-4", 1024],
    ["claude-sonnet-5", 1024],
    ["claude-sonnet-4-6", 1024],
    ["claude-sonnet-4-5", 1024],
    ["claude-sonnet-4", 1024],
    ["claude-mythos-preview", 2048],
    ["claude-opus-4-7", 2048],
    ["claude-3-5-haiku", 2048],
    ["claude-haiku-4-5", 4096],
    ["claude-opus-4-5", 4096],
    ["claude-opus-4-6", 4096],
  ] as const)("looks up %s as %i tokens with or without a namespace and date", (id, minimum) => {
    const spellings = [
      id,
      `${id}-20270115`,
      `claude/${id}`,
      `claude/${id}-00000000`,
      `claude-sdk/${id}`,
      `claude-sdk/${id}-99999999`,
    ];
    expect(spellings.map((spelling) => minimumCacheableTokensFor(spelling))).toStrictEqual([
      minimum,
      minimum,
      minimum,
      minimum,
      minimum,
      minimum,
    ]);
  });

  test.each([
    "constructor",
    "toString",
    "valueOf",
    "hasOwnProperty",
    "__proto__",
    "isPrototypeOf",
    "toLocaleString",
    "junk",
    "claude-opus-6-2",
    "claude-fable-5-2-2027011",
    "claude-fable-5-2-202701150",
    "claude-fable-5-2-20270115-x",
    "claude-fable-5-2-20270115-1",
    "claude-fable-5-2-20270115-20270116",
    "anthropic/claude-fable-5-2",
    "claude",
    "claudeclaude-fable-5-2",
    "claude//claude-fable-5-2",
    "claude-haiku-claude/4-5",
    "openai/claude-fable-5-2",
    "Claude-SDK/claude-fable-5-2",
    " claude/claude-fable-5-2",
    "claude-sdk/claude/claude-fable-5-2",
  ] as const)("does not infer a token minimum for %s", (id) => {
    expect([
      minimumCacheableTokensFor(id),
      minimumCacheableTokensFor(`claude/${id}`),
      minimumCacheableTokensFor(`claude-sdk/${id}`),
    ]).toStrictEqual([undefined, undefined, undefined]);
  });

  test.each(models)("defines a cache minimum for the registered $name ID", ({ id }) => {
    expect(minimumCacheableTokensFor(id)).toBeGreaterThan(0);
  });

  test("projects Pi metadata without changing the SDK configuration", () => {
    const config = {
      id: "claude-opus-6-2",
      name: "Claude Opus 6.2",
      label: "Offline fixture",
      sdkModel: "opus",
      reasoning: true,
      thinkingLevelMap: { max: "max" },
      input: ["text"],
      cost: { input: 2, output: 3, cacheRead: 4, cacheWrite: 5 },
      contextWindow: 500_000,
      maxTokens: 32_000,
    } satisfies SdkModelConfig;
    const original = structuredClone(config);
    expect(providerModel(config)).toStrictEqual({
      id: "claude-opus-6-2",
      name: "Claude Opus 6.2",
      label: "Offline fixture",
      reasoning: true,
      thinkingLevelMap: { max: "max" },
      input: ["text"],
      cost: { input: 2, output: 3, cacheRead: 4, cacheWrite: 5 },
      contextWindow: 500_000,
      maxTokens: 32_000,
    });
    expect(config).toStrictEqual(original);
  });

  const unseen = `Models:
  claude-sonnet-5-6 → sonnet → not observed yet
  claude-opus-5-6 → opus → not observed yet
  claude-fable-5-2 → fable → not observed yet
  claude-haiku-5-5 → haiku → not observed yet`;

  test("ignores observations keyed by a family alias or by a different exact version", () => {
    const observations = new Map([
      ["sonnet", "claude-sonnet-5-8"],
      ["claude-opus", "claude-opus-5-8"],
      ["claude-5.2-fable", "claude-fable-5-2"],
      ["claude-haiku-5-4", "claude-haiku-5-4"],
      ["claude-sonnet-5-6-20260101", "claude-sonnet-5-6"],
    ]);
    const original = new Map(observations);
    expect(formatModelStatus(new Map())).toBe(unseen);
    expect(formatModelStatus(observations)).toBe(unseen);
    expect([...observations]).toStrictEqual([...original]);
  });

  test("renders the latest observation per exact selector and flags only wrong or unknown families", () => {
    const observations = new Map<string, string>();
    observations.set("claude-sonnet-5-6", "claude-opus-5-0");
    expect(formatModelStatus(observations)).toBe(`Models:
  claude-sonnet-5-6 → sonnet → claude-opus-5-0 (expected sonnet family)
  claude-opus-5-6 → opus → not observed yet
  claude-fable-5-2 → fable → not observed yet
  claude-haiku-5-5 → haiku → not observed yet`);
    observations.set("claude-haiku-5-5", "haiku");
    observations.set("claude-fable-5-2", "claude-fable-5-2");
    observations.set("claude-sonnet-5-6", "claude-sonnet-5-7-20260101");
    const original = new Map(observations);
    expect(formatModelStatus(observations)).toBe(`Models:
  claude-sonnet-5-6 → sonnet → claude-sonnet-5-7-20260101
  claude-opus-5-6 → opus → not observed yet
  claude-fable-5-2 → fable → claude-fable-5-2
  claude-haiku-5-5 → haiku → haiku (expected haiku family)`);
    expect([...observations]).toStrictEqual([...original]);
  });
});
