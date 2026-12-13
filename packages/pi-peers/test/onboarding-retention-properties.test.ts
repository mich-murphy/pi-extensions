import { lstat, mkdir, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { mkdtempSocket } from "../../../test-support/socket-temp-dir";
import { pruneSupersededInstalls } from "../onboarding/installs.js";
import { pruneStartupLogs } from "../onboarding/managed.js";

const INSTALL_GRACE_MS = 60 * 60 * 1000;
const UNFINISHED = ["pending.json", "prepared.json", "repair.json", "reset.json"] as const;
const STARTUP_LOGS_KEPT = 20;
const STARTUP_LOG_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const now = Date.UTC(2026, 10, 30);
const cases = 200;
const hexName = (serial: number) => serial.toString(16).padStart(24, "0");
const records = ["unrecorded", "caller", "installed.json", "setup.json"] as const;
const layouts = ["direct", "external", "drifted", "other directory", "other file"] as const;
const ledgers = ["finished", ...UNFINISHED] as const;

async function withDirectory(run: (directory: string) => Promise<void>) {
  const directory = await mkdtempSocket("peers-retention-");
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function setAge(path: string, age: number) {
  const when = new Date(now - age);
  await utimes(path, when, when);
  const stat = await lstat(path);
  return now - stat.mtimeMs;
}

function drawInstall(tc: TestCase) {
  const serial = hexName(tc.draw(integers({ minValue: 0, maxValue: 65_535 })));
  const prefix = tc.draw(booleans()) ? "repair-install" : "install";
  const layout = tc.draw(sampledFrom(layouts));
  const record = tc.draw(sampledFrom(records));
  const ledger: (typeof ledgers)[number] = tc.draw(booleans())
    ? "finished"
    : tc.draw(sampledFrom(UNFINISHED));
  const offset = tc.draw(sampledFrom([-1, 0, 1, 60_000]));
  const name = `${prefix}-${serial}${layout === "other directory" ? ".previous" : ""}`;
  tc.note(`${name}; ${layout}; ${record}; ${ledger}; grace offset ${String(offset)}`);
  return { name, layout, record, ledger, offset };
}

type Install = ReturnType<typeof drawInstall>;

async function saveRecord(directory: string, record: Install["record"], executable: string) {
  const hash = "a".repeat(64);
  switch (record) {
    case "installed.json": {
      await writeFile(join(directory, record), JSON.stringify({ executable, sha256: hash }));
      break;
    }
    case "setup.json": {
      await writeFile(
        join(directory, record),
        JSON.stringify({
          version: 1,
          executable,
          executableSha256: hash,
          adapterSha256: hash,
          gatewaySha256: hash,
          gatewayPath: join(directory, "gateway.json"),
          socketPath: join(directory, "s"),
        }),
      );
      break;
    }
    case "caller":
    case "unrecorded": {
      break;
    }
  }
}

async function makeInstall(directory: string, input: Install) {
  const folder = join(directory, input.name);
  const attempt = join(folder, "attempt");
  const external = join(directory, "external-program");
  const executable = input.layout === "direct" ? join(attempt, "pi-gateway") : external;
  if (input.layout === "other file") {
    await writeFile(folder, "other file");
  } else {
    await mkdir(attempt, { recursive: true });
    const marked = input.layout === "drifted" ? `${external}-previous` : executable;
    await writeFile(join(attempt, "installed.json"), JSON.stringify({ executable: marked }));
  }
  await saveRecord(directory, input.record, executable);
  if (input.ledger !== "finished") {
    await writeFile(join(directory, input.ledger), "{}");
    const sibling = join(directory, `install-${hexName(65_536)}`);
    await mkdir(sibling);
    await setAge(sibling, INSTALL_GRACE_MS * 2);
  }
  const age = await setAge(folder, INSTALL_GRACE_MS + input.offset);
  return { age, caller: input.record === "caller" ? [executable] : [] };
}

const installReach = [
  ...records,
  ...ledgers,
  ...layouts,
  "young edge",
  "old edge",
  "recorded external",
  "drift removed",
] as const;
type InstallHit = (label: (typeof installReach)[number]) => void;

function hasExternalRecord(input: Install) {
  return (
    input.layout === "external" && input.record !== "unrecorded" && input.ledger === "finished"
  );
}

function markInstall(hit: InstallHit, input: Install, old: boolean, removed: boolean) {
  hit(input.record);
  hit(input.ledger);
  hit(input.layout);
  if (input.offset === (old ? 1 : -1)) {
    hit(old ? "old edge" : "young edge");
  }
  if (old && hasExternalRecord(input)) {
    hit("recorded external");
  }
  if (input.layout === "drifted" && removed) {
    hit("drift removed");
  }
}

async function installCase(directory: string, tc: TestCase, hit: InstallHit) {
  const input = drawInstall(tc);
  const { age, caller } = await makeInstall(directory, input);
  tc.note(`actual age ${String(age)} ms`);
  const managedName = input.layout !== "other directory" && input.layout !== "other file";
  const recorded = input.record !== "unrecorded" && input.layout !== "drifted";
  const old = age >= INSTALL_GRACE_MS;
  const remove = managedName && !recorded && input.ledger === "finished" && old;
  const before = await readdir(directory);
  const expected = before.filter((name) => !remove || name !== input.name).toSorted();
  markInstall(hit, input, old, remove);
  return { caller, remove, expected };
}

async function writeLogs(directory: string, count: number, cutoff: number, spaced: boolean) {
  return Promise.all(
    Array.from({ length: count }, async (_, index) => {
      const name = `startup-${hexName(index)}.log`;
      const path = join(directory, name);
      await writeFile(path, "{}\n");
      const age = await setAge(
        path,
        STARTUP_LOG_MAX_AGE_MS + (index - cutoff) * (spaced ? 60_000 : 1),
      );
      return { name, age };
    }),
  );
}

const logReach = [
  "newest past age limit",
  "count and age limits",
  "age limit only",
  "count limit only",
] as const;

function expectedLogs(logs: Awaited<ReturnType<typeof writeLogs>>) {
  const byAge = logs.toSorted((a, b) => a.age - b.age);
  const slots = STARTUP_LOGS_KEPT - 1;
  const kept = byAge
    .slice(0, slots)
    .filter(({ age }, index) => index === 0 || age <= STARTUP_LOG_MAX_AGE_MS);
  return kept.map(({ name }) => name).toSorted();
}

function markLogs(hit: (label: (typeof logReach)[number]) => void, count: number, cutoff: number) {
  if (cutoff < 0) {
    hit("newest past age limit");
  }
  const byCount = count >= STARTUP_LOGS_KEPT;
  const byAge = cutoff < count - 1;
  if (byCount && byAge) {
    hit("count and age limits");
  }
  if (!byCount && byAge) {
    hit("age limit only");
  }
  if (byCount && !byAge) {
    hit("count limit only");
  }
}

describe("launch cleanup", () => {
  test(
    "cleanup preserves recorded, young, unrelated and unfinished install directories",
    async () => {
      await reachRun(propertySettings(cases), installReach, async (tc, hit) =>
        withDirectory(async (directory) => {
          const { caller, remove, expected } = await installCase(directory, tc, hit);
          await expect(pruneSupersededInstalls(directory, caller, now)).resolves.toBe(
            Number(remove),
          );
          const after = await readdir(directory);
          expect(after.toSorted()).toStrictEqual(expected);
        }),
      );
    },
    propertyTimeout(5000, cases),
  );

  test(
    "startup log cleanup combines count and age limits without removing the newest log",
    async () => {
      await reachRun(propertySettings(cases), logReach, async (tc, hit) => {
        const count = tc.draw(sampledFrom([2, STARTUP_LOGS_KEPT - 1, STARTUP_LOGS_KEPT + 1]));
        const cutoff = tc.draw(sampledFrom([-1, 0, count - 2, count]));
        const spaced = tc.draw(booleans());
        tc.note(
          `${String(count)} logs; age boundary at ${String(cutoff)}; spaced ${String(spaced)}`,
        );
        await withDirectory(async (directory) => {
          const logs = await writeLogs(directory, count, cutoff, spaced);
          const expected = expectedLogs(logs);
          await expect(pruneStartupLogs(directory, now)).resolves.toBe(count - expected.length);
          const after = await readdir(directory);
          expect(after.toSorted()).toStrictEqual(expected);
        });
        markLogs(hit, count, cutoff);
      });
    },
    propertyTimeout(5000, cases),
  );
});
