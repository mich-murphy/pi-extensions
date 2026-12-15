import { ungraded } from "./reasons.ts";
import type { Phase, Verdict } from "./result.ts";
import { describe } from "./task-set.ts";

export const infrastructureMs = 10 * 60_000;

class PhaseError extends Error {
  readonly phase: Phase;
  readonly outcome: "error" | "timeout";

  constructor(phase: Phase, outcome: "error" | "timeout", message: string, cause: unknown) {
    super(message, { cause });
    this.phase = phase;
    this.outcome = outcome;
  }
}

export async function runPhase<T>(
  phase: Phase,
  budgetMs: number,
  stop: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const timeout =
    budgetMs === 0
      ? AbortSignal.abort(new Error("Deadline expired"))
      : AbortSignal.timeout(budgetMs);
  const signal = AbortSignal.any([stop, timeout]);
  try {
    signal.throwIfAborted();
    const result = await run(signal);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    stop.throwIfAborted();
    if (timeout.aborted && error === timeout.reason) {
      throw new PhaseError(phase, "timeout", `${phase} phase ran out of time`, error);
    }
    throw new PhaseError(phase, "error", describe(error), error);
  }
}

export function phaseFailure(error: unknown): Verdict {
  if (error instanceof PhaseError) {
    return ungraded(error.outcome, error.phase, error.message);
  }
  return ungraded("error", "export", describe(error));
}
