import { lstat, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { applyLocal, setupPaths } from "../onboarding/backend.js";
import { createPrivate, digest } from "../onboarding/files.js";
import type { ManagedSetup } from "../onboarding/managed.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import { saveOwnedPlan } from "../onboarding/update.js";
import { nativeFixture } from "./onboarding-fixtures.js";

const metadataFields = [
  "version",
  "executable",
  "executableSha256",
  "adapterSha256",
  "gatewaySha256",
  "pairingSha256",
  "gatewayPath",
  "socketPath",
  "unknownField",
] as const;

type PairMutation = "replace" | "remove";

async function snapshot(agent: string) {
  const paths = setupPaths(agent);
  const entries = await readdir(paths.directory);
  const files = [paths.adapter, ...entries.map((name) => join(paths.directory, name))];

  const state = await Promise.all(
    files.map(async (path) => {
      const bytes = await readFile(path);
      const stat = await lstat(path, { bigint: true });

      return { path, bytes, mtimeNs: stat.mtimeNs, ino: stat.ino };
    }),
  );

  return { entries, state };
}

async function changePair(path: string, mutation: PairMutation) {
  if (mutation === "remove") {
    await rm(path);

    return;
  }

  await writeFile(path, '{"external":"changed public pairing"}');
}

function changedMetadata(
  previous: ManagedSetup,
  field: (typeof metadataFields)[number],
  root: string,
) {
  const replacement = {
    version: 2,
    executable: join(root, "external-bin"),
    executableSha256: "0".repeat(64),
    adapterSha256: "0".repeat(64),
    gatewaySha256: "0".repeat(64),
    pairingSha256: "0".repeat(64),
    gatewayPath: join(root, "external-gateway.json"),
    socketPath: join(root, "external.sock"),
    unknownField: "not owned",
  };

  return { ...previous, [field]: replacement[field] };
}

async function legacyPairing(agent: string, installed: ManagedSetup): Promise<ManagedSetup> {
  const paths = setupPaths(agent);
  const pairing = '{"public":"legacy certificate pairing"}';
  await createPrivate(join(paths.directory, "pairing.json"), pairing);
  const legacy = { ...installed, pairingSha256: digest(pairing) };
  await writeFile(paths.metadata, `${JSON.stringify(legacy, null, 2)}\n`);

  return legacy;
}

describe("reviewed maintenance refuses metadata/pairing drift before mutation", () => {
  let fixture: Awaited<ReturnType<typeof nativeFixture>>;
  let agent: string;
  beforeEach(async () => {
    fixture = await nativeFixture();
    vi.stubEnv("HOME", fixture.root);
    agent = join(fixture.root, "agent");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  });

  async function reviewed(withPairing: boolean) {
    const plan = localPlan(defaultChoices("Maintenance"), setupPaths(agent).socket);
    const installed = await applyLocal(
      agent,
      plan,
      { acquire: async () => fixture.executable },
      () => undefined,
    );

    const previous = withPairing ? await legacyPairing(agent, installed) : installed;

    return { plan, previous };
  }

  test.each(metadataFields)(
    "changed metadata scalar/schema %s is retained with zero projection/journal writes",
    async (field) => {
      const { plan, previous } = await reviewed(true);
      await writeFile(
        setupPaths(agent).metadata,
        JSON.stringify(changedMetadata(previous, field, fixture.root)),
      );
      const before = await snapshot(agent);
      await expect(saveOwnedPlan(agent, previous, plan)).rejects.toBeInstanceOf(Error);
      await expect(snapshot(agent)).resolves.toStrictEqual(before);
    },
  );
  test.each([
    { name: "changed owned pairing", reviewed: true, mutation: "replace" as const },
    { name: "removed owned pairing", reviewed: true, mutation: "remove" as const },
    {
      name: "new external pairing where none was reviewed",
      reviewed: false,
      mutation: "replace" as const,
    },
  ])("$name is retained and refuses the save", async (entry) => {
    const { plan, previous } = await reviewed(entry.reviewed);
    await changePair(join(setupPaths(agent).directory, "pairing.json"), entry.mutation);
    const before = await snapshot(agent);
    await expect(saveOwnedPlan(agent, previous, plan)).rejects.toThrow(
      "the saved settings changed",
    );
    await expect(snapshot(agent)).resolves.toStrictEqual(before);
  });
  test("a saved adapter that still grants read and interest saves the same plan without them", async () => {
    const { plan, previous } = await reviewed(false);
    const paths = setupPaths(agent);

    const legacy = `${JSON.stringify(
      {
        ...plan.adapter,
        policies: plan.adapter.policies.map((policy) => ({
          ...policy,
          permissions: [...policy.permissions, "read", "interest"],
        })),
      },
      null,
      2,
    )}\n`;

    const current = { ...previous, adapterSha256: digest(legacy) };
    await writeFile(paths.adapter, legacy);
    await writeFile(paths.metadata, `${JSON.stringify(current, null, 2)}\n`);
    await saveOwnedPlan(agent, current, plan);
    expect(JSON.parse(await readFile(paths.adapter, "utf8"))).toStrictEqual(plan.adapter);
  });
  test("a legacy pairing record still saves a new plan and leaves pairing.json on disk", async () => {
    const { plan, previous } = await reviewed(true);
    const path = join(setupPaths(agent).directory, "pairing.json");
    const kept = await readFile(path);
    const saved = await saveOwnedPlan(agent, previous, plan, true);
    await expect(readFile(path)).resolves.toStrictEqual(kept);
    await expect(saveOwnedPlan(agent, saved, plan, true)).resolves.toStrictEqual(saved);
  });
  test("pairing drift on a legacy record refuses before journal creation", async () => {
    const { plan, previous } = await reviewed(true);
    await changePair(join(setupPaths(agent).directory, "pairing.json"), "replace");
    const before = await snapshot(agent);
    await expect(saveOwnedPlan(agent, previous, plan, true)).rejects.toThrow(
      "the saved settings changed",
    );
    await expect(snapshot(agent)).resolves.toStrictEqual(before);
  });
});
