import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { describe, expect, test } from "vitest";
import { phaseFailure, runPhase } from "../evals/phase.ts";
import { git, invoke } from "../evals/subprocess.ts";
import { capturePatch, openTrace } from "../evals/trace.ts";
import type { Trace } from "../evals/trace.ts";
import { grade, inTrial, prepare, setup } from "../evals/trial.ts";
import type { TrialDirectory } from "../evals/trial.ts";

async function sourceRepo(root: string) {
  const source = path.join(root, "source");
  await mkdir(source);
  await git(source, ["init", "--template="]);
  await git(source, ["config", "user.name", "Fixture"]);
  await git(source, ["config", "user.email", "fixture@example.invalid"]);
  await writeFile(path.join(source, "code"), "base");
  await git(source, ["add", "."]);
  await git(source, ["commit", "-m", "original history"]);
  const base = await git(source, ["rev-parse", "HEAD"]);
  await writeFile(path.join(source, "code"), "solution");
  await writeFile(path.join(source, "grader.fixture"), "reference grader");
  await git(source, ["add", "."]);
  await git(source, ["commit", "-m", "reference fix"]);
  const reference = await git(source, ["rev-parse", "HEAD"]);
  return { source, base: base.trim(), reference: reference.trim() };
}

function task(base: string, reference: string) {
  return {
    id: "fixture-pr-1",
    pr: 1,
    repo: "test/repo",
    area: "web",
    size: "small",
    base,
    reference,
    prompt: "Fix code",
    tests: ["grader.fixture"],
    command: [
      process.execPath,
      "-e",
      "process.stdout.write(require('node:fs').readFileSync('grader.fixture'))",
    ],
  } as const;
}

async function simulatePi(trial: TrialDirectory, trace: Trace, timeout: boolean) {
  const script = `
    require('node:fs').writeFileSync('scripted.txt', 'scripted edit\\n');
    process.stderr.write('not a JSON event\\n');
    process.stdout.write('{"type":"fixture","text":"café"}\\n');
    if (process.argv[1] === 'true') setInterval(() => {}, 1000);
  `;
  return runPhase("agent", timeout ? 1500 : 10_000, trial.signal, async (signal) =>
    invoke([process.execPath, "-e", script, String(timeout)], {
      ...trial,
      cwd: trial.root,
      signal,
      log: trace.events,
    }),
  ).catch(phaseFailure);
}

function tracedTask(base: string, reference: string) {
  return {
    ...task(base, reference),
    setup: [
      [
        process.execPath,
        "-e",
        "process.stdout.write('setup-out'); process.stderr.write('setup-err')",
      ],
    ],
    command: [
      process.execPath,
      "-e",
      "process.stdout.write(require('node:fs').readFileSync('grader.fixture')); process.stderr.write('grader-err')",
    ],
  } as const;
}

async function withTracedTrial(
  run: (
    trial: TrialDirectory,
    trace: Trace,
    source: string,
    spec: ReturnType<typeof tracedTask>,
    head: string,
  ) => Promise<void>,
) {
  const scratch = await mkdtemp(path.join(tmpdir(), "router-trace-"));
  const trace = await openTrace(scratch, "results/2000-01-01-offline-model.json", "fixture-pr-1-1");
  const directory = path.join(
    scratch,
    "pi-router/evals/traces/2000-01-01-offline-model/fixture-pr-1-1",
  );
  try {
    const { source, base, reference } = await sourceRepo(scratch);
    const spec = tracedTask(base, reference);
    await inTrial(source, new AbortController().signal, async (trial) => {
      await prepare(source, base, spec, trial);
      const head = await git(trial.root, ["rev-parse", "HEAD"]);
      await setup(spec, trial, trace.setup);
      await run(trial, trace, source, spec, head.trim());
    });
    const [events, patch, setupLog, grader] = await Promise.all(
      ["events.jsonl", "patch.diff", "setup.log", "grader.log"].map(async (name) =>
        readFile(path.join(directory, name), "utf8"),
      ),
    );
    return { events, patch, setupLog, grader };
  } finally {
    await trace.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

describe("trial traces", () => {
  test("retains the pre-overlay patch, Pi stdout and both setup/grader streams", async () => {
    const { events, patch, setupLog, grader } = await withTracedTrial(
      async (trial, trace, source, spec, head) => {
        await expect(simulatePi(trial, trace, false)).resolves.toMatchObject({ code: 0 });
        await capturePatch(trial, head, trace.patch);
        await expect(git(trial.root, ["diff", "--cached"])).resolves.toBe("");
        await expect(grade(source, spec, trial, true, trace.grader)).resolves.toMatchObject({
          code: 0,
        });
      },
    );
    expect(events).toBe('{"type":"fixture","text":"café"}\n');
    expect(patch).toContain("+scripted edit");
    expect(patch).not.toContain("grader.fixture");
    expect(setupLog).toContain("setup-out");
    expect(setupLog).toContain("setup-err");
    expect(grader).toContain("reference grader");
    expect(grader).toContain("grader-err");
  });

  test("retains partial events and edits when the agent deadline kills the process", async () => {
    const { events, patch, grader } = await withTracedTrial(
      async (trial, trace, _source, _spec, head) => {
        await expect(simulatePi(trial, trace, true)).resolves.toMatchObject({
          outcome: "timeout",
          phase: "agent",
        });
        await capturePatch(trial, head, trace.patch);
      },
    );
    expect(events).toBe('{"type":"fixture","text":"café"}\n');
    expect(patch).toContain("+scripted edit");
    expect(grader).toBe("");
  });

  test("preserves the original attempt trace when resume reuses its attempt number", async () => {
    const scratch = await mkdtemp(path.join(tmpdir(), "router-trace-"));
    const key = "fixture-pr-1-1-a1";
    const directory = path.join(scratch, "pi-router/evals/traces/model");
    try {
      const first = await openTrace(scratch, "model.json", key);
      first.events(Buffer.from("original"), "stdout");
      await first.close();
      const resumed = await openTrace(scratch, "model.json", key);
      resumed.events(Buffer.from("resumed"), "stdout");
      await resumed.close();
      const entries = await readdir(directory);
      const later = entries.find((entry) => entry !== key);
      expect(entries).toHaveLength(2);
      expect(later).toMatch(/^fixture-pr-1-1-a1-/u);
      const readEvents = async (entry: string) =>
        readFile(path.join(directory, entry, "events.jsonl"), "utf8");
      await expect(readEvents(key)).resolves.toBe("original");
      await expect(readEvents(String(later))).resolves.toBe("resumed");
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  test("skips trace writes if the trace root redirects into a Git worktree", async () => {
    const scratch = await mkdtemp(path.join(tmpdir(), "router-trace-"));
    try {
      const { source } = await sourceRepo(scratch);
      const directory = path.join(scratch, "pi-router/evals");
      await mkdir(directory, { recursive: true });
      await symlink(source, path.join(directory, "traces"));
      const trace = await openTrace(scratch, "model.json", "fixture-pr-1-1");
      try {
        expect(trace.patch).toBeUndefined();
        await expect(realpath(path.join(source, "model"))).rejects.toHaveProperty("code", "ENOENT");
      } finally {
        await trace.close();
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
});

describe("fresh eval trial directories", () => {
  test("exports only base files, copies dependencies and restores exact grader bytes without following links", async () => {
    const scratch = await mkdtemp(path.join(await realpath(tmpdir()), "router-fixture-"));
    try {
      const { source, base, reference } = await sourceRepo(scratch);
      const deps = path.join(source, "node_modules");
      const sharedFile = path.join(source, "private");
      await mkdir(deps);
      await writeFile(sharedFile, "never replace this file");
      await writeFile(path.join(deps, "fixture"), "dependency");
      await symlink(sharedFile, path.join(deps, "external"));
      const spec = task(base, reference);
      const root = await inTrial(source, AbortSignal.timeout(30_000), async (trial) => {
        await prepare(source, base, spec, trial);
        await expect(git(trial.root, ["log", "--all", "--format=%s"])).resolves.toBe("base\n");
        await expect(git(trial.root, ["remote", "-v"])).resolves.toBe("");
        await expect(git(trial.root, ["cat-file", "-e", reference])).rejects.toThrow("git failed");
        await expect(readFile(path.join(trial.root, "code"), "utf8")).resolves.toBe("base");
        await expect(
          readFile(path.join(trial.root, "node_modules/external")),
        ).rejects.toHaveProperty("code", "ENOENT");
        await writeFile(path.join(trial.root, "node_modules/fixture"), "changed locally");
        await symlink(sharedFile, path.join(trial.root, "grader.fixture"));
        await expect(grade(source, spec, trial, true)).resolves.toMatchObject({
          code: 0,
          stdout: "reference grader",
        });
        return trial.root;
      });
      await expect(readFile(path.join(deps, "fixture"), "utf8")).resolves.toBe("dependency");
      await expect(readFile(sharedFile, "utf8")).resolves.toBe("never replace this file");
      await expect(realpath(path.dirname(root))).rejects.toHaveProperty("code", "ENOENT");
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }, 35_000);

  test.each([
    { mode: "directly", prefix: {}, marker: "" },
    { mode: "with a prefix", prefix: { shell: ["env", "EVAL_WRAPPED=yes"] }, marker: "yes" },
  ] as const)(
    "runs setup twice and grades in the trial $mode",
    async ({ prefix, marker }) => {
      const scratch = await mkdtemp(path.join(tmpdir(), "router-fixture-"));
      try {
        const { source, base, reference } = await sourceRepo(scratch);
        const literal = "a b; $(false)\n";
        const spec = {
          ...task(base, reference),
          ...prefix,
          setup: [
            [
              process.execPath,
              "-e",
              "require('node:fs').appendFileSync('ready', (process.env.EVAL_WRAPPED ?? '') + process.argv[1])",
              literal,
            ],
          ],
          command: [
            process.execPath,
            "-e",
            "process.stdout.write((process.env.EVAL_WRAPPED ?? '') + require('node:fs').readFileSync('grader.fixture'))",
          ],
        } as const;
        await inTrial(source, AbortSignal.timeout(30_000), async (trial) => {
          await prepare(source, base, spec, trial);
          await setup(spec, trial);
          const ready = path.join(trial.root, "ready");
          await expect(readFile(ready, "utf8")).resolves.toBe(`${marker}${literal}`);
          await setup(spec, trial);
          await expect(grade(source, spec, trial, true)).resolves.toMatchObject({
            code: 0,
            stdout: `${marker}reference grader`,
          });
          await expect(readFile(ready, "utf8")).resolves.toBe(`${marker}${literal}`.repeat(2));
        });
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
    35_000,
  );

  test("kills a detached tool child on abort and removes the trial even on error", async () => {
    const scratch = await mkdtemp(path.join(await realpath(tmpdir()), "router-fixture-"));
    try {
      const { source, base, reference } = await sourceRepo(scratch);
      const controller = new AbortController();
      const spec = { ...task(base, reference), setup: [] };
      let parent = "";
      const work = inTrial(
        source,
        AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
        async (trial) => {
          await prepare(source, base, spec, trial);
          parent = path.dirname(trial.root);
          const script = `
          const child = require('node:child_process').spawn(process.execPath,
            ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: ['ignore', 1, 2] });
          child.once('spawn', () => process.stdout.write('ready\\n'));
          setInterval(() => {}, 1000);
        `;
          return invoke([process.execPath, "-e", script], {
            cwd: trial.root,
            env: trial.env,
            signal: trial.signal,
            output: () => {
              controller.abort(new Error("stop fixture"));
            },
          });
        },
      );
      await expect(work).rejects.toThrow("stop fixture");
      expect(parent).not.toBe("");
      await expect(realpath(parent)).rejects.toHaveProperty("code", "ENOENT");
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }, 35_000);
});
