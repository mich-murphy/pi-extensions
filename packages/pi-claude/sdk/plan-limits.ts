import { Effect, Result, Schedule } from "effect";
import type { AgentSdkRun } from "../bridge";
import { isTemporaryUsageError } from "../sdk-usage";
import type { UsageLookup } from "../sdk-usage";
import { SdkOverageError, SdkQueryError, SdkResultError } from "./errors";
import type { SdkRunError } from "./errors";
import { effectiveResultCategory } from "./result-failure";
import { createClaudeAgentSdkRunner } from "./runner";
import type { RunnerOptions } from "./runner";
import { subscriptionEnvironment } from "./subscription-environment";

const CLOCK_SKEW_MS = 2 * 60 * 1000;

export type PlanLimitOptions = RunnerOptions &
  Required<Pick<RunnerOptions, "allowExtraUsage" | "usageLimitObserver">> & {
    readonly usageLookup: UsageLookup;
  };

function isLimitStop(error: SdkRunError): boolean {
  return (
    error._tag === "SdkOverageError" ||
    (error._tag === "SdkResultError" &&
      effectiveResultCategory(error.category, error.apiError) === "usage-limit")
  );
}

export function createPlanLimitedRunner(options: PlanLimitOptions): AgentSdkRun {
  const { allowExtraUsage, usageLookup, usageLimitObserver } = options;
  const sdkEnvironment = options.sdkEnvironment ?? subscriptionEnvironment();
  let stops = 0;
  const clearedStops = new Map<string, number>();

  const refuseWhileBlocked = async (
    modelId: string,
    signal: AbortSignal | undefined,
  ): Promise<SdkRunError | undefined> => {
    const checkedStops = stops;

    if ((clearedStops.get(modelId) ?? 0) >= checkedStops || allowExtraUsage()) {
      return undefined;
    }

    const checked = await Effect.runPromise(
      usageLookup(modelId).pipe(
        Effect.retry({
          while: isTemporaryUsageError,
          times: 1,
          schedule: Schedule.spaced("60 seconds"),
        }),
        Effect.catchIf(isTemporaryUsageError, () => Effect.succeed(0)),
        Effect.result,
      ),
      { signal },
    ).catch((error: unknown) => SdkQueryError.cancelled("start", error));

    if (checked instanceof SdkQueryError) {
      return checked;
    }

    if (Result.isSuccess(checked) && checked.success >= Date.now() - CLOCK_SKEW_MS) {
      void usageLimitObserver({ resetsAt: checked.success });
      return new SdkResultError({ terminalReason: undefined, category: "usage-limit" });
    }

    clearedStops.set(modelId, checkedStops);
    return Result.isSuccess(checked)
      ? refuseWhileBlocked(modelId, signal)
      : new SdkResultError({
          terminalReason: undefined,
          category: "provider",
          usageCheckProblem: `${checked.failure.message} No request was sent.`,
        });
  };

  return async function* planLimitedRun(request, model, streamOptions) {
    const signal = streamOptions?.signal;
    const refused = await refuseWhileBlocked(model.id, signal);

    if (refused !== undefined) {
      yield { type: "failed", error: refused };
      return;
    }

    let stop: SdkRunError | undefined;
    let rejectedReset: number | undefined;
    const run = createClaudeAgentSdkRunner({
      ...options,
      sdkEnvironment,
      usageLimitObserver: ({ resetsAt }) => {
        rejectedReset = resetsAt;
      },
    });

    for await (const event of run(request, model, streamOptions)) {
      if (event.type === "failed" && isLimitStop(event.error)) {
        stops++;
        stop = event.error;
      } else {
        yield event;
      }
    }

    if (stop === undefined) {
      return;
    }

    const planReset = await Effect.runPromise(usageLookup(model.id), { signal }).catch(() => 0);
    const eventReset = stop._tag === "SdkOverageError" ? stop.resetsAt : rejectedReset;
    const resetsAt = planReset > 0 ? planReset : eventReset;

    if (resetsAt !== undefined) {
      void usageLimitObserver({ resetsAt });
    }

    yield {
      type: "failed",
      error: stop._tag === "SdkOverageError" ? new SdkOverageError({ resetsAt }) : stop,
    };
  };
}
