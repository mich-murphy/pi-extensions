import type { Candidate, Decision } from "./contract.ts";

export function chooseStatic(
  modelId: string,
  candidates: ReadonlyArray<Candidate>,
): Decision | undefined {
  const target = candidates.find(({ routeId }) => routeId === modelId);

  return target && { candidateId: target.id, reason: "Static" };
}
