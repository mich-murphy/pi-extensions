import assert from "node:assert/strict";
import fs, { readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { loadConfiguration } from "../../adapter/config.js";
import { readManaged, resetLocal } from "../../onboarding/backend.js";
import { doctorReport } from "../../onboarding/doctor.js";
import { replaceOwned } from "../../onboarding/owned-file.js";
import { localPlan } from "../../onboarding/plan.js";
import { saveOwnedPlan } from "../../onboarding/update.js";
import {
  json,
  sha,
  listing,
  matches,
  privateFile,
  tree,
  unchanged,
  lockCall,
  pairing,
  setUp,
  projection,
  isDirectorySnapshot,
  isFileSnapshot,
} from "./records-support.js";
import type { Tree, Paths } from "./records-support.js";

function driftReason(field: string) {
  if (field === "unknownField") {
    return /unknownField/u;
  }
  if (field === "version") {
    return /version/u;
  }
  return /the saved settings changed/u;
}

async function editProjection(
  paths: Paths,
  path: "adapter" | "gateway" | "metadata" | "pairing",
  edit: string,
) {
  const target = projection(paths, path);
  if (edit === "missing") {
    await unlink(target);
  } else {
    await privateFile(
      target,
      path === "pairing"
        ? '{"external":"changed public pairing"}'
        : `${await readFile(target, "utf8")}\n`,
    );
  }
}

async function replaceExecutable(path: string) {
  const replacement = `${path}.replacement`;
  await writeFile(replacement, `${await readFile(path, "utf8")}\n`, { mode: 0o700 });
  await rename(replacement, path);
}

function failAdapterRename(destination: string, stop: Error) {
  const original = fs.rename;
  return vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (to === destination) {
      throw stop;
    }
    return original(from, to);
  });
}

const notAdapter = ([name]: [string, Tree]) => name !== "pi-peers.json";

describe("saved Peers setup records", () => {
  test.each([0, 50_000, 100_000])(
    "recognizes adapter edit for host %i only with its updated digest",
    async (serial) => {
      const { box, paths, plan, setup } = await setUp({ serial });
      const nextAdapter = json({ ...plan.adapter, label: `new-${serial}` });
      const next = { ...setup, adapterSha256: sha(nextAdapter) };
      await privateFile(paths.adapter, nextAdapter);
      const config = await loadConfiguration(box.agentDir);
      expect(config?.label).toBe(`new-${serial}`);
      assert(config !== undefined, "missing adapter");
      await unchanged(box.agentDir, async () => {
        await expect(readManaged(box.agentDir, config)).rejects.toThrow(
          "pi-peers.json no longer matches the setup record",
        );
        await expect(
          replaceOwned(paths.adapter, setup.adapterSha256, json(plan.adapter)),
        ).rejects.toThrow("the saved settings changed");
      });
      await privateFile(paths.metadata, json(next));
      await unchanged(box.agentDir, async () => {
        await expect(readManaged(box.agentDir, config)).resolves.toStrictEqual(next);
        await expect(
          replaceOwned(paths.adapter, setup.adapterSha256, json(plan.adapter)),
        ).rejects.toThrow("the saved settings changed");
      });
      await unlink(paths.adapter);
      await unchanged(box.agentDir, async () => {
        await expect(
          replaceOwned(paths.adapter, setup.adapterSha256, json(plan.adapter)),
        ).rejects.toThrow("the saved settings changed");
      });
    },
  );

  const zeros = "0".repeat(64);

  const fieldDrift = {
    version: 2,
    executable: "/different-program",
    gatewayPath: "/different-gateway.json",
    socketPath: "/different-socket",
    executableSha256: zeros,
    adapterSha256: zeros,
    gatewaySha256: zeros,
    pairingSha256: zeros,
    unknownField: "not owned",
  };

  test.each(Object.entries(fieldDrift))(
    "owned save refuses changed metadata field %s without writing any file",
    async (field, value) => {
      const { box, old, paths, setup, plan } = await setUp({ legacyPairing: true });
      await privateFile(paths.metadata, json({ ...setup, [field]: value }));
      await unchanged(box.agentDir, async () => {
        await expect(saveOwnedPlan(box.agentDir, setup, plan, true)).rejects.toMatchObject({
          message: matches(driftReason(field)),
        });
      });
      expect(old.calls()).toStrictEqual([lockCall(paths)]);
    },
  );

  test.each([
    { name: "adapter bytes changed", path: "adapter", edit: "changed" },
    { name: "gateway bytes changed", path: "gateway", edit: "changed" },
    { name: "adapter missing", path: "adapter", edit: "missing" },
    { name: "gateway missing", path: "gateway", edit: "missing" },
    { name: "metadata missing", path: "metadata", edit: "missing" },
    { name: "pairing replaced", path: "pairing", edit: "changed" },
    { name: "pairing removed", path: "pairing", edit: "missing" },
    { name: "pairing appeared", path: "pairing", edit: "new" },
  ] as const)(
    "owned save refuses $name even with adapter changes allowed",
    async ({ path, edit }) => {
      const { box, old, paths, setup, plan } = await setUp({ legacyPairing: edit !== "new" });
      await editProjection(paths, path, edit);
      await unchanged(box.agentDir, async () => {
        await expect(saveOwnedPlan(box.agentDir, setup, plan, true)).rejects.toMatchObject({
          message: "the saved settings changed",
          fix: "Open /peers again to review them",
        });
      });
      expect(old.calls()).toStrictEqual([lockCall(paths)]);
    },
  );

  test.each([
    ["changed", replaceExecutable],
    ["missing", unlink],
  ] as const)(
    "owned save refuses a %s gateway executable before running it or writing settings",
    async (_state, change) => {
      const { box, old, setup, plan } = await setUp();
      await change(old.executable);
      const edited = { ...plan, adapter: { ...plan.adapter, label: "Reviewed label" } };
      await unchanged(box.agentDir, async () => {
        const result = await saveOwnedPlan(box.agentDir, setup, edited, true).then(
          () => "saved",
          String,
        );
        expect({ result, calls: old.calls() }).toStrictEqual({
          result: expect.stringContaining("the saved settings changed") as unknown,
          calls: [],
        });
      });
    },
  );

  test("owned save notices a competing adapter edit made at lock entry", async () => {
    const { box, old, paths, setup, plan } = await setUp();
    const initial = await readFile(paths.adapter, "utf8");
    const settings = `${old.executable}.settings`;
    const evidence = join(box.root, "competing-adapter");
    await privateFile(
      settings,
      `if [ "$1" = --setup-lock ]; then printf '\\n' >> "${paths.adapter}"; cp -p "${paths.adapter}" "${evidence}"; fi\n${await readFile(settings, "utf8")}`,
    );
    const before = await tree(box.agentDir);
    await expect(saveOwnedPlan(box.agentDir, setup, plan, true)).rejects.toThrow(
      "the saved settings changed",
    );
    expect(old.calls()).toStrictEqual([lockCall(paths)]);
    await expect(readFile(paths.adapter, "utf8")).resolves.toBe(`${initial}\n`);
    await expect(readFile(evidence, "utf8")).resolves.toBe(`${initial}\n`);
    const after = await tree(box.agentDir);
    assert(isDirectorySnapshot(before));
    assert(isDirectorySnapshot(after));
    expect(after.mode).toBe(before.mode);
    expect(after.entries.filter((entry) => notAdapter(entry))).toStrictEqual(
      before.entries.filter((entry) => notAdapter(entry)),
    );
    const previousAdapter = before.entries.find(([name]) => name === "pi-peers.json")?.[1];
    const competingAdapter = after.entries.find(([name]) => name === "pi-peers.json")?.[1];
    assert(isFileSnapshot(previousAdapter));
    expect(competingAdapter).toMatchObject({
      mode: previousAdapter.mode,
      ino: previousAdapter.ino,
      bytes: Buffer.from(`${initial}\n`),
    });
  });

  test("Reset archives a reviewed gateway written before an interrupted adapter save", async () => {
    const { box, paths, setup, plan } = await setUp();
    const edited = localPlan({ ...plan.choices, scopeId: "reviewed" }, paths.socket);
    const originalAdapter = await readFile(paths.adapter);
    const originalMetadata = await readFile(paths.metadata);
    const stop = new Error("interrupted before replacing adapter");
    const renameAtBoundary = failAdapterRename(paths.adapter, stop);
    syncBuiltinESMExports();
    try {
      await expect(saveOwnedPlan(box.agentDir, setup, edited, true)).rejects.toBe(stop);
    } finally {
      renameAtBoundary.mockRestore();
      syncBuiltinESMExports();
    }
    await expect(readFile(paths.gateway, "utf8")).resolves.toBe(json(edited.gateway));
    await expect(readFile(paths.adapter)).resolves.toStrictEqual(originalAdapter);
    await expect(readFile(paths.metadata)).resolves.toStrictEqual(originalMetadata);
    const transition: unknown = JSON.parse(await readFile(paths.journal, "utf8"));
    expect(transition).toMatchObject({
      phase: "reviewed-config-update",
      previousAdapterSha256: sha(originalAdapter),
      gatewaySha256: sha(json(edited.gateway)),
    });
    const backup = await resetLocal(box.agentDir);
    await expect(readFile(backup)).resolves.toStrictEqual(originalAdapter);
    await expect(tree(paths.journal)).resolves.toBeUndefined();
    await expect(loadConfiguration(box.agentDir)).resolves.toBeUndefined();
  });

  test("maintenance normalizes retired grants and can save again using the refreshed pairing record", async () => {
    const {
      box,
      old,
      paths,
      plan,
      setup,
      pairing: oldPairing,
    } = await setUp({ legacyPairing: true });
    const adapter = {
      ...plan.adapter,
      policies: [
        {
          machineId: "desk",
          scopeId: "local",
          permissions: ["discover", "read", "push", "interest"],
        },
        { machineId: "retired", scopeId: "local", permissions: ["read", "interest"] },
        { machineId: "empty", scopeId: "local", permissions: [] },
      ],
    };
    const legacyGateway = { ...plan.gateway, policies: adapter.policies };
    const normalized = {
      ...plan,
      adapter: {
        ...plan.adapter,
        policies: [
          ...plan.adapter.policies,
          { machineId: "empty", scopeId: "local", permissions: [] },
        ],
      },
      gateway: {
        ...plan.gateway,
        policies: [
          ...plan.gateway.policies,
          { machineId: "empty", scopeId: "local", permissions: [] },
        ],
      },
    };
    await privateFile(paths.adapter, json(adapter));
    await privateFile(paths.gateway, json(legacyGateway));
    const legacy = {
      ...setup,
      adapterSha256: sha(json(adapter)),
      gatewaySha256: sha(json(legacyGateway)),
    };
    await privateFile(paths.metadata, json(legacy));
    const pairingSnapshot = await tree(oldPairing);
    const changed = localPlan({ ...plan.choices, permissions: ["discover"] }, paths.socket);
    await unchanged(box.agentDir, async () => {
      await expect(saveOwnedPlan(box.agentDir, legacy, changed)).rejects.toThrow(
        "This change would also change this Pi's peer permissions, so nothing was saved.",
      );
    });
    const doctor = await doctorReport(box.agentDir);
    expect(doctor.rows.find(({ label }) => label === "Permissions")?.value).toBe(
      "All actions allowed on this machine",
    );
    expect(doctor.rows.map(({ label }) => label)).not.toContain("Setup files");
    const first = await saveOwnedPlan(box.agentDir, legacy, normalized);
    expect(first).toStrictEqual({
      ...setup,
      adapterSha256: sha(json(normalized.adapter)),
      gatewaySha256: sha(json(normalized.gateway)),
      pairingSha256: sha(pairing),
    });
    await expect(readFile(paths.adapter, "utf8")).resolves.toBe(json(normalized.adapter));
    await expect(readFile(paths.gateway, "utf8")).resolves.toBe(json(normalized.gateway));
    const edited = { ...normalized, adapter: { ...normalized.adapter, label: "reviewed label" } };
    const second = await saveOwnedPlan(box.agentDir, first, edited, true);
    expect(second).toStrictEqual({ ...first, adapterSha256: sha(json(edited.adapter)) });
    await expect(readManaged(box.agentDir, edited.adapter)).resolves.toStrictEqual(second);
    await expect(readFile(paths.metadata, "utf8")).resolves.toBe(json(second));
    await expect(tree(oldPairing)).resolves.toStrictEqual(pairingSnapshot);
    await expect(readdir(paths.directory)).resolves.toStrictEqual(
      expect.not.arrayContaining(["pending.json"]),
    );
    await expect(listing(box.agentDir)).resolves.not.toMatch(/\.previous-|\.staged-/u);
    expect(old.calls().filter(([arg]) => arg === "--setup-lock")).toStrictEqual([
      lockCall(paths),
      lockCall(paths),
      lockCall(paths),
    ]);
  });
});
