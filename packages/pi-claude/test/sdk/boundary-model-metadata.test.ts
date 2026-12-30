import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, test } from "vitest";
import modelIds from "../../model-ids.json";
import { models } from "../../models";
import { assertModelMetadata } from "../sdk-model-metadata";

const families = ["sonnet", "opus", "fable", "haiku"] as const;
const efforts = ["low", "medium", "high", "xhigh", "max"] as const;

function row(value: string, resolvedModel: string): ModelInfo {
  return {
    value,
    resolvedModel,
    displayName: value,
    description: value,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: [...efforts],
  };
}

const registeredRows = families.map((family) => row(family, modelIds[family]));

function replacing(
  family: keyof typeof modelIds,
  patch: Partial<ModelInfo>,
  omit?: keyof ModelInfo,
): Array<ModelInfo> {
  const replacement = { ...row(family, modelIds[family]), ...patch };
  if (omit !== undefined) {
    Reflect.deleteProperty(replacement, omit);
  }
  return [...registeredRows.filter(({ value }) => value !== family), replacement];
}

describe("SDK model metadata", () => {
  test("resolves exact aliases to concrete family versions without snapshot dates", () => {
    expect(
      assertModelMetadata([
        row("sonnet", "claude-sonnet-5-7-20270115"),
        row("opus", "claude-opus-6-0"),
        row("fable", "claude-fable-5-3"),
        row("haiku", modelIds.haiku),
      ]),
    ).toStrictEqual(
      new Map([
        ["sonnet", "claude-sonnet-5-7"],
        ["opus", "claude-opus-6-0"],
        ["fable", "claude-fable-5-3"],
        ["haiku", modelIds.haiku],
      ]),
    );
  });

  test.each(families)("requires an exact %s alias even with a default row", (missing) => {
    expect(() =>
      assertModelMetadata([
        row("default", modelIds[missing]),
        ...registeredRows.filter(({ value }) => value !== missing),
      ]),
    ).toThrow(`missing model metadata for ${missing}`);
  });

  test.each([
    ["sonnet", modelIds.opus],
    ["fable", modelIds.sonnet],
    ["sonnet", "sonnet"],
    ["sonnet", "claude-sonnet"],
    ["sonnet", "claude-other-5-6"],
  ] as const)(
    "rejects %s resolution to %s instead of taking the default row",
    (family, resolvedModel) => {
      expect(() =>
        assertModelMetadata([
          row("default", modelIds.sonnet),
          ...replacing(family, { resolvedModel }),
        ]),
      ).toThrow("metadata resolution");
    },
  );

  test.each([
    ["blank", { resolvedModel: "   " }, undefined],
    ["missing", {}, "resolvedModel"],
  ] as const)("rejects a %s resolution", (_label, patch, omit) => {
    expect(() => assertModelMetadata(replacing("sonnet", patch, omit))).toThrow(
      "missing resolution for sonnet",
    );
  });

  test.each([
    ["missing adaptive flag", "fable", {}, "supportsAdaptiveThinking"],
    ["missing effort flag", "fable", {}, "supportsEffort"],
    ["missing effort levels", "fable", {}, "supportedEffortLevels"],
    ["narrow effort levels", "fable", { supportedEffortLevels: ["low", "medium", "high"] }],
    [
      "reordered effort levels",
      "fable",
      { supportedEffortLevels: ["medium", "low", "high", "xhigh", "max"] },
    ],
    ["nonadaptive Haiku", "haiku", { supportsAdaptiveThinking: false }],
  ] satisfies Array<[string, keyof typeof modelIds, Partial<ModelInfo>, (keyof ModelInfo)?]>)(
    "rejects %s on a native reasoning family",
    (_label, family, patch, omit?: keyof ModelInfo) => {
      expect(() => assertModelMetadata(replacing(family, patch, omit))).toThrow(
        "native thinking metadata",
      );
    },
  );

  test.each([
    ["omitted", {}],
    [
      "explicitly disabled",
      { supportsAdaptiveThinking: false, supportsEffort: false, supportedEffortLevels: [] },
    ],
  ])("accepts %s native capabilities for a model that advertises none", (_label, capabilities) => {
    const nonadaptive = models
      .slice(0, 1)
      .map((model) => ({ ...model, reasoning: false, thinkingLevelMap: undefined }));
    expect(
      assertModelMetadata(
        [
          {
            value: "sonnet",
            resolvedModel: modelIds.sonnet,
            displayName: "Sonnet",
            description: "Sonnet",
            ...capabilities,
          },
        ],
        nonadaptive,
      ),
    ).toStrictEqual(new Map([["sonnet", modelIds.sonnet]]));
  });
});
