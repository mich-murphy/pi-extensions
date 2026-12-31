import { Clock, Effect } from "effect";
import { expect } from "vitest";
import { createCacheDiagnosticTracker } from "../cache-tracker";
import type { CacheDiagnostic } from "../cache-tracker";

export const fingerprint: unknown = expect.stringMatching(/^[0-9a-f]{16}$/u);

export const emptyQuery = {
  outcome: "completed",
  modelRequests: 0,
  models: [],
  modelEntriesOmitted: 0,
  assistantToolUses: 0,
  maxAssistantToolUses: 0,
  errorToolResults: 0,
  invalidGatewayCalls: 0,
  unexpectedToolCalls: 0,
  uncapturedBatchCalls: 0,
  sdkRejectedCalls: 0,
  fallbackCalls: 0,
} as const;

export function diagnosticClock() {
  const time = { ms: 0 };
  const nanos = () => BigInt(time.ms) * 1_000_000n;
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => time.ms,
    currentTimeMillis: Effect.sync(() => time.ms),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: () => Effect.void,
  };
  return { clock, time };
}

export function diagnosticTracker(write?: (row: CacheDiagnostic) => void) {
  const rows: Array<CacheDiagnostic> = [];
  const { clock, time } = diagnosticClock();
  const track = Effect.runSync(
    createCacheDiagnosticTracker(write ?? ((row) => rows.push(row))).pipe(
      Effect.provideService(Clock.Clock, clock),
    ),
  );
  return { track, rows, time };
}
