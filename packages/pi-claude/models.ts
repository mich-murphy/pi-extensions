import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import modelIds from "./model-ids.json" with { type: "json" };

const subscriptionCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const adaptiveEffortLevels = {
  off: null,
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
} as const;

const DATE_SUFFIX = /-\d{8}$/u;

const CONCRETE_MODEL_FAMILY =
  /^claude-(?:(?<family>sonnet|opus|fable|haiku)-\d+(?:-\d+)*|\d+(?:-\d+)*-(?<legacyFamily>sonnet|opus|fable|haiku))$/u;

const LEGACY_PI_MODEL = /^claude-(?:\d+\.\d+-)?(?<family>sonnet|opus|fable|haiku)$/u;

export type ModelFamily = "sonnet" | "opus" | "fable" | "haiku";

export type ChatModelConfig = Extract<ProviderModelConfig, { readonly type?: "chat" }>;

export type SdkModelConfig = {
  readonly sdkModel: ModelFamily;
} & ChatModelConfig;

export const models: ReadonlyArray<SdkModelConfig> = [
  {
    id: modelIds.sonnet,
    name: "Claude Sonnet 5.6",
    label: "Agent SDK",
    sdkModel: "sonnet",
    reasoning: true,
    thinkingLevelMap: adaptiveEffortLevels,
    input: ["text", "image"],
    cost: subscriptionCost,
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
  {
    id: modelIds.opus,
    name: "Claude Opus 5.6",
    label: "Agent SDK",
    sdkModel: "opus",
    reasoning: true,
    thinkingLevelMap: adaptiveEffortLevels,
    input: ["text", "image"],
    cost: subscriptionCost,
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
  {
    id: modelIds.fable,
    name: "Claude Fable 5.2",
    label: "Agent SDK",
    sdkModel: "fable",
    reasoning: true,
    thinkingLevelMap: adaptiveEffortLevels,
    input: ["text", "image"],
    cost: subscriptionCost,
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
  {
    id: modelIds.haiku,
    name: "Claude Haiku 5.5",
    label: "Agent SDK",
    sdkModel: "haiku",
    reasoning: true,
    thinkingLevelMap: adaptiveEffortLevels,
    input: ["text", "image"],
    cost: subscriptionCost,
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
];

function isModelFamily(value: string | undefined): value is ModelFamily {
  return value === "sonnet" || value === "opus" || value === "fable" || value === "haiku";
}

export function providerModel({ sdkModel: _sdkModel, ...model }: SdkModelConfig): ChatModelConfig {
  return model;
}

export function sdkModelSelectorFor(piModelId: string): string {
  const legacyFamily = LEGACY_PI_MODEL.exec(piModelId)?.groups?.family;

  return isModelFamily(legacyFamily) ? legacyFamily : piModelId;
}

export function undatedModelId(modelId: string): string {
  return modelId.replace(DATE_SUFFIX, "");
}

export function modelFamilyOf(modelId: string): ModelFamily | undefined {
  const match = CONCRETE_MODEL_FAMILY.exec(undatedModelId(modelId));
  const family = match?.groups?.family ?? match?.groups?.legacyFamily;

  return isModelFamily(family) ? family : undefined;
}

export function formatModelStatus(observed: ReadonlyMap<string, string>): string {
  const lines = models.map((model) => {
    const seen = observed.get(model.id);

    const mismatch =
      seen !== undefined && modelFamilyOf(seen) !== model.sdkModel
        ? ` (expected ${model.sdkModel} family)`
        : "";

    return `  ${model.id} → ${model.sdkModel} → ${seen ?? "not observed yet"}${mismatch}`;
  });

  return ["Models:", ...lines].join("\n");
}
