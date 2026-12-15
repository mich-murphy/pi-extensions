import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { Schema } from "effect";
import { git } from "./subprocess.ts";
import { describe, loadTaskSets } from "./task-set.ts";
import type { ResolvedTask } from "./task-set.ts";
import { grade, inTrial, prepare, setup } from "./trial.ts";
import type { TrialDirectory } from "./trial.ts";

type Outcome = { ok: boolean; detail: string };
const REPORT_FILE = ".router-eval-result.json";
const decodeReport = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      success: Schema.Boolean,
      testResults: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          status: Schema.Literals(["passed", "failed"]),
          message: Schema.String,
          assertionResults: Schema.Array(
            Schema.Struct({
              status: Schema.String,
              failureMessages: Schema.Array(Schema.String),
            }),
          ),
        }),
      ),
    }),
  ),
);
type Suite = ReturnType<typeof decodeReport>["testResults"][number];

function requireExactFiles(
  suites: ReadonlyArray<Suite>,
  trial: TrialDirectory,
  task: ResolvedTask,
): void {
  const files = new Set(suites.map(({ name }) => path.relative(trial.root, name)));
  if (suites.length !== task.tests.length || !task.tests.every((test) => files.has(test))) {
    throw new Error(
      `Vitest did not run exactly the listed files: ${[...files].toSorted().join(", ")}`,
    );
  }
}

async function readVitest(
  task: ResolvedTask,
  trial: TrialDirectory,
  exit: number | null,
  stderr: string,
) {
  const reportFile = path.join(trial.root, REPORT_FILE);
  if (!existsSync(reportFile)) {
    throw new Error(`Vitest produced no report: ${stderr.trim() || `exit ${exit}`}`);
  }
  const report = decodeReport(await readFile(reportFile, "utf8"));
  requireExactFiles(report.testResults, trial, task);
  return { exit, report };
}

function addedModule(message: string, suiteFile: string, root: string, added: ReadonlySet<string>) {
  const match =
    /(?:Cannot find module|Failed to load url) ['"]?(?<specifier>\.{1,2}\/[^'"\s]+|\/[^'"\s]+)['"]?(?: imported from (?<importer>[^\n]+))?/u.exec(
      message,
    );
  const { specifier, importer = suiteFile } = match?.groups ?? {};
  if (specifier === undefined) {
    return undefined;
  }
  const target = path.relative(root, path.resolve(path.dirname(importer), specifier));
  const withoutJs = target.replace(/\.js$/u, "");
  return [target, `${withoutJs}.ts`, `${target}/index.ts`].find(
    (file) => file.startsWith("packages/") && !file.includes("/test/") && added.has(file),
  );
}

function sourceRangeError(message: string, root: string): boolean {
  const prefix = `${root}/packages/`;
  return (
    message.startsWith("RangeError:") &&
    message.split("\n").some((line) => {
      const source = line.split(prefix)[1];
      return source !== undefined && !source.includes("/test/");
    })
  );
}

function classifyFailure(
  message: string,
  suite: Suite,
  root: string,
  added: ReadonlySet<string>,
): string {
  if (/^(?:AssertionError(?: \[ERR_ASSERTION\])?:|Error: expected\b)/u.test(message)) {
    return "assertions";
  }
  if (sourceRangeError(message, root)) {
    return "range error in source";
  }
  const module = addedModule(message, suite.name, root, added);
  if (module === undefined) {
    throw new Error(`unexpected test error: ${message.split("\n")[0]}`);
  }
  return `missing module added by PR: ${module}`;
}

function failureReasons(
  suite: Suite,
  root: string,
  added: ReadonlySet<string>,
): ReadonlyArray<string> {
  const failed = suite.assertionResults.filter(({ status }) => status === "failed");
  const errors = [
    suite.message,
    ...failed.flatMap(({ failureMessages }) => failureMessages),
  ].filter((message) => message !== "");
  if (errors.length === 0) {
    throw new Error(`Vitest reported a failed suite with no test error: ${suite.name}`);
  }
  return errors.map((message) => classifyFailure(message, suite, root, added));
}

async function checkVitestBase(
  task: ResolvedTask,
  trial: TrialDirectory,
  exit: number | null,
  stderr: string,
): Promise<string> {
  const { report } = await readVitest(task, trial, exit, stderr);
  const failed = report.testResults.filter(({ status }) => status === "failed");
  if (exit !== 1 || report.success || failed.length === 0) {
    throw new Error("expected a failing grader on the base commit");
  }
  const additions = await git(
    task.source,
    ["diff", "--no-renames", "--diff-filter=A", "--name-only", task.base, task.reference],
    trial.signal,
  );
  const added = new Set(additions.split("\n"));
  const reasons = failed.flatMap((suite) => failureReasons(suite, trial.root, added));
  return `failed as expected (${[...new Set(reasons)].join(", ")})`;
}

function referenceFailure(suites: ReadonlyArray<Suite>): string {
  const failed = suites.find(({ status }) => status === "failed");
  if (failed === undefined) {
    return "expected every grader file to pass and run at least one test";
  }
  const messages = failed.assertionResults.flatMap(({ failureMessages }) => failureMessages);
  const reason = [failed.message, ...messages].find((message) => message !== "");
  return reason?.split("\n")[0] ?? "reference suite failed without a test error";
}

async function checkVitestReference(
  task: ResolvedTask,
  trial: TrialDirectory,
  exit: number | null,
  stderr: string,
): Promise<string> {
  const { report } = await readVitest(task, trial, exit, stderr);
  const allRan = report.testResults.every((suite) =>
    suite.assertionResults.some(({ status }) => status === "passed"),
  );
  if (exit !== 0 || !report.success || !allRan) {
    throw new Error(referenceFailure(report.testResults));
  }
  return "passed";
}

async function outcome(check: () => Promise<string>): Promise<Outcome> {
  try {
    return { ok: true, detail: await check() };
  } catch (error) {
    return { ok: false, detail: describe(error) };
  }
}

function checkExitCode(code: number | null, stderr: string, base: boolean): string {
  if (code === null) {
    throw new Error(`grader stopped by a signal: ${stderr.trim()}`);
  }
  if ((code !== 0) !== base) {
    throw new Error(`unexpected grader exit ${code}: ${stderr.trim()}`);
  }
  return base ? `failed as expected (exit ${code})` : "passed";
}

async function checkRevision(task: ResolvedTask, trial: TrialDirectory, base: boolean) {
  await setup(task, trial);
  const { code, stderr } = await grade(task.source, task, trial, base);
  if (task.command.includes(`--outputFile=${REPORT_FILE}`)) {
    return base
      ? checkVitestBase(task, trial, code, stderr)
      : checkVitestReference(task, trial, code, stderr);
  }
  return checkExitCode(code, stderr, base);
}

async function checkExport(task: ResolvedTask, base: boolean, stop: AbortSignal) {
  const signal = AbortSignal.any([stop, AbortSignal.timeout(120_000)]);
  return outcome(async () =>
    inTrial(task.source, signal, async (trial) => {
      await prepare(task.source, base ? task.base : task.reference, task, trial);
      return checkRevision(task, trial, base);
    }),
  );
}

async function validateTask(task: ResolvedTask, stop: AbortSignal): Promise<Outcome> {
  try {
    const firstParent = await git(task.source, ["rev-parse", `${task.reference}^1`], stop);
    if (firstParent.trim() !== task.base) {
      throw new Error("base is not the first parent of reference");
    }
    const base = await checkExport(task, true, stop);
    const reference = await checkExport(task, false, stop);
    return {
      ok: base.ok && reference.ok,
      detail: `base: ${base.detail}; reference: ${reference.detail}`,
    };
  } catch (error) {
    return { ok: false, detail: describe(error) };
  }
}

async function runTasks(tasks: ReadonlyArray<ResolvedTask>, stop: AbortSignal): Promise<number> {
  let passed = 0;
  for (const task of tasks) {
    stop.throwIfAborted();
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run one trial at a time so the graders do not contend for resources.
    const result = await validateTask(task, stop);
    passed += Number(result.ok);
    process.stdout.write(`${result.ok ? "PASS" : "FAIL"} ${task.id}: ${result.detail}\n`);
  }
  return passed;
}

async function main(stop: AbortSignal): Promise<void> {
  const start = performance.now();
  const { values } = parseArgs({ options: { task: { type: "string", multiple: true } } });
  const sets = await loadTaskSets(values.task ?? []);
  const tasks = sets.flatMap((set) => set.tasks);
  const passed = await runTasks(tasks, stop);
  process.stdout.write(
    `${passed}/${tasks.length} tasks passed in ${((performance.now() - start) / 1000).toFixed(1)}s\n`,
  );
  if (passed !== tasks.length) {
    process.exitCode = 1;
  }
}

const stop = new AbortController();
process.once("SIGINT", () => {
  stop.abort(new Error("Interrupted (SIGINT)"));
});
process.once("SIGTERM", () => {
  stop.abort(new Error("Interrupted (SIGTERM)"));
});
try {
  await main(stop.signal);
} catch (error) {
  process.stderr.write(`${describe(error)}\n`);
  process.exitCode = 1;
}
