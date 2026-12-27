import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";

const strings = Schema.Array(Schema.String);
const Target = Schema.Struct({
  target: Schema.String,
  status: Schema.String,
  reasons: strings,
});
const TestRow = Schema.Struct({
  test_id: Schema.String,
  file: Schema.String,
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
        targets: Schema.Array(Target),
        tests: Schema.Array(TestRow),
      }),
    }),
  ),
);

const decodePlan = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ package: Schema.String, part: Schema.Number })),
  ),
);

type Report = ReturnType<typeof decodeReport>;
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

type TestResult = {
  id: string;
  kills: number;
  uniqueKills: number;
  targetOnlyKills: number;
  complete: boolean;
};

function mergeTests(reports: ReadonlyArray<Report>): Array<TestResult> {
  const targets = reports.flatMap((report) => report.kill_matrix.targets);
  const incomplete = new Set(
    targets.flatMap((target) => (target.status === "complete" ? [] : [target.target])),
  );
  const rows = Map.groupBy(
    reports.flatMap((report) => report.kill_matrix.tests),
    (row) => row.test_id,
  );
  return [...rows].map(([id, parts]) => ({
    id,
    kills: parts.flatMap((row) => row.kills).length,
    uniqueKills: parts.flatMap((row) => row.unique_kills).length,
    targetOnlyKills: parts.flatMap((row) => row.target_only_kills ?? []).length,
    complete: !parts.some((row) => incomplete.has(row.file)),
  }));
}

const PLACES_SHOWN = 10;

function undecidedLines(
  tests: Array<TestResult>,
  possible: Map<string, Set<string>>,
): Array<string> {
  if (tests.length === 0) {
    return [];
  }

  const places = [...new Set(tests.flatMap((test) => [...(possible.get(test.id) ?? [])]))];
  const more = places.length > PLACES_SHOWN ? ` and ${places.length - PLACES_SHOWN} more` : "";
  return [
    `- Undecided: ${tests.length} tests with no unique kill, because of changes at ${places.slice(0, PLACES_SHOWN).join(", ")}${more}`,
  ];
}

function verdictLine(test: TestResult): string {
  if (test.kills === 0) {
    return `- No observed kills: ${test.id}`;
  }

  return test.complete
    ? `- Candidate: ${test.id} (${test.kills} kills, ${test.targetOnlyKills} shared only with targets)`
    : `- Check with planted faults: ${test.id} (${test.kills} kills, none unique)`;
}

function limitLines(reports: ReadonlyArray<Report>): Array<string> {
  const limits = new Set(
    reports.flatMap((report) => [...report.completion.reasons, ...report.kill_matrix.reasons]),
  );
  const targets = reports
    .flatMap((report) => report.kill_matrix.targets)
    .filter((target) => target.reasons.includes("unmatched-target"));
  return [
    ...(limits.size > 0 ? [`- Evidence limits: ${[...limits].join(", ")}`] : []),
    ...new Set(targets.map((target) => `- No tests matched: ${target.target}`)),
  ];
}

function verdictLines(reports: ReadonlyArray<Report>): Array<string> {
  const tests = mergeTests(reports);
  const possible = possibleUniqueKills(reports.flatMap((report) => report.mutants));
  const shared = tests.filter((test) => test.uniqueKills === 0);
  return [
    `Tests: ${tests.length}. With a unique kill: ${tests.length - shared.length}.`,
    "",
    ...limitLines(reports),
    ...shared.filter((test) => !possible.has(test.id)).map((test) => verdictLine(test)),
    ...undecidedLines(
      shared.filter((test) => possible.has(test.id)),
      possible,
    ),
  ];
}

function packageSummary(name: string, paths: ReadonlyArray<string>): string {
  const missing = paths.filter((path) => !existsSync(path));
  const lines =
    missing.length > 0
      ? [
          `No verdicts: ${missing.length} of ${paths.length} reports are missing. Rerun the failed jobs.`,
        ]
      : verdictLines(paths.map((path) => decodeReport(readFileSync(path, "utf8"))));
  return [`#### ${name}`, "", ...lines].join("\n");
}

const [planJson = "[]", directory = "."] = process.argv.slice(2);
const packages = Map.groupBy(decodePlan(planJson), (entry) => entry.package);
const summaries = [...packages].map(([name, parts]) =>
  packageSummary(
    name,
    parts.map(({ part }) => join(directory, `${name}-${part}.json`)),
  ),
);
const intro =
  summaries.length === 0
    ? "No test file changed this week."
    : "Review candidates individually. Keep shared detections. See CONTRIBUTING.md.";

process.stdout.write(`${["### Tests audit", intro, ...summaries].join("\n\n")}\n`);
