import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { readManaged, setupPaths } from "../onboarding/backend.js";
import { digest } from "../onboarding/files.js";
import type { ManagedSetup } from "../onboarding/managed.js";
import { replaceOwned } from "../onboarding/owned-file.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const read = (path: string) => readFileSync(path, "utf8");

function savedSetup(agent: string, serial: number) {
  const paths = setupPaths(agent);
  const executable = join(paths.directory, "gateway-program");
  const executableBytes = "Synthetic gateway bytes\n";
  const socket = join(agent, "s");
  const before = localPlan(defaultChoices(`host-${serial}`), socket).adapter;
  const after = { ...before, label: `new-${serial}` };
  const record: ManagedSetup = {
    version: 1,
    executable,
    executableSha256: digest(executableBytes),
    adapterSha256: digest(json(before)),
    gatewaySha256: digest("Unused gateway config"),
    gatewayPath: paths.gateway,
    socketPath: socket,
  };
  mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
  writeFileSync(executable, executableBytes, { mode: 0o700 });
  writeFileSync(paths.adapter, json(before), { mode: 0o600 });
  writeFileSync(paths.metadata, json(record), { mode: 0o600 });
  return { paths, before, after, record, agent };
}

type SavedSetup = ReturnType<typeof savedSetup>;
const outcomes = [
  "committed choice",
  "external choice",
  "missing choice",
  "partial choice",
] as const;
type Outcome = (typeof outcomes)[number];

async function assertRecoverableChoice(fixture: SavedSetup, committed: boolean) {
  const { agent, paths, record, before, after } = fixture;
  const next = { ...record, adapterSha256: digest(json(after)) };
  if (committed) {
    await replaceOwned(paths.adapter, record.adapterSha256, json(after));
    writeFileSync(paths.metadata, json(next));
    await expect(readManaged(agent, after)).resolves.toStrictEqual(next);
  } else {
    writeFileSync(paths.adapter, json(after));
    await expect(readManaged(agent, after)).rejects.toThrow("no longer matches the setup record");
    expect(read(paths.metadata)).toBe(json(record));
  }
  const files = readdirSync(agent).toSorted();
  await expect(replaceOwned(paths.adapter, record.adapterSha256, json(before))).rejects.toThrow(
    "saved settings changed",
  );
  expect(read(paths.adapter)).toBe(json(after));
  expect(readdirSync(agent).toSorted()).toStrictEqual(files);
}

async function assertExternalChoice(fixture: SavedSetup, present: boolean) {
  const { agent, paths, record, after } = fixture;
  if (present) {
    writeFileSync(paths.adapter, json(after));
  } else {
    rmSync(paths.adapter);
  }
  const files = readdirSync(agent).toSorted();
  await expect(replaceOwned(paths.adapter, record.adapterSha256, json(after))).rejects.toThrow(
    "saved settings changed",
  );
  expect(read(paths.metadata)).toBe(json(record));
  expect(readdirSync(agent).toSorted()).toStrictEqual(files);
  if (present) {
    expect(read(paths.adapter)).toBe(json(after));
  }
}

async function assertOwnedChoice(agent: string, tc: TestCase, hit: (label: Outcome) => void) {
  const outcome = tc.draw(
    sampledFrom([...outcomes, ...outcomes.slice(1), ...outcomes.slice(1), ...outcomes.slice(1)]),
  );
  const serial = tc.draw(integers({ minValue: 0, maxValue: 100_000 }));
  tc.note(`${outcome}; saved choice ${String(serial)}`);
  try {
    const fixture = savedSetup(agent, serial);
    if (outcome === "partial choice" || outcome === "committed choice") {
      await assertRecoverableChoice(fixture, outcome === "committed choice");
    } else {
      await assertExternalChoice(fixture, outcome === "external choice");
    }
    hit(outcome);
  } finally {
    rmSync(agent, { recursive: true, force: true });
  }
}

describe("owned setup files", () => {
  test(
    "an owned file can be updated only from the reviewed bytes, and partial choices are not managed",
    async () => {
      const root = mkdtempSync(join(realpathSync(tmpdir()), "peers-owned-"));
      vi.stubEnv("HOME", root);
      try {
        const agent = join(root, "agent");
        await reachRun(propertySettings(80), outcomes, async (tc, hit) =>
          assertOwnedChoice(agent, tc, hit),
        );
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
      }
    },
    propertyTimeout(5000, 80),
  );
});
