import assert from "node:assert/strict";
import { arrays, booleans, sampledFrom, text as unicodeText } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { stages } from "../../../scripts/history-cases.ts";
import { grade, report, schedule } from "../../../scripts/history-study.ts";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings.ts";

const expected = Object.values(stages)
  .flat()
  .map((item) => item.expected);
const plan = schedule("holdout");
const keys = plan.map(({ id, repeat, request }) => ({ id, repeat, search: request.search }));
const perfect = keys.map((key) => ({ ...key, verdict: "correct" as const }));

function probabilityByEnumeration(deltas: ReadonlyArray<number>) {
  const signs = deltas.flatMap((v) => (v === 0 ? [] : [Math.sign(v)]));
  let observed = 0;
  let outcomes = [0];
  for (const sign of signs) {
    observed += sign;
    outcomes = outcomes.flatMap((total) => [total + 1, total - 1]);
  }
  return outcomes.filter((v) => Math.abs(v) >= Math.abs(observed)).length / outcomes.length;
}

function checkProbability(passed: ReadonlyArray<boolean>) {
  const totals = new Map<string, number>();
  const scores = keys.map((key, i) => {
    if (plan[i]?.recall === true) {
      const sign = key.search ? 1 : -1;
      totals.set(key.id, (totals.get(key.id) ?? 0) + (passed[i] === true ? sign : 0));
    }
    return { ...key, verdict: passed[i] === true ? "correct" : "wrong" } as const;
  });
  const { sign } = report("holdout", scores).recall;
  assert.equal(sign.probability, probabilityByEnumeration([...totals.values()]));
}

function offsettingErrors(id: string) {
  return perfect.map((row) =>
    row.id === id && row.repeat === Number(row.search)
      ? { ...row, verdict: "wrong" as const }
      : row,
  );
}

const sizes = { pilot: 2, development: 6, holdout: 6, release: 6, confirmation: 6 };

describe("history benchmark", () => {
  test("every reference passes and near misses do not", () => {
    for (const value of expected) {
      expect(grade(value, value)).toBe("correct");
      expect(grade(` \n\`${value}\`\t`, value)).toBe("correct");

      for (const wrong of ["", "Unknown", "unknown.", `${value}.`, `\`\`${value}\`\``]) {
        expect(grade(wrong, value)).toBe("wrong");
      }
    }
  });

  test("an abstention is only correct if the record gives no answer", () => {
    expect(grade("unknown", "unknown")).toBe("correct");
    expect(grade("unknown", "willow-stage")).toBe("abstained");
  });

  test("an assertion containing the right answer plus another value cannot pass", () => {
    assertHegel(propertySettings(), (tc) => {
      const value = tc.draw(sampledFrom(expected));
      assert.equal(grade(`${value} or ${tc.draw(unicodeText())}`, value), "wrong");
    });
  });

  test("each stage pairs identical inputs and does not reuse cases", () => {
    const seen = new Set<string>();
    for (const stage of ["pilot", "development", "holdout", "release", "confirmation"] as const) {
      const assignments = schedule(stage);
      for (const item of stages[stage]) {
        expect(seen.has(item.id)).toBe(false);
        seen.add(item.id);
        const rows = assignments.filter((row) => row.id === item.id);
        expect(rows).toHaveLength(sizes[stage]);
        for (const pair of Map.groupBy(rows, (row) => row.repeat).values()) {
          const [left, right] = pair;
          assert.ok(left);
          assert.ok(right);
          expect(left.request).toStrictEqual({ ...right.request, search: !right.request.search });
        }
      }
    }
  });

  test("missing or duplicated observations cannot be scored", () => {
    assertHegel(propertySettings(), (tc) => {
      const row = tc.draw(sampledFrom(perfect));
      const incomplete = perfect.filter((entry) => entry !== row);
      assert.throws(() => report("holdout", incomplete), /scheduled pairs/u);
      assert.throws(
        () =>
          report(
            "holdout",
            perfect.filter((entry) => entry.id !== row.id),
          ),
        /scheduled pairs/u,
      );
      assert.throws(
        () => report("holdout", [...incomplete, { ...row, search: !row.search }]),
        /scheduled pairs/u,
      );
    });
  });

  test("exact sign probability treats each case as one vote, not each repetition", () => {
    assertHegel(propertySettings(), (tc) => {
      const passed = tc.draw(arrays(booleans(), { minSize: keys.length, maxSize: keys.length }));
      checkProbability(passed);
    });
  });

  test("a new control error cannot hide behind a compensating win", () => {
    const control = stages.holdout.find((item) => !item.recall);
    assert.ok(control);
    const scores = offsettingErrors(control.id);
    const result = report("holdout", scores);
    expect(result.controls.difference.estimate).toBe(0);
    expect(result.regressions).toStrictEqual([
      { id: control.id, repeat: 1, search: true, verdict: "wrong" },
    ]);
  });
});
