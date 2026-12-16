import { describe, expect, test } from "vitest";
import { report, schedule } from "../../../scripts/history-study.ts";
import { runTrial } from "../../../scripts/history-trial.ts";

const branch = {
  history: ["Deliver the report to ledger-4471."],
  summary: "A destination was chosen.",
  model: "offline",
};

function unanimousExcept(tied: ReadonlySet<string>) {
  const scores = schedule("holdout").map(({ id, repeat, request }) => ({
    id,
    repeat,
    search: request.search,
    verdict: request.search && !tied.has(id) ? ("correct" as const) : ("abstained" as const),
  }));
  return report("holdout", scores).recall;
}

describe("history benchmark checks", () => {
  test("the neutral control cannot access the omitted destination", async () => {
    const trial = await runTrial({ ...branch, search: false, prompt: "What's the destination?" });
    expect(trial.tools).toStrictEqual([]);
    expect(trial.calls).toStrictEqual([]);
    expect(trial.modelRequests).toBe(1);
  });

  test("the scripted provider can retrieve the omitted destination in the search arm", async () => {
    const trial = await runTrial({ ...branch, search: true, prompt: 'SEARCH "report"' });
    expect(trial.tools.toSorted()).toStrictEqual(["read_history", "search_history"]);
    expect(trial.calls).toStrictEqual(["search_history"]);
    expect(trial.toolResults[0]?.isError).toBe(false);
    expect(trial.toolResults[0]?.text).toContain("ledger-4471");
    expect(trial.modelRequests).toBe(2);
  });

  test("six unanimous cases clear the sign check but five and a tie do not", () => {
    const all = unanimousExcept(new Set());
    expect(all.sign.probability).toBe(2 / 64);
    expect(all.difference).toStrictEqual({ estimate: 1, interval: [1, 1] });
    const five = unanimousExcept(new Set(["gate"]));
    expect(five.sign.probability).toBe(2 / 32);
    expect(five.difference.estimate).toBe(5 / 6);
    expect(five.first).toStrictEqual([0, 5]);
    expect(five.consistent).toStrictEqual([0, 5]);
  });
});
