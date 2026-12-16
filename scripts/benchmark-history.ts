import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { argv, stdout } from "node:process";
import { Effect, Schema } from "effect";
import { readManifest } from "../test-support/pi-manifest.ts";
import { grade, report, schedule } from "./history-study.ts";
import { runTrial } from "./history-trial.ts";

function fingerprint() {
  const files = [
    "package-lock.json",
    "packages/pi-search/docs/benchmark.md",
    "packages/pi-search/docs/defaults.md",
    "packages/pi-search/index.ts",
    "packages/pi-search/history.ts",
    "packages/pi-search/search.ts",
    "scripts/history-trial.ts",
    "scripts/benchmark-history.ts",
    "scripts/history-study.ts",
    "scripts/history-cases.ts",
  ];
  return Object.fromEntries(
    files.map((file) => [file, createHash("sha256").update(readFileSync(file)).digest("hex")]),
  );
}

function record(value: unknown) {
  stdout.write(`${JSON.stringify(value)}\n`);
}

function argumentsForStudy() {
  const args = argv.slice(2);
  const valid = Schema.is(
    Schema.Tuple([
      Schema.Literals(["pilot", "development", "holdout", "release", "confirmation"]),
      Schema.Literals(["openai/gpt-6.2-sol", "claude/claude-5.5-opus"]),
    ]),
  );
  if (!valid(args)) {
    throw new Error(
      "Expected: <pilot|development|holdout|release|confirmation> <openai/gpt-6.2-sol|claude/claude-5.5-opus>",
    );
  }
  const [stage, model] = args;
  return { stage, model };
}

async function main() {
  const { stage, model } = argumentsForStudy();
  const plan = schedule(stage);
  const manifest = {
    revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    pi: readManifest("node_modules/@earendil-works/pi-coding-agent/package.json").version,
    node: process.version,
    files: fingerprint(),
    stage,
    model,
    effort: "medium",
    assignments: plan.map(({ id, repeat, request }) => [id, repeat, request.search]),
  };
  record(manifest);
  const rows = await Effect.runPromise(
    Effect.forEach(plan, ({ id, repeat, recall, expected, request }) =>
      Effect.promise(async () => {
        const key = { id, repeat, recall, search: request.search };
        try {
          const trial = await runTrial({ ...request, model });
          const verdict = grade(trial.answer, expected);
          record({ ...key, ...trial, verdict });
          return { ...key, verdict } as const;
        } catch (error) {
          record({ ...key, incomplete: true });
          throw error;
        }
      }),
    ),
  );
  if (JSON.stringify(manifest.files) !== JSON.stringify(fingerprint())) {
    throw new Error("Study inputs changed during execution");
  }
  record(report(stage, rows));
}

await main();
