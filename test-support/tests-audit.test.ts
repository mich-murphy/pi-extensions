import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { JsonObject } from "@earendil-works/pi-ai";

function audit(matrix: JsonObject, mutants: Array<JsonObject> = []): string {
  const dir = mkdtempSync(join(tmpdir(), "tests-audit-"));
  try {
    const path = join(dir, "report.json");
    const report = {
      completion: { status: "complete", reasons: [] },
      kill_matrix: matrix,
      mutants,
    };
    writeFileSync(path, JSON.stringify(report));

    return execFileSync(
      process.execPath,
      ["--experimental-strip-types", "scripts/tests-audit.ts", path],
      { encoding: "utf8" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("a completed mutation run with an unmatched target does not prove unique detection", () => {
  const incomplete = { status: "incomplete", reasons: ["unmatched-target"] };
  const output = audit({
    ...incomplete,
    candidates: [],
    targets: [{ ...incomplete, target: "native.test.ts", test_ids: [] }],
    tests: [],
  });

  assert.match(output, /Run: complete\. Evidence: incomplete/u);
  assert.match(output, /native\.test\.ts \(unmatched-target\)/u);
  assert.doesNotMatch(output, /Every audited test has a unique kill/u);
});

void test("the audit distinguishes shared detections, unique kills and no observed kills", () => {
  const complete = { status: "complete", reasons: [] };
  const output = audit({
    ...complete,
    targets: [{ ...complete, target: "unit.test.ts", test_ids: ["A", "B", "C"] }],
    candidates: ["A"],
    tests: [
      {
        test_id: "A",
        kills: ["m"],
        unique_kills: [],
        target_only_kills: [{ mutant_id: "m", targets: ["B"] }],
      },
      { test_id: "B", kills: ["m", "unique"], unique_kills: ["unique"] },
      { test_id: "C", kills: [], unique_kills: [] },
    ],
  });

  assert.match(output, /Candidate: A .*1 shared only with targets/u);
  assert.doesNotMatch(output, /Candidate: [BC]/u);
  assert.match(output, /No observed kills: C/u);
});

const incompleteTarget = {
  status: "incomplete",
  reasons: ["incomplete-mutant-results"],
  candidates: [],
  targets: [],
};
const sharedKill = { kills: ["m"], unique_kills: [] };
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

void test("a test with no observed kills stays undecided while a change it covers is unsettled", () => {
  const tests = ["A", "C"].map((id) => ({ test_id: id, kills: [], unique_kills: [] }));
  const output = audit({ ...incompleteTarget, tests }, [
    { ...unsettled, status: "pending", killing_tests: [] },
  ]);

  assert.match(output, /Undecided: 1 tests .*a\.ts:7/u);
  assert.match(output, /No observed kills: C/u);
  assert.doesNotMatch(output, /No observed kills: A/u);
});
