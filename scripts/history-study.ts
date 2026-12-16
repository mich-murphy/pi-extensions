import { stages } from "./history-cases.ts";

export type Stage = keyof typeof stages;
type Scenario = (typeof stages)[Stage][number];

export function grade(answer: string, expected: string) {
  const value = answer.trim().replace(/^`(?<value>[^`]+)`$/u, "$<value>");
  if (value === expected) {
    return "correct";
  }
  return value === "unknown" ? "abstained" : "wrong";
}

function assignment(item: Scenario, repeat: number, search: boolean) {
  const { id, question, summary, history, expected, recall } = item;
  const prompt = `${question} Reply with just the value, or unknown if the conversation doesn't establish it.`;
  const visible = `${question} ${summary}`.toLowerCase().includes(expected.toLowerCase());
  if (
    (expected !== "unknown" && visible === recall) ||
    (recall && !history.some((message) => message.includes(expected)))
  ) {
    throw new Error(`Invalid answer placement in ${id}`);
  }
  return { id, repeat, recall, expected, request: { history, summary, prompt, search } };
}

export function schedule(stage: Stage) {
  const tasks = stages[stage];
  if (new Set(tasks.map((task) => task.id)).size !== tasks.length) {
    throw new Error(`Duplicate ${stage} case`);
  }
  const repeats = stage === "pilot" ? 1 : 3;
  return Array.from({ length: repeats }, (_, repeat) =>
    tasks.flatMap((item, index) => {
      const first = (repeat + index) % 2 === 1;
      return [assignment(item, repeat, first), assignment(item, repeat, !first)];
    }),
  ).flat();
}

export type Score = {
  id: string;
  repeat: number;
  search: boolean;
  verdict: ReturnType<typeof grade>;
};

function mean(values: ReadonlyArray<number>) {
  let total = 0;
  for (const value of values) {
    total += value;
  }
  return total / values.length;
}

function interval(values: ReadonlyArray<number>) {
  const estimate = mean(values);
  if (values.length < 2) {
    return { estimate, interval: null };
  }
  const variance = mean(values.map((v) => (v - estimate) ** 2));
  const half = 1.96 * Math.sqrt(variance / (values.length - 1));
  return { estimate, interval: [estimate - half, estimate + half] };
}

function signProbability(deltas: ReadonlyArray<number>) {
  const wins = deltas.filter((delta) => delta > 0).length;
  const losses = deltas.filter((delta) => delta < 0).length;
  const n = wins + losses;
  let combinations = 1;
  let tail = 1;
  for (let i = 1; i <= Math.min(wins, losses); i += 1) {
    combinations *= (n - i + 1) / i;
    tail += combinations;
  }
  return { wins, losses, ties: deltas.length - n, probability: Math.min(1, (2 * tail) / 2 ** n) };
}

function compare(scores: ReadonlyArray<Score>) {
  if (scores.length === 0) {
    throw new Error("No observations");
  }
  const groups = Map.groupBy(scores, (row) => row.id);
  const baseline = [];
  const registered = [];
  const differences = [];
  for (const rows of groups.values()) {
    const a = mean(
      rows.filter((row) => !row.search).map((row) => Number(row.verdict === "correct")),
    );
    const b = mean(
      rows.filter((row) => row.search).map((row) => Number(row.verdict === "correct")),
    );
    baseline.push(a);
    registered.push(b);
    differences.push(b - a);
  }
  return {
    baseline: interval(baseline),
    registered: interval(registered),
    difference: interval(differences),
    sign: signProbability(differences),
    differences,
    first: [false, true].map(
      (search) =>
        scores.filter(
          (row) => row.search === search && row.repeat === 0 && row.verdict === "correct",
        ).length,
    ),
    consistent: [baseline, registered].map((arm) => arm.filter((v) => v === 1).length),
  };
}

export function report(stage: Stage, scores: ReadonlyArray<Score>) {
  const plan = schedule(stage);
  if (
    scores.length !== plan.length ||
    plan.some(({ id, repeat, request }, i) => {
      const row = scores[i];
      return row?.id !== id || row.repeat !== repeat || row.search !== request.search;
    })
  ) {
    throw new Error("Scores do not match the scheduled pairs");
  }
  const controls = scores.filter((_, i) => plan[i]?.recall === false);
  const regressions = controls.filter((row) => {
    const other = controls.find(
      (item) => item.id === row.id && item.repeat === row.repeat && !item.search,
    );
    return (
      row.search &&
      row.verdict !== "correct" &&
      (other?.verdict === "correct" || (row.verdict === "wrong" && other?.verdict !== "wrong"))
    );
  });
  return {
    recall: compare(scores.filter((_, i) => plan[i]?.recall === true)),
    controls: compare(controls),
    regressions,
  };
}
