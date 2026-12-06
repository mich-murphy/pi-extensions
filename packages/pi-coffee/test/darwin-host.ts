import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { readLines } from "./fixtures/lines";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const decodeRow = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      id: Schema.optional(Schema.String),
      title: Schema.optional(Schema.String),
      success: Schema.optional(Schema.Boolean),
      error: Schema.optional(Schema.String),
      data: Schema.optional(Schema.Unknown),
      result: Schema.optional(Schema.Unknown),
      notes: Schema.optional(Schema.Unknown),
    }),
  ),
);

type Row = ReturnType<typeof decodeRow>;

async function waitFor<T>(read: () => T | undefined, description: string): Promise<T> {
  const deadline = Date.now() + 2500;
  for (let attempt = 0; attempt < 100 && Date.now() < deadline; attempt += 1) {
    const value = read();
    if (value !== undefined) {
      return value;
    }
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function query(path: string, args: Array<string>) {
  const result = spawnSync(path, args, { encoding: "utf8", timeout: 500 });
  if (result.error !== undefined) {
    throw result.error;
  }
  return result;
}

export function commandLine(pid: number): string {
  return query("/bin/ps", ["-ww", "-p", String(pid), "-o", "command="]).stdout.trim();
}

function assertions(pid: number): Array<string> {
  const { status, stdout, stderr } = query("/usr/bin/pmset", ["-g", "assertions"]);
  assert.equal(status, 0, stderr);
  const owner = `pid ${pid}(caffeinate):`;
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith(owner));
}

export function onAC(): boolean {
  const { status, stdout, stderr } = query("/usr/bin/pmset", ["-g", "batt"]);
  assert.equal(status, 0, stderr);
  return stdout.startsWith("Now drawing from 'AC Power'");
}

function alive(pid: number): boolean {
  return commandLine(pid).startsWith("/usr/bin/caffeinate");
}

export async function waitForRelease(pid: number): Promise<void> {
  await waitFor(
    () => (!alive(pid) && assertions(pid).length === 0 ? true : undefined),
    `PID ${pid} and its assertions to disappear`,
  );
}

export async function waitForHold(pid: number): Promise<Array<string>> {
  return waitFor(() => {
    const owned = assertions(pid);
    return owned.some((line) => line.includes("PreventUserIdleSystemSleep")) ? owned : undefined;
  }, `idle assertion of PID ${pid}`);
}

export type HostSettings = {
  packages?: ReadonlyArray<string>;
  cacheWarming?: "off";
  compaction?: { enabled: boolean; reserveTokens: number; keepRecentTokens: number };
  retry?: { enabled: boolean; maxRetries: number; baseDelayMs: number };
};

function launch(root: string, args: ReadonlyArray<string>, settings: HostSettings) {
  const home = join(root, "home");
  const agent = join(root, "agent");
  const cwd = join(root, "cwd");
  const tmp = join(root, "tmp");
  for (const dir of [home, agent, cwd, tmp]) {
    mkdirSync(dir);
  }
  const record = join(root, "pids");
  writeFileSync(record, "");
  writeFileSync(join(agent, "settings.json"), JSON.stringify(settings));
  const child = spawn(process.execPath, args, {
    cwd,
    env: {
      HOME: home,
      PI_CODING_AGENT_DIR: agent,
      TMPDIR: tmp,
      COFFEE_CHILDREN: record,
      NODE_DISABLE_COMPILE_CACHE: "1",
      PI_OFFLINE: "1",
      PI_SKIP_VERSION_CHECK: "1",
      PI_TELEMETRY: "0",
    },
    stdio: "pipe",
  });
  const pids = () => readFileSync(record, "utf8").trim().split("\n").filter(Boolean).map(Number);
  return { child, pids };
}

function transcript(child: ReturnType<typeof launch>["child"]) {
  const rows: Array<Row> = [];
  let diagnostics = "";
  child.on("error", (error) => {
    diagnostics += error.message;
  });
  child.stdin.on("error", (error) => {
    diagnostics += error.message;
  });
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    diagnostics += text;
  });
  readLines(child.stdout, (line) => {
    try {
      rows.push(decodeRow(line));
    } catch {
      diagnostics += `Invalid wire line: ${line}\n`;
    }
  });
  return { rows, diagnostics: () => diagnostics };
}

function host(root: string, args: ReadonlyArray<string>, settings: HostSettings) {
  const { child, pids } = launch(root, args, settings);
  const log = transcript(child);
  const wait = async (match: (row: Row) => boolean, description: string) => {
    try {
      return await waitFor(() => log.rows.find(match), description);
    } catch (error) {
      throw new Error(`${description}: ${log.diagnostics()}\n${JSON.stringify(log.rows)}`, {
        cause: error,
      });
    }
  };
  return {
    child,
    pids,
    rows: log.rows,
    wait,
    send: (line: string) => child.stdin.write(`${line}\n`),
    kill: async () => {
      child.kill("SIGKILL");
      return waitFor(() => child.signalCode ?? child.exitCode ?? undefined, "host exit");
    },
  };
}

export type Host = ReturnType<typeof host>;

async function cleanChildren(pids: ReadonlyArray<number>): Promise<void> {
  for (const pid of pids.filter((candidate) => alive(candidate))) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if (alive(pid)) {
        throw error;
      }
    }
  }
  await Promise.all(pids.map(async (pid) => waitForRelease(pid)));
}

export async function withHost<T>(
  args: ReadonlyArray<string>,
  settings: HostSettings,
  body: (client: Host) => Promise<T>,
): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "coffee-test-"));
  try {
    const client = host(root, args, settings);
    try {
      return await body(client);
    } finally {
      try {
        await client.kill();
      } finally {
        await cleanChildren(client.pids());
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function fromRepo(path: string): string {
  return join(REPO, path);
}
