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
  unique_kills: strings,
  target_only_kills: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
});
const Mutant = Schema.Struct({
  file: Schema.String,
  line: Schema.Number,
  status: Schema.String,
  static_mutant: Schema.optional(Schema.NullOr(Schema.Boolean)),
  failure_kind: Schema.optional(Schema.NullOr(Schema.String)),
  kill_matrix_complete: Schema.Boolean,
  killing_tests: strings,
  covering_tests: Schema.optional(Schema.NullOr(strings)),
});
const decodeReport = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      completion: Schema.Struct({ status: Schema.String, reasons: strings }),
      mutants: Schema.Array(Mutant),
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

type Report = ReturnType<typeof decodeReport>;
type Matrix = Report["kill_matrix"];
type Mutants = Report["mutants"];

const settledStatuses = new Set([
  "compile_error",
  "equivalent",
  "no_coverage",
  "not_killed_by_target",
  "pruned",
  "survived",
]);

const breaksEveryTest = Schema.is(
  Schema.Struct({
    status: Schema.Literal("killed"),
    static_mutant: Schema.Literal(true),
    failure_kind: Schema.Literal("error"),
    killing_tests: Schema.Tuple([]),
    covering_tests: strings.check(Schema.isMinLength(2)),
  }),
);

function isSettled(mutant: Mutants[number]): boolean {
  return (
    settledStatuses.has(mutant.status) ||
    (mutant.status === "killed" && mutant.kill_matrix_complete) ||
    breaksEveryTest(mutant)
  );
}

function possibleSoleDetectors(mutant: Mutants[number]): ReadonlyArray<string> {
  const covering = mutant.covering_tests ?? [];
  return mutant.status === "killed"
    ? covering.filter((test) => mutant.killing_tests.every((killer) => killer === test))
    : covering;
}

function possibleUniqueKills(mutants: Mutants): Map<string, Set<string>> {
  const possible = new Map<string, Set<string>>();

  for (const mutant of mutants.filter((candidate) => !isSettled(candidate))) {
    for (const test of possibleSoleDetectors(mutant)) {
      const places = possible.get(test) ?? new Set<string>();
      possible.set(test, places.add(`${mutant.file}:${mutant.line}`));
    }
  }

  return possible;
}

const PLACES_SHOWN = 10;

function sharedKillLines(matrix: Matrix, mutants: Mutants): Array<string> {
  const possible = possibleUniqueKills(mutants);
  const candidates = new Set(matrix.candidates);
  const shared = matrix.tests.filter(
    (row) => row.kills.length > 0 && row.unique_kills.length === 0 && !candidates.has(row.test_id),
  );
  const undecided = shared.filter((row) => possible.has(row.test_id));
  const lines = shared
    .filter((row) => !possible.has(row.test_id))
    .map(
      (row) =>
        `- Check with planted faults: ${row.test_id} (${row.kills.length} kills, none unique)`,
    );

  if (undecided.length > 0) {
    const places = [...new Set(undecided.flatMap((row) => [...(possible.get(row.test_id) ?? [])]))];
    const more = places.length > PLACES_SHOWN ? ` and ${places.length - PLACES_SHOWN} more` : "";
    lines.push(
      `- Undecided: ${undecided.length} tests with no unique kill, because of changes at ${places.slice(0, PLACES_SHOWN).join(", ")}${more}`,
    );
  }

  return lines;
}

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
  const { completion, kill_matrix: matrix, mutants } = decodeReport(readFileSync(path, "utf8"));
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
    ...sharedKillLines(matrix, mutants),
    ...matrix.coverage_without_kills.map((id) => `- No observed kills: ${id}`),
  ].join("\n");
}

const reports = process.argv.slice(2).map((path) => summary(path));
const intro =
  reports.length === 0
    ? "No test file changed this week."
    : "Review candidates individually. Keep shared detections. See CONTRIBUTING.md.";

process.stdout.write(`${["### Tests audit", intro, ...reports].join("\n\n")}\n`);
