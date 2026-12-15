import type { TrialResult } from "./result.ts";

const maxAttempts = 3;

export async function runAttempts(
  run: (attempt: number) => Promise<TrialResult>,
  save: (trial: TrialResult) => Promise<void>,
) {
  async function next(
    attempts: number,
    previousRetries: number,
    previousWebCalls: number,
    previousUsageLimited: boolean,
  ): Promise<TrialResult> {
    const trial = await run(attempts);
    const retries = previousRetries + (trial.retries ?? 0);
    const webCalls = previousWebCalls + (trial.webCalls ?? 0);
    const allUsageLimited = previousUsageLimited && trial.usageLimit === true;
    const ungraded = trial.outcome === "error" || trial.outcome === "timeout";
    if (ungraded && trial.infra === true && attempts < maxAttempts) {
      return next(attempts + 1, retries, webCalls, allUsageLimited);
    }
    const final = { ...trial, attempts, retries, webCalls };
    await save(final);
    if (allUsageLimited) {
      throw new Error(
        `Stopping the eval: ${trial.task} #${trial.run} hit a provider usage limit on all ${attempts} attempts. Rerun the same command after the limit resets. ${trial.reason}`,
      );
    }
    return final;
  }
  return next(1, 0, 0, true);
}
