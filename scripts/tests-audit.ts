import { readFileSync } from "node:fs";
import { Schema } from "effect";

const strings = Schema.Array(Schema.String);
const Target = Schema.Struct({
  target: Schema.String,
  status: Schema.String,
  reasons: strings,
});
const TestRow = Schema.Struct({
  test_id: Schema.String,
  kills: strings,
  target_only_kills: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
});
const decodeReport = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      completion: Schema.Struct({ status: Schema.String, reasons: strings }),
      kill_matrix: Schema.Struct({
        status: Schema.String,
        reasons: strings,
        candidates: strings,
        coverage_without_kills: strings,
        targets: Schema.Array(Target),
        tests: Schema.Array(TestRow),
      }),
    }),
  ),
);

type Matrix = ReturnType<typeof decodeReport>["kill_matrix"];

function candidateLines(matrix: Matrix): Array<string> {
  const tests = new Map(matrix.tests.map((row) => [row.test_id, row]));
  return matrix.candidates.map((id) => {
    const row = tests.get(id);
    if (row === undefined) {
      throw new Error(`Missing test in kill matrix: ${id}`);
    }

    return `- Candidate: ${id} (${row.kills.length} kills, ${row.target_only_kills?.length ?? 0} shared only with targets)`;
  });
}

function summary(path: string): string {
  const { completion, kill_matrix: matrix } = decodeReport(readFileSync(path, "utf8"));
  const lines = [
    `#### ${path}`,
    "",
    `Run: ${completion.status}. Evidence: ${matrix.status}. Candidates: ${matrix.candidates.length}.`,
    "",
  ];

  const limits = new Set([...completion.reasons, ...matrix.reasons]);
  if (limits.size > 0) {
    lines.push(`- Evidence limits: ${[...limits].join(", ")}`);
  }

  for (const target of matrix.targets) {
    if (target.status !== "complete") {
      lines.push(`- Incomplete: ${target.target} (${target.reasons.join(", ")})`);
    }
  }

  return [
    ...lines,
    ...candidateLines(matrix),
    ...matrix.coverage_without_kills.map((id) => `- No observed kills: ${id}`),
  ].join("\n");
}

const reports = process.argv.slice(2).map((path) => summary(path));
const intro =
  reports.length === 0
    ? "No test file changed this week."
    : "Review candidates individually. Keep shared detections. See CONTRIBUTING.md.";

process.stdout.write(`${["### Tests audit", intro, ...reports].join("\n\n")}\n`);
