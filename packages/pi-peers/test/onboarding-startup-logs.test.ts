import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  pruneStartupLogs,
  STARTUP_LOG_MAX_AGE_MS,
  STARTUP_LOGS_KEPT,
} from "../onboarding/managed.js";

const NOW = Date.UTC(2026, 10, 29, 12);
const MINUTE = 60_000;

function logName(index: number): string {
  return `startup-${index.toString(16).padStart(24, "0")}.log`;
}

async function writeLog(directory: string, name: string, ageMs: number): Promise<void> {
  const path = join(directory, name);
  await writeFile(path, "{}\n", { mode: 0o600 });
  const when = new Date(NOW - ageMs);
  await utimes(path, when, when);
}

describe("startup log retention", () => {
  let directory: string;
  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), "pl-")));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  test("keeps the newest logs, leaving room for the one about to be written", async () => {
    const total = STARTUP_LOGS_KEPT + 15;
    await Promise.all(
      Array.from({ length: total }, async (_, index) =>
        writeLog(directory, logName(index), index * MINUTE),
      ),
    );
    await expect(pruneStartupLogs(directory, NOW)).resolves.toBe(total - STARTUP_LOGS_KEPT + 1);
    const entries = await readdir(directory);
    expect(entries.toSorted()).toStrictEqual(
      Array.from({ length: STARTUP_LOGS_KEPT - 1 }, (_, index) => logName(index)).toSorted(),
    );
  });
  test("deletes logs older than the maximum age even when few remain", async () => {
    await writeLog(directory, logName(1), MINUTE);
    await writeLog(directory, logName(2), STARTUP_LOG_MAX_AGE_MS - MINUTE);
    await writeLog(directory, logName(3), STARTUP_LOG_MAX_AGE_MS + MINUTE);
    await expect(pruneStartupLogs(directory, NOW)).resolves.toBe(1);
    const remaining = await readdir(directory);
    expect(remaining.toSorted()).toStrictEqual([logName(1), logName(2)]);
  });
  test("never touches other files, links or folders, even when they look old", async () => {
    const old = STARTUP_LOG_MAX_AGE_MS * 2;
    await writeLog(directory, "gateway.json", old);
    await writeLog(directory, "startup-short.log", old);
    await writeLog(directory, "startup-cd24fc04d724156b577ce5d5.log.previous", old);
    await writeLog(directory, "target", old);
    await symlink(join(directory, "target"), join(directory, logName(7)));
    await mkdir(join(directory, logName(8)));
    await expect(pruneStartupLogs(directory, NOW)).resolves.toBe(0);
    await expect(readdir(directory)).resolves.toHaveLength(6);
  });
  test("keeps the newest log however old, since it holds the last gateway's output", async () => {
    await writeLog(directory, logName(1), STARTUP_LOG_MAX_AGE_MS * 3);
    await writeLog(directory, logName(2), STARTUP_LOG_MAX_AGE_MS * 4);
    await expect(pruneStartupLogs(directory, NOW)).resolves.toBe(1);
    await expect(readdir(directory)).resolves.toStrictEqual([logName(1)]);
  });
  test("a missing folder prunes nothing and does not throw", async () => {
    await expect(pruneStartupLogs(join(directory, "absent"), NOW)).resolves.toBe(0);
  });
});
