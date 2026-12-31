import assert from "node:assert/strict";
import { lstat, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import type { Run } from "./native-release-fixture.js";
import {
  expectCleanup,
  expectPrepareRefusal,
  expectRefusal,
  fingerprint,
  foreignText,
  installArgs,
  inventory,
  owned,
  ownedPaths,
  target,
} from "./native-release-fixture.js";
import { bounded, trackChildren } from "./onboarding/support.native.js";
import { sandbox } from "./support/sandbox.js";

const cli = fileURLToPath(new URL("../../../scripts/verify-gateway-nix.ts", import.meta.url));
const io = fileURLToPath(new URL("../../../scripts/verify-gateway-nix-io.ts", import.meta.url));
const repo = dirname(dirname(cli));
const watchdogMs = 30_000;
const cliTest = { timeout: 100_000 };

async function releaseSandbox() {
  const box = await sandbox();
  onTestFinished(async () => {
    await box.close();
    await expect(lstat(box.root)).rejects.toMatchObject({ code: "ENOENT" });
  });
  const children = trackChildren(box);
  const run = async (file: string, args: Array<string>, label: string) => {
    const child = children.spawn(file, args, {
      cwd: repo,
      env: {
        HOME: box.home,
        PI_CODING_AGENT_DIR: box.agentDir,
        TMPDIR: box.root,
        PATH: "/usr/bin:/bin",
        JITI_FS_CACHE: "false",
        LANG: "C",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const started = children.starts.at(-1);
    assert(started?.child === child && child.stdout && child.stderr);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      stdout += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr += text;
    });
    const exit = await bounded(started.exited, label, watchdogMs);
    return { ...exit, stdout, stderr };
  };
  const node = async (label: string, args: Array<string>) =>
    run(
      process.execPath,
      [
        "--no-warnings",
        "--permission",
        "--allow-worker",
        `--allow-fs-read=${repo}`,
        `--allow-fs-read=${box.root}`,
        `--allow-fs-write=${box.root}`,
        ...args,
      ],
      label,
    );
  const verify = async (command: string, runner: string, ...args: Array<string>) =>
    node(`${command} in ${runner}`, [
      "--import",
      "jiti/register",
      cli,
      command,
      "--runner-temp",
      runner,
      ...args,
    ]);
  const fifo = async (path: string) => {
    await expect(
      run("/usr/bin/mkfifo", ["-m", "600", path], `mkfifo ${path}`),
    ).resolves.toStrictEqual({ code: 0, signal: null, stdout: "", stderr: "" });
  };
  return { box, verify, fifo, node };
}

async function replaceWithFifo(path: string, fifo: (path: string) => Promise<void>) {
  await unlink(path);
  await fifo(path);
  await expect(fingerprint(path)).resolves.toMatchObject({ fifo: true, mode: 0o1_0000n | 0o600n });
}

async function inPairs(checks: ReadonlyArray<() => Promise<void>>) {
  for (let index = 0; index < checks.length; index += 2) {
    const results = await Promise.allSettled(
      checks.slice(index, index + 2).map(async (check) => check()),
    );
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map(({ reason }) =>
          reason instanceof Error ? reason : new Error("Non-error CLI failure", { cause: reason }),
        ),
        "A release CLI check failed",
      );
    }
  }
}

const fifoCases = [
  { field: "record", command: "cleanup", args: (run: Run) => ["--record", run.record] },
  { field: "extracted", command: "install-fixture", args: installArgs },
  { field: "fixture", command: "install-fixture", args: installArgs },
  { field: "marker", command: "cleanup", args: (run: Run) => ["--record", run.record] },
] as const;

describe("Nix release process boundary", () => {
  test(
    "refuses all four owned FIFO inputs without a writer and leaves each run untouched",
    cliTest,
    async () => {
      const { box, verify, fifo } = await releaseSandbox();
      await inPairs(
        fifoCases.map(({ field, command, args }) => async () => {
          const synthetic = "ghp_fixture_token";
          const run = await owned(join(box.root, `${field}-${synthetic}`));
          const path = run[field];
          await replaceWithFifo(path, fifo);
          const paths = ownedPaths(run);
          const before = await inventory(paths);
          const result = await verify(command, run.runner, ...args(run));
          expect(result.signal).toBeNull();
          expect(result.stderr.replaceAll(synthetic, "<token leaked>")).not.toContain(
            "<token leaked>",
          );
          expectRefusal(
            result,
            `Refusing owned read of untrusted, non-regular or large file ${path.replace(synthetic, "[redacted]")}`,
          );
          await expect(inventory(paths)).resolves.toStrictEqual(before);
        }),
      );
    },
  );

  test(
    "cleanup exits successfully and reports the removed root on stdout only",
    cliTest,
    async () => {
      const { box, verify } = await releaseSandbox();
      const run = await owned(join(box.root, "runner"));
      const before = await inventory([run.record, run.fixture, run.extracted]);
      const result = await verify("cleanup", run.runner, "--record", run.record);
      expect(result.signal).toBeNull();
      await expectCleanup(result, run, before);
    },
  );

  test(
    "prepare refuses a FIFO output without a reader and retains only the owner marker",
    cliTest,
    async () => {
      const { box, verify, fifo } = await releaseSandbox();
      assert(target !== undefined);
      const runner = join(box.root, "runner");
      const out = join(runner, "out");
      const foreign = join(runner, "foreign");
      await mkdir(runner, { mode: 0o700 });
      await writeFile(foreign, foreignText);
      await fifo(out);
      const paths = [out, foreign];
      const before = await inventory(paths);
      const oldNames = await readdir(runner);
      const result = await verify("prepare", runner, "--target", target, "--out", out);
      expect(result.signal).toBeNull();
      await expectPrepareRefusal(result, runner, out, oldNames);
      await expect(inventory(paths)).resolves.toStrictEqual(before);
    },
  );

  test(
    "never opens a FIFO that replaces the pathname of an already open writer",
    cliTest,
    async () => {
      const { box, fifo, node } = await releaseSandbox();
      const record = join(box.root, "record.json");
      const renamed = join(box.root, "own.json");
      const replacement = join(box.root, "replacement");
      await fifo(replacement);
      const before = await fingerprint(replacement);
      expect(before).toMatchObject({ fifo: true, mode: 0o1_0000n | 0o600n });
      const program = `
      import { rename } from "node:fs/promises";
      import { createJiti } from "jiti";
      const [io, record, renamed, replacement] = process.argv.slice(1);
      const { createRecord } = await createJiti(import.meta.url).import(io);
      const writer = await createRecord(record);
      try {
        await rename(record, renamed);
        await rename(replacement, record);
        await writer.write({ status: "acquired" });
      } catch (error) {
        process.stderr.write(error.message + "\\n");
        process.exitCode = 1;
      } finally {
        await writer.close();
      }
    `;
      const result = await node("record writer with FIFO replacement", [
        "--input-type=module",
        "--eval",
        program,
        io,
        record,
        renamed,
        replacement,
      ]);
      expect(result).toStrictEqual({
        code: 1,
        signal: null,
        stdout: "",
        stderr: `Record path ${record} was replaced; this run's record is not visible there\n`,
      });
      await expect(fingerprint(record)).resolves.toStrictEqual(before);
      await expect(readFile(renamed, "utf8")).resolves.toBe('{\n  "status": "acquired"\n}\n');
    },
  );
});
