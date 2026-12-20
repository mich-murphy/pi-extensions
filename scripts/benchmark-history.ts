import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { argv, stdout } from "node:process";
import { Effect, Schema } from "effect";
import { readManifest } from "../test-support/pi-manifest.ts";
import { grade, report, schedule } from "./history-study.ts";
import { runTrial } from "./history-trial.ts";

function packageSources(packages: ReadonlyArray<string>) {
  const paths = execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-per-directory=.gitignore",
      "--with-tree=HEAD",
      "-z",
      "--",
      ...packages,
    ],
    { encoding: "utf8" },
  );
  return paths
    .split("\0")
    .filter(
      (file) =>
        file.endsWith(".ts") &&
        !file
          .split("/")
          .some((part) => part.startsWith(".") || part === "test" || part === "node_modules"),
    )
    .toSorted();
}

function fingerprint(model: string) {
  const root = realpathSync(".");
  const packages = ["packages/pi-search"];
  const shared = ["packages/shared/on-off-command.ts"];
  if (model.startsWith("claude/")) {
    packages.push("packages/pi-claude");
    shared.push("packages/shared/usage-limit.ts", "packages/shared/errno.ts");
  }
  const files = [
    "package-lock.json",
    "packages/pi-search/docs/benchmark.md",
    "packages/pi-search/docs/defaults.md",
    "test-support/pi-manifest.ts",
    ...packages.map((directory) => `${directory}/package.json`),
    ...shared,
    ...packageSources(packages),
    "scripts/history-trial.ts",
    "scripts/benchmark-history.ts",
    "scripts/history-study.ts",
    "scripts/history-cases.ts",
  ];
  return Object.fromEntries(
    files.map((file) => {
      if (realpathSync(file) !== resolve(root, file) || !lstatSync(file).isFile()) {
        throw new Error(`Not a canonical regular study input: ${file}`);
      }
      return [file, createHash("sha256").update(readFileSync(file)).digest("hex")];
    }),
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
    files: fingerprint(model),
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
  if (JSON.stringify(manifest.files) !== JSON.stringify(fingerprint(model))) {
    throw new Error("Study inputs changed during execution");
  }
  record(report(stage, rows));
}

await main();
