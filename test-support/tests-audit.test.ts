import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { JsonObject } from "@earendil-works/pi-ai";

function audit(matrix: JsonObject): string {
  const dir = mkdtempSync(join(tmpdir(), "tests-audit-"));
  try {
    const path = join(dir, "report.json");
    const report = {
      completion: { status: "complete", reasons: [] },
      kill_matrix: matrix,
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
    coverage_without_kills: [],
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
    coverage_without_kills: ["C"],
    tests: [
      { test_id: "A", kills: ["m"], target_only_kills: [{ mutant_id: "m", targets: ["B"] }] },
      { test_id: "B", kills: ["m", "unique"] },
      { test_id: "C", kills: [] },
    ],
  });

  assert.match(output, /Candidate: A .*1 shared only with targets/u);
  assert.doesNotMatch(output, /Candidate: [BC]/u);
  assert.match(output, /No observed kills: C/u);
});
