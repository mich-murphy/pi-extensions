import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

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

const LEGACY_PI_MODEL = /^claude-\d+\.\d+-(?<family>sonnet|opus|fable|haiku)$/u;

export type ModelFamily = "sonnet" | "opus" | "fable" | "haiku";

export type ChatModelConfig = Extract<ProviderModelConfig, { readonly type?: "chat" }>;

export type SdkModelConfig = {
  readonly sdkModel: ModelFamily;
  readonly minimumCacheableTokens: number;
} & ChatModelConfig;

export const models: ReadonlyArray<SdkModelConfig> = [
  {
    id: "claude-sonnet",
    name: "Claude Sonnet",
    label: "Agent SDK",
    sdkModel: "sonnet",
    minimumCacheableTokens: 512,
    reasoning: true,
    thinkingLevelMap: adaptiveEffortLevels,
    input: ["text", "image"],
    cost: subscriptionCost,
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
  {
    id: "claude-opus",
    name: "Claude Opus",
    label: "Agent SDK",
    sdkModel: "opus",
    minimumCacheableTokens: 512,
    reasoning: true,
    thinkingLevelMap: adaptiveEffortLevels,
    input: ["text", "image"],
    cost: subscriptionCost,
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
  {
    id: "claude-fable",
    name: "Claude Fable",
    label: "Agent SDK",
    sdkModel: "fable",
    minimumCacheableTokens: 512,
    reasoning: true,
    thinkingLevelMap: adaptiveEffortLevels,
    input: ["text", "image"],
    cost: subscriptionCost,
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
  {
    id: "claude-haiku",
    name: "Claude Haiku",
    label: "Agent SDK",
    sdkModel: "haiku",
    minimumCacheableTokens: 512,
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

export function providerModel({
  sdkModel: _sdkModel,
  minimumCacheableTokens: _minimumCacheableTokens,
  ...model
}: SdkModelConfig): ChatModelConfig {
  return model;
}

export function sdkModelSelectorFor(piModelId: string): string {
  const registered = models.find((model) => model.id === piModelId);

  if (registered !== undefined) {
    return registered.sdkModel;
  }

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

// https://platform.claude.com/docs/en/build-with-claude/prompt-caching#cache-limitations
const concreteCacheMinimums = new Map(
  Object.entries({
    "claude-sonnet-5-6": 512,
    "claude-opus-5-6": 512,
    "claude-sonnet-5-5": 512,
    "claude-opus-5-5": 512,
    "claude-fable-5-2": 512,
    "claude-haiku-5-5": 512,
    "claude-haiku-4-5": 4096,
    "claude-fable-5": 512,
    "claude-fable-5-1": 512,
    "claude-mythos-5-2": 512,
    "claude-mythos-5": 512,
    "claude-mythos-5-1": 512,
    "claude-opus-5": 512,
    "claude-mythos-preview": 2048,
    "claude-opus-4-7": 2048,
    "claude-opus-4-5": 4096,
    "claude-opus-4-6": 4096,
    "claude-opus-4-8": 1024,
    "claude-sonnet-5": 1024,
    "claude-sonnet-4-6": 1024,
    "claude-sonnet-4-5": 1024,
    "claude-opus-4-1": 1024,
    "claude-opus-4": 1024,
    "claude-sonnet-4": 1024,
    "claude-3-5-haiku": 2048,
  }),
);

export function minimumCacheableTokensFor(modelId: string): number | undefined {
  const id = undatedModelId(modelId.replace(/^claude(?:-sdk)?\//u, ""));
  const selector = sdkModelSelectorFor(id);

  const registered = models.find(
    (model) => model.id === id || model.sdkModel === id || model.sdkModel === selector,
  );

  return registered?.minimumCacheableTokens ?? concreteCacheMinimums.get(id);
}

export function formatModelStatus(observed: ReadonlyMap<string, string>): string {
  const lines = models.map((model) => {
    const seen = observed.get(model.sdkModel);

    const mismatch =
      seen !== undefined && modelFamilyOf(seen) !== model.sdkModel
        ? ` (expected ${model.sdkModel} family)`
        : "";

    return `  ${model.id} → ${model.sdkModel} → ${seen ?? "not observed yet"}${mismatch}`;
  });

  return ["Models:", ...lines].join("\n");
}
