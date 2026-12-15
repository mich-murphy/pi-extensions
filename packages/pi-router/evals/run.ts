import path from "node:path";
import process from "node:process";
import { agentBackend, invokeAgent } from "./agent.ts";
import type { Backend, Events } from "./agent.ts";
import { parseRunnerArgs } from "./arguments.ts";
import type { RunnerOptions } from "./arguments.ts";
import { runAttempts } from "./attempts.ts";
import { networkGate } from "./network.ts";
import { infrastructureMs, phaseFailure, runPhase } from "./phase.ts";
import { agentTimeout, gradeVerdict } from "./reasons.ts";
import { openResult } from "./result-file.ts";
import { pending, summarize } from "./result.ts";
import type { TrialResult, Verdict } from "./result.ts";
import { git } from "./subprocess.ts";
import { agentDir, checkout, describe, loadTaskSets } from "./task-set.ts";
import type { ResolvedTask } from "./task-set.ts";
import { capturePatch, openTrace } from "./trace.ts";
import type { Trace } from "./trace.ts";
import { grade, inTrial, prepare, setup } from "./trial.ts";
import type { TrialDirectory } from "./trial.ts";

type TaskSet = Awaited<ReturnType<typeof loadTaskSets>>[number];
type Job = { task: ResolvedTask; run: number };
type Network = ReturnType<typeof networkGate>;
type Attempt = {
  task: ResolvedTask;
  options: RunnerOptions;
  backend: Backend;
  events: Events;
  trace: Trace;
  network: Network;
};

async function runAgent(trial: TrialDirectory, context: Attempt) {
  const { events, network, options, backend, task, trace } = context;
  const stop = trial.signal;
  const monitor = network.watch(stop);
  try {
    return await runPhase("agent", options.timeoutMs, stop, async (signal) =>
      invokeAgent({ ...trial, signal }, task, backend, events, trace),
    ).finally(monitor.close);
  } catch (error) {
    stop.throwIfAborted();
    const verdict = phaseFailure(error);
    return verdict.outcome === "timeout"
      ? agentTimeout(verdict.reason, events.report(), monitor.wasDown(), async () =>
          network.online(stop),
        )
      : verdict;
  }
}

async function attempt(
  trial: TrialDirectory,
  context: Attempt,
  waitForAgent: () => Promise<void>,
): Promise<Verdict> {
  const { task, trace } = context;
  const stop = trial.signal;
  const base = await runPhase("export", infrastructureMs, stop, async (signal) => {
    await prepare(task.source, task.base, task, { ...trial, signal });
    const head = await git(trial.root, ["rev-parse", "HEAD"], signal);
    return head.trim();
  });
  const install = async (budget: number) =>
    runPhase("setup", budget, stop, async (signal) =>
      setup(task, { ...trial, signal }, trace.setup),
    );
  const startedSetup = performance.now();
  let remainingSetup: number;
  try {
    await install(infrastructureMs);
    remainingSetup = Math.max(0, infrastructureMs - Math.ceil(performance.now() - startedSetup));
    await waitForAgent();
    const failure = await runAgent(trial, context);
    if (failure !== undefined) {
      return failure;
    }
  } finally {
    await capturePatch(trial, base, trace.patch);
  }
  await install(remainingSetup);
  const grader = await runPhase("grade", infrastructureMs, stop, async (signal) =>
    grade(task.source, task, { ...trial, signal }, true, trace.grader),
  );
  return gradeVerdict(grader);
}

async function runTrial(
  { task, run }: Job,
  options: RunnerOptions,
  backend: Backend,
  resultFile: string,
  attemptNumber: number,
  network: Network,
  stop: AbortSignal,
): Promise<TrialResult> {
  await network.wait(stop);
  const start = performance.now();
  let waiting = 0;
  const waitForAgent = async () => {
    const before = performance.now();
    await network.wait(stop);
    waiting = performance.now() - before;
  };
  const events = backend.collect();
  const trace = await openTrace(agentDir, resultFile, `${task.id}-${run}-a${attemptNumber}`);
  let verdict: Verdict;
  try {
    verdict = await inTrial(task.source, stop, async (trial) =>
      attempt(trial, { task, options, backend, events, trace, network }, waitForAgent),
    );
  } catch (error) {
    stop.throwIfAborted();
    verdict = phaseFailure(error);
  } finally {
    await trace.close();
  }
  const { usage, models, retries, webCalls } = events.report();
  return {
    task: task.id,
    run,
    ...verdict,
    seconds: (performance.now() - start - waiting) / 1000,
    retries,
    webCalls,
    usage,
    models,
  };
}

async function schedule(
  jobs: ReadonlyArray<Job>,
  count: number,
  stop: AbortSignal,
  run: (job: Job, signal: AbortSignal) => Promise<void>,
) {
  const queue = jobs.values();
  const failed = new AbortController();
  const signal = AbortSignal.any([stop, failed.signal]);
  async function worker() {
    try {
      for (const job of { [Symbol.iterator]: () => queue }) {
        signal.throwIfAborted();
        // oxlint-disable-next-line eslint/no-await-in-loop -- Each worker takes its next job only after saving the previous one.
        await run(job, signal);
      }
    } catch (error) {
      failed.abort(error);
      throw error;
    }
  }
  await Promise.allSettled(Array.from({ length: Math.min(count, jobs.length) }, worker));
  failed.signal.throwIfAborted();
}

async function runSet(
  set: TaskSet,
  options: RunnerOptions,
  backend: Backend,
  runnerCommit: string,
  stop: AbortSignal,
) {
  const root = set.privateFile ? set.directory : path.join(agentDir, "pi-router/evals/public");
  const result = await openResult(root, {
    agent: options.agent,
    model: backend.model,
    thinking: options.thinking,
    runs: options.runs,
    ...backend.versions,
    runnerCommit,
    taskSetHash: set.hash,
  });
  const jobs = pending(set.tasks, options.runs, result.trials, options.rerunErrors);
  const network = networkGate(options.probeUrl, (line) => process.stdout.write(`${line}\n`));
  process.stdout.write(
    `${result.file}: ${jobs.length} pending, ${set.tasks.length * options.runs - jobs.length} already recorded\n`,
  );
  await schedule(jobs, options.concurrency, stop, async (job, signal) => {
    const trial = await runAttempts(
      async (number) => runTrial(job, options, backend, result.file, number, network, signal),
      async (final) => result.save(final),
    );
    process.stdout.write(
      `${trial.task} #${trial.run}: ${trial.outcome} (${trial.seconds.toFixed(1)}s)\n`,
    );
  });
  const { infraErrors, infraTimeouts, retries, trialsWithWebCalls } = summarize(result.trials);
  process.stdout.write(
    `${result.file}: ${infraErrors} infra errors, ${infraTimeouts} infra timeouts, ${retries} Pi retries, ${trialsWithWebCalls} trials with web calls\n`,
  );
}

async function main(stop: AbortSignal) {
  if (process.platform === "win32") {
    throw new Error("The eval runner needs a POSIX system (process groups, git, tar, and cp)");
  }
  const options = parseRunnerArgs(process.argv.slice(2));
  const sets = await loadTaskSets(options.tasks);
  if (sets.length === 0) {
    return;
  }
  const [backend, head] = await Promise.all([
    agentBackend(options, stop),
    git(checkout, ["rev-parse", "HEAD"], stop),
  ]);
  for (const set of sets) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Public and private task files have independent checkpoints.
    await runSet(set, options, backend, head.trim(), stop);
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
