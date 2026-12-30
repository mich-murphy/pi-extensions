import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { onTestFinished } from "vitest";
import { runCli } from "../../commands.ts";
import { readLedger } from "../../ledger.ts";
import { createClock } from "./rows.ts";

export async function captureCli(file: string, args: ReadonlyArray<string>) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(args, {
    ledger: file,
    out: (text) => {
      stdout += text;
    },
    err: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

export type TemporaryLedger = Awaited<ReturnType<typeof createLedger>>;

export async function createLedger() {
  const dir = await mkdtemp(join(tmpdir(), "pi-feedback-"));
  onTestFinished(async () => rm(dir, { recursive: true, force: true }));
  const agentDir = join(dir, "agent");
  const file = join(agentDir, "harness-feedback", "ledger.jsonl");
  const writeRaw = async (data: string | Uint8Array): Promise<void> => {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, data, { mode: 0o600 });
  };
  const readRaw = async () => readFile(file, "utf8");
  return {
    clock: createClock(),
    dir,
    agentDir,
    file,
    writeRaw,
    readRaw,
    writeRows: async (rows: ReadonlyArray<unknown>) =>
      writeRaw(rows.map((row) => `${JSON.stringify(row)}\n`).join("")),
    readLines: async () => {
      const raw = await readRaw();
      return raw.split("\n");
    },
    read: async () => readLedger(file),
    cli: async (args: ReadonlyArray<string>) => captureCli(file, args),
  };
}
