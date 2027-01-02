import { Effect, Result, Schedule } from "effect";
import type { AgentSdkRun, BridgeEvent } from "../bridge";
import { isTemporaryUsageError } from "../sdk-usage";
import type { UsageLookup } from "../sdk-usage";
import { SdkOverageError, SdkQueryError, SdkResultError } from "./errors";
import type { SdkRunError } from "./errors";
import { effectiveResultCategory } from "./result-failure";
import { createClaudeAgentSdkRunner } from "./runner";
import type { RunnerOptions } from "./runner";
import { subscriptionEnvironment } from "./subscription-environment";

const CLOCK_SKEW_MS = 2 * 60 * 1000;

export type PlanLimitOptions = Omit<RunnerOptions, "usageLimitObserver"> &
  Required<Pick<RunnerOptions, "allowExtraUsage">> & {
    readonly usageLookup: UsageLookup;
  };

type Failed = Extract<BridgeEvent, { type: "failed" }>;

function isLimitStop(error: SdkRunError): boolean {
  return (
    (error._tag === "SdkOverageError" && error.direct !== true) ||
    (error._tag === "SdkResultError" &&
      effectiveResultCategory(error.category, error.apiError) === "usage-limit")
  );
}

function isCurrent(resetsAt: number): boolean {
  return resetsAt >= Date.now() - CLOCK_SKEW_MS;
}

export function createPlanLimitedRunner(options: PlanLimitOptions): AgentSdkRun {
  const { allowExtraUsage, usageLookup } = options;
  const sdkEnvironment = options.sdkEnvironment ?? subscriptionEnvironment();
  let stops = 0;
  const blocks = new Map<string, number>();
  const cleared = new Map<string, number>();

  const limitsSeen = (modelId: string): number => stops + (blocks.get(modelId) ?? 0);
  const recordBlock = (modelId: string): void => {
    blocks.set(modelId, (blocks.get(modelId) ?? 0) + 1);
  };

  const refuseWhileBlocked = async (
    modelId: string,
    signal: AbortSignal | undefined,
  ): Promise<Failed | undefined> => {
    let seen = limitsSeen(modelId);

    if ((cleared.get(modelId) ?? 0) === seen || allowExtraUsage()) {
      return undefined;
    }

    const checked = await Effect.runPromise(
      Effect.suspend(() => {
        seen = limitsSeen(modelId);
        return usageLookup(modelId);
      }).pipe(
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
      return { type: "failed", error: checked };
    }

    if (Result.isSuccess(checked) && isCurrent(checked.success)) {
      recordBlock(modelId);
      return {
        type: "failed",
        error: new SdkResultError({ terminalReason: undefined, category: "usage-limit" }),
        resetsAt: checked.success,
      };
    }

    cleared.set(modelId, Math.max(seen, cleared.get(modelId) ?? 0));
    return Result.isSuccess(checked)
      ? refuseWhileBlocked(modelId, signal)
      : {
          type: "failed",
          error: new SdkResultError({
            terminalReason: undefined,
            category: "provider",
            usageCheckProblem: `${checked.failure.message} No request was sent.`,
          }),
        };
  };

  const limitStop = async (
    stop: SdkRunError,
    rejectedReset: number | undefined,
    modelId: string,
    signal: AbortSignal | undefined,
  ): Promise<Failed> => {
    const planReset = await Effect.runPromise(usageLookup(modelId), { signal }).catch(() => 0);
    const eventReset = stop._tag === "SdkOverageError" ? stop.resetsAt : rejectedReset;
    const staleReset = planReset > 0 ? planReset : undefined;
    const blocked = isCurrent(planReset);
    const resetsAt = blocked ? planReset : (eventReset ?? staleReset);

    if (blocked) {
      recordBlock(modelId);
    }

    return {
      type: "failed",
      error: stop._tag === "SdkOverageError" ? new SdkOverageError({ resetsAt }) : stop,
      ...(resetsAt === undefined ? null : { resetsAt }),
    };
  };

  return async function* planLimitedRun(request, model, streamOptions) {
    const signal = streamOptions?.signal;
    const refused = await refuseWhileBlocked(model.id, signal);

    if (refused !== undefined) {
      yield refused;
      return;
    }

    let rejectedReset: number | undefined;
    const run = createClaudeAgentSdkRunner({
      ...options,
      sdkEnvironment,
      usageLimitObserver: ({ resetsAt }) => {
        rejectedReset = resetsAt;
      },
    });

    const guard = new AbortController();
    const querySignal =
      signal === undefined ? guard.signal : AbortSignal.any([signal, guard.signal]);

    for await (const event of run(request, model, { ...streamOptions, signal: querySignal })) {
      if (event.type === "failed" && isLimitStop(event.error)) {
        stops++;
        guard.abort();
        yield await limitStop(event.error, rejectedReset, model.id, signal);
      } else {
        yield event;
      }
    }
  };
}
