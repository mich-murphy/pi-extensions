import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

void test("a completed mutation run with an unmatched target does not prove unique detection", () => {
  const dir = mkdtempSync(join(tmpdir(), "tests-audit-"));
  try {
    const path = join(dir, "report.json");
    const report = {
      completion: { status: "complete", reasons: [] },
      kill_matrix: {
        status: "incomplete",
        reasons: ["unmatched-target"],
        candidates: [],
        coverage_without_kills: [],
        targets: [
          {
            target: "native.test.ts",
            status: "incomplete",
            reasons: ["unmatched-target"],
            test_ids: [],
          },
        ],
        tests: [],
      },
    };
    writeFileSync(path, JSON.stringify(report));
    const output = execFileSync(
      process.execPath,
      ["--experimental-strip-types", "scripts/tests-audit.ts", path],
      { encoding: "utf8" },
    );

    assert.match(output, /Evidence: incomplete/u);
    assert.match(output, /native\.test\.ts \(unmatched-target\)/u);
    assert.doesNotMatch(output, /Every audited test has a unique kill/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
