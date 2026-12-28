import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { thinkingCaps } from "./contract.ts";
import type { VirtualModel } from "./contract.ts";

const ascending: ReadonlyArray<ModelThinkingLevel> = ["off", ...thinkingCaps];

export function thinkingLevelWithinCap(
  model: Model<Api>,
  requested: ModelThinkingLevel,
  cap: VirtualModel["max_thinking_level"],
): ModelThinkingLevel | undefined {
  const highest = ascending.indexOf(cap ?? "max");
  const supported = new Set(getSupportedThinkingLevels(model));
  const allowed = ascending.slice(0, highest + 1).filter((level) => supported.has(level));
  const wanted = ascending.indexOf(requested);

  return allowed.findLast((level) => ascending.indexOf(level) <= wanted) ?? allowed[0];
}

export function cappedThinkingLevel(
  requested: ModelThinkingLevel,
  cap: VirtualModel["max_thinking_level"],
): ModelThinkingLevel {
  return cap !== null && ascending.indexOf(requested) > ascending.indexOf(cap) ? cap : requested;
}
