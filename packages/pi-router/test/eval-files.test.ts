import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { openResult } from "../evals/result-file.ts";
import { EvalResult } from "../evals/result.ts";
import type { TrialResult } from "../evals/result.ts";
import { checkout, loadTaskSets } from "../evals/task-set.ts";
import { EvalTask } from "../evals/task.ts";

const decodeTask = Schema.decodeUnknownSync(EvalTask);
const decodeResult = Schema.decodeUnknownSync(Schema.fromJsonString(EvalResult));
const task = {
  id: "web-pr-15",
  pr: 15,
  repo: "sample/internal",
  area: "packages/web",
  size: "small",
  base: "a".repeat(40),
  reference: "b".repeat(40),
  prompt: "Change the behavior",
  tests: ["test/any file.bats", "verify.rb"],
  command: ["test-tool", "a b", "$(false)"],
  setup: [["bun", "install"]],
};
const metadata = {
  model: "provider/model",
  thinking: null,
  runs: 2,
  piVersion: "1.8.0",
  runnerCommit: "a".repeat(40),
  taskSetHash: "b".repeat(64),
};
const trial: TrialResult = {
  task: task.id,
  run: 1,
  outcome: "pass",
  seconds: 1,
  models: ["provider/model"],
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
};

describe("task files", () => {
  test("decodes cross-repo tasks, arbitrary test names and literal argv", () => {
    expect(decodeTask(task)).toStrictEqual(task);
    expect(decodeTask({ ...task, id: "pr-15", setup: [] }).id).toBe("pr-15");
    const wrapped = { ...task, shell: ["nix", "develop", ".", "--command"] };
    expect(decodeTask(wrapped)).toStrictEqual(wrapped);
  });

  test.each([
    { pr: 16 },
    { id: "PR-15" },
    { repo: "https://example.org/repo" },
    { tests: [] },
    { tests: ["/absolute"] },
    { tests: ["a/../b"] },
    { tests: [".git/config"] },
    { tests: ["dupe", "dupe"] },
    { command: "test-tool" },
    { command: [] },
    { setup: [[]] },
    { shell: "nix develop" },
    { shell: [] },
    { shell: [""] },
    { shell: ["nix", "a\0b"] },
  ])("rejects invalid schema fields %j", (patch) => {
    expect(() => decodeTask({ ...task, ...patch })).toThrow(/\S/u);
  });

  test("separates private task hashes and skips an unresolved repo", async () => {
    const agent = await mkdtemp(path.join(tmpdir(), "router-agent-"));
    try {
      const directory = path.join(agent, "pi-router/evals");
      await mkdir(directory, { recursive: true });
      const bytes = `${JSON.stringify(task)}\n${JSON.stringify({ ...task, id: "missing-pr-15", repo: "another/missing" })}\n`;
      await writeFile(path.join(directory, "tasks.jsonl"), bytes);
      await writeFile(
        path.join(agent, "pi-router/repos.json"),
        JSON.stringify({ [task.repo]: checkout }),
      );
      const sets = await loadTaskSets(["pr-323", task.id, "missing-pr-15"], agent);
      expect(
        sets.map(({ privateFile, tasks }) => [privateFile, tasks.map(({ id }) => id)]),
      ).toStrictEqual([
        [false, ["pr-323"]],
        [true, [task.id]],
      ]);
      expect(sets[1]?.hash).toBe(createHash("sha256").update(bytes).digest("hex"));
      await writeFile(
        path.join(directory, "tasks.jsonl"),
        `${JSON.stringify({ ...task, id: "pr-323", pr: 323 })}\n`,
      );
      await expect(loadTaskSets([], agent)).rejects.toThrow("Duplicate task ID");
    } finally {
      await rm(agent, { recursive: true, force: true });
    }
  });
});

describe("eval checkpoints", () => {
  test("writes both concurrent completions and resumes across UTC dates", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "router-results-")));
    try {
      const first = await openResult(root, metadata);
      const secondTrial = { ...trial, run: 2, outcome: "error" } as const;
      await Promise.all([first.save(trial), first.save(secondTrial)]);
      const saved = decodeResult(await readFile(first.file, "utf8"));
      expect(saved.trials).toStrictEqual([trial, secondTrial]);
      expect(saved.summary).toMatchObject({
        overallPassRate: 1,
        errors: [{ task: task.id, run: 2 }],
      });
      expect(() => decodeResult(JSON.stringify({ ...saved, version: 2 }))).toThrow(/\S/u);
      await expect(openResult(root, { ...metadata, thinking: "high" })).rejects.toThrow(
        "different settings",
      );
      const yesterday = path.join(path.dirname(first.file), "2000-01-01-provider-model.json");
      await rename(first.file, yesterday);
      const resumed = await openResult(root, metadata);
      expect(resumed.file).toBe(yesterday);
      expect(resumed.trials).toStrictEqual(saved.trials);
      const changed = await openResult(root, { ...metadata, taskSetHash: "c".repeat(64) });
      expect(changed.trials).toStrictEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("starts a separate checkpoint for a new Pi version even on the same UTC date", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "router-results-"));
    try {
      const previous = await openResult(root, metadata);
      await previous.save(trial);
      const legacy = previous.file.replace("-pi@1.8.0", "");
      await rename(previous.file, legacy);
      const updated = { ...metadata, agent: "pi", piVersion: "1.9.0" } as const;
      const next = await openResult(root, updated);
      expect(next.file).not.toBe(legacy);
      expect(next.trials).toStrictEqual([]);
      await next.save({ ...trial, run: 2 });
      await expect(openResult(root, updated)).resolves.toMatchObject({
        file: next.file,
        trials: [{ ...trial, run: 2 }],
      });
      await expect(openResult(root, metadata)).resolves.toMatchObject({
        file: legacy,
        trials: [trial],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("resumes a legacy checkpoint without phase or reason and saves a diagnosed timeout", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "router-results-"));
    try {
      const { file } = await openResult(root, metadata);
      const legacy = {
        ...metadata,
        version: 1,
        createdAt: "2000-01-01T00:00:00.000Z",
        trials: [{ ...trial, outcome: "error" }],
        summary: { tasks: {}, overallPassRate: null, errors: [{ task: task.id, run: 1 }] },
      };
      await writeFile(file, JSON.stringify(legacy));
      const resumed = await openResult(root, { ...metadata, agent: "pi" });
      expect(resumed.trials).toStrictEqual(legacy.trials);
      const timeout = {
        ...trial,
        run: 2,
        outcome: "timeout",
        phase: "grade",
        reason: "grade phase ran out of time",
      } as const;
      await resumed.save(timeout);
      expect(decodeResult(await readFile(file, "utf8")).trials).toStrictEqual([
        ...legacy.trials,
        timeout,
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps agy metadata and web counts in a separate checkpoint", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "router-results-"));
    try {
      const { piVersion: _, ...rest } = metadata;
      const agy = {
        ...rest,
        agent: "agy",
        model: "agy/neon-medium",
        agyVersion: "1.5.25",
      } as const;
      const result = await openResult(root, agy);
      expect(path.basename(result.file)).toMatch(/-agy-neon-medium\.json$/u);
      const recorded = { ...trial, models: [agy.model], webCalls: 2 };
      await result.save(recorded);
      expect(decodeResult(await readFile(result.file, "utf8"))).toMatchObject({
        agent: "agy",
        agyVersion: "1.5.25",
        summary: { trialsWithWebCalls: 1 },
        trials: [recorded],
      });
      await expect(openResult(root, agy)).resolves.toMatchObject({ trials: [recorded] });
      const pi = await openResult(root, { ...metadata, model: agy.model });
      expect(pi.file).not.toBe(result.file);
      expect(pi.trials).toStrictEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("replaces a re-queued checkpoint row without counting its previous outcome or retries", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "router-results-"));
    try {
      const first = await openResult(root, metadata);
      await first.save({ ...trial, outcome: "error", infra: true, attempts: 3, retries: 7 });
      const resumed = await openResult(root, metadata);
      const replacement = { ...trial, attempts: 2, retries: 1 };
      const other = { ...trial, run: 2 };
      await Promise.all([resumed.save(replacement), resumed.save(other)]);
      const saved = decodeResult(await readFile(resumed.file, "utf8"));
      expect(saved.trials).toStrictEqual([replacement, other]);
      expect(saved.summary).toMatchObject({ errors: [], infraErrors: 0, retries: 1 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("refuses a private output directory redirected into the public checkout", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "router-results-"));
    try {
      await symlink(checkout, path.join(root, "results"));
      await expect(openResult(root, metadata)).rejects.toThrow("Results must stay outside");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
