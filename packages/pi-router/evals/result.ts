import { Schema } from "effect";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Positive = Schema.Int.check(Schema.isGreaterThan(0));
const Measure = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
export const Agent = Schema.Literals(["pi", "agy"]);
export const Thinking = Schema.Literals([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export const Usage = Schema.Struct({
  input: Count,
  output: Count,
  cacheRead: Count,
  cacheWrite: Count,
  cost: Schema.Struct({ total: Measure }),
});
const Phase = Schema.Literals(["export", "setup", "agent", "grade"]);
const Trial = Schema.Struct({
  task: Schema.NonEmptyString,
  run: Positive,
  outcome: Schema.Literals(["pass", "fail", "timeout", "error"]),
  phase: Schema.optionalKey(Phase),
  reason: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(500))),
  seconds: Measure,
  infra: Schema.optionalKey(Schema.Literal(true)),
  usageLimit: Schema.optionalKey(Schema.Literal(true)),
  retries: Schema.optionalKey(Count),
  attempts: Schema.optionalKey(Positive),
  webCalls: Schema.optionalKey(Count),
  usage: Usage,
  models: Schema.UniqueArray(Schema.NonEmptyString),
});
const Tally = Schema.Struct({ passes: Count, attempts: Count });
export const EvalResult = Schema.Struct({
  version: Schema.Literal(1),
  createdAt: Schema.String.check(
    Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u),
  ),
  agent: Schema.optionalKey(Agent),
  piVersion: Schema.optionalKey(Schema.NonEmptyString),
  agyVersion: Schema.optionalKey(Schema.NonEmptyString),
  runnerCommit: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u)),
  taskSetHash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  model: Schema.NonEmptyString,
  thinking: Schema.NullOr(Thinking),
  runs: Positive,
  trials: Schema.Array(Trial),
  summary: Schema.Struct({
    tasks: Schema.Record(Schema.String, Tally),
    overallPassRate: Schema.NullOr(Measure.check(Schema.isLessThanOrEqualTo(1))),
    errors: Schema.Array(Schema.Struct({ task: Schema.NonEmptyString, run: Positive })),
    infraErrors: Schema.optionalKey(Count),
    infraTimeouts: Schema.optionalKey(Count),
    retries: Schema.optionalKey(Count),
    trialsWithWebCalls: Schema.optionalKey(Count),
  }),
});

export type Phase = typeof Phase.Type;
export type Verdict =
  | { outcome: "pass" }
  | { outcome: "fail"; reason: string }
  | { outcome: "timeout" | "error"; phase: Phase; reason: string; infra?: true; usageLimit?: true };
export type TrialResult = typeof Trial.Type;
export type Result = typeof EvalResult.Type;

export function summarize(trials: ReadonlyArray<TrialResult>): Result["summary"] {
  const tasks = new Map<string, typeof Tally.Type>();
  const errors = [];
  let passes = 0;
  let attempts = 0;
  let infraErrors = 0;
  let infraTimeouts = 0;
  let retries = 0;
  let trialsWithWebCalls = 0;
  for (const { task, run, outcome, infra, retries: trialRetries, webCalls } of trials) {
    const tally = tasks.get(task) ?? { passes: 0, attempts: 0 };
    const pass = Number(outcome === "pass");
    const infraTimeout = outcome === "timeout" && infra === true;
    const attempt = Number(outcome !== "error" && !infraTimeout);
    tasks.set(task, { passes: tally.passes + pass, attempts: tally.attempts + attempt });
    passes += pass;
    attempts += attempt;
    retries += trialRetries ?? 0;
    trialsWithWebCalls += Number((webCalls ?? 0) > 0);
    infraTimeouts += Number(infraTimeout);
    if (outcome === "error") {
      errors.push({ task, run });
      infraErrors += Number(infra === true);
    }
  }
  return {
    tasks: Object.fromEntries(tasks),
    overallPassRate: attempts === 0 ? null : passes / attempts,
    errors,
    infraErrors,
    infraTimeouts,
    retries,
    trialsWithWebCalls,
  };
}

export function pending<T extends { id: string }>(
  tasks: ReadonlyArray<T>,
  runs: number,
  recorded: ReadonlyArray<TrialResult>,
  rerunErrors = false,
) {
  const complete = new Set(
    recorded.flatMap(({ task, run, outcome, infra, usageLimit }) =>
      usageLimit || (outcome === "error" && (rerunErrors || infra)) ? [] : [`${task}:${run}`],
    ),
  );
  return tasks.flatMap((task) =>
    Array.from({ length: runs }, (_, index) => index + 1)
      .filter((run) => !complete.has(`${task.id}:${run}`))
      .map((run) => ({ task, run })),
  );
}
