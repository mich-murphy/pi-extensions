import type {
  ClassifierApi,
  ClassifierModel,
  ClassifierResult,
  ModelType,
  ModelTypeMap,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";

export const OPUS = "claude-opus-5-6";
export const ASTRA = "gpt-6.3-astra";

export const jev: ClassifierModel<ClassifierApi> = {
  type: "classifier",
  id: "jev",
  name: "Offline Jev",
  provider: "radius",
  api: "typesafe-system-one",
  baseUrl: "scripted://offline",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100_000,
};

export function reply(
  answers: ClassifierResult["answers"],
  stopReason: ClassifierResult["stopReason"] = "stop",
  errorMessage?: string,
): ClassifierResult {
  return {
    api: jev.api,
    provider: jev.provider,
    model: jev.id,
    timestamp: 1,
    stopReason,
    answers,
    ...(errorMessage === undefined ? null : { errorMessage }),
  };
}

export function answer(
  reason: string,
  step: number,
  blocked: number,
  probabilities: Record<string, number>,
  push?: number,
): ClassifierResult {
  return reply({
    reason: { type: "choice", choice: reason, probabilities, confidence: 1 },
    step: { type: "bool", probability: step },
    blocked: { type: "bool", probability: blocked },
    ...(push === undefined ? null : { push: { type: "bool", probability: push } }),
  });
}

export function positive(
  reason = "announced_not_started",
): readonly [ClassifierResult, ClassifierResult] {
  return [
    answer(reason, 1, 0, { announced_not_started: 1 }, 1),
    answer("gave_up_early", 1, 0, { gave_up_early: 1 }),
  ];
}

export const negative = [
  answer("finished", 0, 0, { finished: 1 }, 0),
  answer("other", 0, 0, {}),
] as const;

export function classifier(...script: ReadonlyArray<ClassifierResult | Promise<ClassifierResult>>) {
  const lookup = vi.fn<(type: ModelType, provider: string, id: string) => Partial<ModelTypeMap>>(
    (type: ModelType, provider: string, id: string): Partial<ModelTypeMap> =>
      type === "classifier" && provider === "radius" && id === "jev" ? { classifier: jev } : {},
  );
  const findOfType: ExtensionContext["modelRegistry"]["findOfType"] = (type, provider, id) =>
    lookup(type, provider, id)[type];
  const classify = vi.fn<ExtensionContext["modelRegistry"]["classify"]>(async () => {
    throw new Error("Unexpected classifier call");
  });
  for (const response of script) {
    classify.mockImplementationOnce(async () => response);
  }
  return { lookup, findOfType, classify };
}
