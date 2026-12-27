import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { JsonObject } from "@earendil-works/pi-ai";

function auditParts(parts: Array<JsonObject | undefined>): string {
  const dir = mkdtempSync(join(tmpdir(), "tests-audit-"));
  try {
    for (const [index, report] of parts.entries()) {
      if (report !== undefined) {
        writeFileSync(join(dir, `pi-demo-${index + 1}.json`), JSON.stringify(report));
      }
    }

    const plan = parts.map((_, index) => ({ package: "pi-demo", part: index + 1 }));
    return execFileSync(
      process.execPath,
      ["--experimental-strip-types", "scripts/tests-audit.ts", JSON.stringify(plan), dir],
      { encoding: "utf8" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function part(matrix: JsonObject, mutants: Array<JsonObject> = []): JsonObject {
  return { completion: { status: "complete", reasons: [] }, kill_matrix: matrix, mutants };
}

function audit(matrix: JsonObject, mutants: Array<JsonObject> = []): string {
  return auditParts([part(matrix, mutants)]);
}

void test("a completed mutation run with an unmatched target does not prove unique detection", () => {
  const incomplete = { status: "incomplete", reasons: ["unmatched-target"] };
  const output = audit({
    ...incomplete,
    targets: [{ ...incomplete, target: "native.test.ts" }],
    tests: [],
  });

  assert.match(output, /Tests: 0\. With a unique kill: 0\./u);
  assert.match(output, /Evidence limits: unmatched-target/u);
  assert.match(output, /No tests matched: native\.test\.ts/u);
});

void test("the audit distinguishes shared detections, unique kills and no observed kills", () => {
  const complete = { status: "complete", reasons: [] };
  const output = audit({
    ...complete,
    targets: [{ ...complete, target: "unit.test.ts" }],
    tests: [
      {
        test_id: "A",
        file: "unit.test.ts",
        kills: ["m"],
        unique_kills: [],
        target_only_kills: [{ mutant_id: "m", targets: ["B"] }],
      },
      { test_id: "B", file: "unit.test.ts", kills: ["m", "unique"], unique_kills: ["unique"] },
      { test_id: "C", file: "unit.test.ts", kills: [], unique_kills: [] },
    ],
  });

  assert.match(output, /Candidate: A .*1 shared only with targets/u);
  assert.doesNotMatch(output, /Candidate: [BC]/u);
  assert.match(output, /No observed kills: C/u);
});

const incompleteTarget = {
  status: "incomplete",
  reasons: ["incomplete-mutant-results"],
  targets: [
    { target: "unit.test.ts", status: "incomplete", reasons: ["incomplete-mutant-results"] },
  ],
};
const completeTarget = {
  status: "complete",
  reasons: [],
  targets: [{ target: "unit.test.ts", status: "complete", reasons: [] }],
};
const sharedKill = { file: "unit.test.ts", kills: ["m"], unique_kills: [] };
const unsettled = {
  file: "a.ts",
  line: 7,
  covering_tests: ["A", "B"],
  kill_matrix_complete: false,
};

void test("a change that breaks every test as its file loads does not block a verdict", () => {
  const output = audit({ ...incompleteTarget, tests: [{ ...sharedKill, test_id: "A" }] }, [
    {
      ...unsettled,
      status: "killed",
      static_mutant: true,
      failure_kind: "error",
      killing_tests: [],
    },
  ]);

  assert.match(output, /Check with planted faults: A \(1 kills, none unique\)/u);
  assert.doesNotMatch(output, /Undecided|Candidate: A/u);
});

void test("a change that breaks the only test covering it leaves that test undecided", () => {
  const output = audit({ ...incompleteTarget, tests: [{ ...sharedKill, test_id: "A" }] }, [
    {
      ...unsettled,
      status: "killed",
      static_mutant: true,
      failure_kind: "error",
      killing_tests: [],
      covering_tests: ["A"],
    },
  ]);

  assert.match(output, /Undecided: 1 tests .*a\.ts:7/u);
  assert.doesNotMatch(output, /planted faults: A/u);
});

void test("an incomplete kill blocks only the test that might be its sole detector", () => {
  const tests = ["A", "B"].map((id) => ({ ...sharedKill, test_id: id }));
  const output = audit({ ...incompleteTarget, tests }, [
    { ...unsettled, status: "killed", killing_tests: ["A"] },
  ]);

  assert.match(output, /Check with planted faults: B/u);
  assert.match(output, /Undecided: 1 tests .*a\.ts:7/u);
  assert.doesNotMatch(output, /Check with planted faults: A/u);
});

for (const status of ["timeout", "pending", "flaky", "runtime_error"]) {
  void test(`a ${status} change leaves its covering tests undecided`, () => {
    const output = audit({ ...incompleteTarget, tests: [{ ...sharedKill, test_id: "A" }] }, [
      { ...unsettled, status, killing_tests: ["A", "B"] },
    ]);

    assert.match(output, /Undecided: 1 tests .*a\.ts:7/u);
    assert.doesNotMatch(output, /planted faults: A/u);
  });
}

const sharedPart = part({ ...completeTarget, tests: [{ ...sharedKill, test_id: "A" }] });

void test("a unique kill in one part keeps a test that looks shared in another", () => {
  const uniquePart = part({
    ...completeTarget,
    tests: [{ ...sharedKill, test_id: "A", unique_kills: ["m"] }],
  });

  for (const parts of [
    [sharedPart, uniquePart],
    [uniquePart, sharedPart],
  ]) {
    const output = auditParts(parts);
    assert.match(output, /Tests: 1\. With a unique kill: 1\./u);
    assert.doesNotMatch(output, /^- /mu);
  }
});

void test("a test is a candidate only when its evidence is complete in every part", () => {
  const incompletePart = part({
    ...incompleteTarget,
    tests: [{ ...sharedKill, test_id: "A" }],
  });

  assert.match(auditParts([sharedPart, sharedPart]), /Candidate: A \(2 kills/u);
  assert.match(auditParts([sharedPart, incompletePart]), /Check with planted faults: A \(2 kills/u);
});

void test("an unsettled change in one part leaves the test undecided in the whole package", () => {
  const pendingPart = part({ ...incompleteTarget, tests: [] }, [
    { ...unsettled, status: "pending", killing_tests: [] },
  ]);

  assert.match(auditParts([sharedPart, pendingPart]), /Undecided: 1 tests .*a\.ts:7/u);
});

void test("a missing part withholds every verdict of its package", () => {
  const output = auditParts([sharedPart, undefined]);

  assert.match(output, /No verdicts: 1 of 2 reports are missing/u);
  assert.doesNotMatch(output, /Candidate|planted faults|Undecided/u);
});
