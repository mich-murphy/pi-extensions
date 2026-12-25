import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { assert, expect } from "vitest";
import { modelFamilyOf, models, undatedModelId } from "../models";
import type { ModelFamily, SdkModelConfig } from "../models";

function declaredEffortLevels(entry: SdkModelConfig): ReadonlyArray<string> {
  if (entry.thinkingLevelMap === undefined) {
    return [];
  }

  return Object.values(entry.thinkingLevelMap).filter(
    (level): level is string => typeof level === "string",
  );
}

export function assertModelMetadata(
  supportedModels: ReadonlyArray<ModelInfo>,
  advertisedModels: ReadonlyArray<SdkModelConfig> = models,
): ReadonlyMap<ModelFamily, string> {
  const resolved = new Map<ModelFamily, string>();

  for (const entry of advertisedModels) {
    const metadata = supportedModels.find((candidate) => candidate.value === entry.sdkModel);

    assert(metadata !== undefined, `missing model metadata for ${entry.sdkModel}`);
    assert(
      metadata.resolvedModel !== undefined && metadata.resolvedModel.trim().length > 0,
      `missing resolution for ${entry.sdkModel}`,
    );

    const undated = undatedModelId(metadata.resolvedModel);
    expect(
      modelFamilyOf(undated),
      `${entry.id} metadata resolution (${metadata.resolvedModel})`,
    ).toBe(entry.sdkModel);

    const expectedEffortLevels = declaredEffortLevels(entry);
    const adaptive = entry.reasoning && expectedEffortLevels.length > 0;
    const {
      supportsAdaptiveThinking = false,
      supportsEffort = false,
      supportedEffortLevels = [],
    } = metadata;

    expect(
      { supportsAdaptiveThinking, supportsEffort, supportedEffortLevels },
      `${entry.id} native thinking metadata`,
    ).toStrictEqual({
      supportsAdaptiveThinking: adaptive,
      supportsEffort: adaptive,
      supportedEffortLevels: expectedEffortLevels,
    });

    resolved.set(entry.sdkModel, undated);
  }

  return resolved;
}
