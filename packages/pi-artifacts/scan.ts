import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { Schema } from "effect";
import type { Exec, SnapshotFile } from "./snapshot.ts";

const TIMEOUT_MS = 180_000;
const SECRETS_FOUND = 3;
const RUNNERS = [
  { command: "gitleaks", args: [] },
  {
    command: "nix",
    args: [
      "--extra-experimental-features",
      "nix-command flakes",
      "shell",
      "nixpkgs#gitleaks",
      "-c",
      "gitleaks",
    ],
  },
];

export type Finding = {
  readonly path: string;
  readonly line: number;
  readonly rule: string;
};

const decodeReport = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ RuleID: Schema.String, File: Schema.String, StartLine: Schema.Number }),
    ),
  ),
);

async function writeCopies(
  files: ReadonlyArray<SnapshotFile>,
  directory: string,
): Promise<ReadonlyMap<string, string>> {
  const copies = files.flatMap(({ bytes, path }, index) =>
    [join(directory, "named", path), join(directory, "plain", `${index}.txt`)].map((copy) => ({
      bytes,
      copy,
      path,
    })),
  );
  await Promise.all(
    copies.map(async ({ bytes, copy }) => {
      await mkdir(dirname(copy), { recursive: true });
      await writeFile(copy, bytes, { mode: 0o600, flag: "wx" });
    }),
  );

  return new Map(copies.map(({ copy, path }) => [copy, path]));
}

async function findRunner(exec: Exec) {
  const versions = await Promise.all(
    RUNNERS.map(async ({ command }) =>
      exec(command, [command === "nix" ? "--version" : "version"], { timeout: TIMEOUT_MS }),
    ),
  );
  const runner = RUNNERS.find((_runner, index) => versions[index]?.code === 0);

  if (runner === undefined) {
    throw new Error("Pi checks for secrets with Gitleaks before publishing. Install it or Nix.");
  }

  return runner;
}

export async function findSecrets(
  files: ReadonlyArray<SnapshotFile>,
  exec: Exec,
  signal?: AbortSignal,
): Promise<ReadonlyArray<Finding>> {
  const runner = await findRunner(exec);
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pi-artifacts-scan-")));
  const copy = join(directory, "files");
  const report = join(directory, "report.json");

  try {
    await mkdir(copy);
    const paths = await writeCopies(files, copy);
    const { code, killed, stderr } = await exec(
      runner.command,
      [
        ...runner.args,
        "dir",
        copy,
        "--redact",
        "--no-banner",
        "--log-level=error",
        "--ignore-gitleaks-allow",
        `--gitleaks-ignore-path=${directory}`,
        `--exit-code=${SECRETS_FOUND}`,
        "--report-format=json",
        `--report-path=${report}`,
      ],
      { cwd: directory, timeout: TIMEOUT_MS, ...(signal === undefined ? null : { signal }) },
    );

    if (killed || (code !== 0 && code !== SECRETS_FOUND)) {
      throw new Error(`Gitleaks could not check for secrets. ${stderr.trim().slice(0, 300)}`);
    }

    const findings = decodeReport(await readFile(report, "utf8"));

    if (code === SECRETS_FOUND && findings.length === 0) {
      throw new Error("Gitleaks found secrets but didn't say where.");
    }

    const unique = new Map(
      findings.map(({ File, RuleID, StartLine }) => {
        const path = paths.get(File) ?? relative(copy, File);

        return [`${RuleID}:${StartLine}:${path}`, { path, line: StartLine, rule: RuleID }];
      }),
    );

    return [...unique.values()];
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
