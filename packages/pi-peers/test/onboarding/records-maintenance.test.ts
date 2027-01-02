import assert from "node:assert/strict";
import { chmod, readFile, rename, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { loadConfiguration } from "../../adapter/config.js";
import type { createAdapterRuntime } from "../../adapter/runtime.js";
import {
  executableDigest,
  readManaged,
  resetLocal,
  reusableExecutable,
} from "../../onboarding/backend.js";
import type { SetupBackend } from "../../onboarding/backend.js";
import { gatewayCatalog, pinnedGatewayVersion } from "../../onboarding/catalog.js";
import { doctorReport } from "../../onboarding/doctor.js";
import type { Progress } from "../../onboarding/menu/forms.js";
import { MenuModel } from "../../onboarding/menu/model.js";
import type { Screen } from "../../onboarding/menu/model.js";
import { outcomeLevel } from "../../onboarding/menu/progress.js";
import type { Outcome } from "../../onboarding/menu/progress.js";
import { RefusalError } from "../../onboarding/refusal.js";
import { updateRoute, repairRoute } from "../../onboarding/repair.js";
import type { Acquisition, Reconnect, Restart } from "../../onboarding/route.js";
import { prepareSetup } from "../../onboarding/setup.js";
import {
  versionCall,
  localCaps,
  noPin,
  json,
  sha,
  listing,
  privateFile,
  unexpected,
  backend,
  neverActivate,
  failProgress,
  contains,
  matches,
  tree,
  unchanged,
  lockCall,
  setUp,
  rows,
  approve,
  substitute,
  safeVersionCalls,
  projection,
} from "./records-support.js";
import type { Tree, Paths, Plan } from "./records-support.js";
import { extensionHost, gatewayStub, wirePeer } from "./support.js";

async function driftRepairProjection(
  paths: Paths,
  drift: "adapter" | "gateway" | "pairing" | "unexpected pairing",
) {
  const name = projection(paths, drift === "unexpected pairing" ? "pairing" : drift);
  await privateFile(
    name,
    drift === "unexpected pairing" ? "{}\n" : `${await readFile(name, "utf8")}\n`,
  );
}

async function repairFixture(
  capabilities = localCaps.filter((cap) => cap !== "config-generation-v1"),
) {
  const fixture = await setUp({
    legacyPairing: true,
    settings: { version: { release: "0.0.1", capabilities } },
  });
  const { box, paths, setup, floor } = fixture;
  const replacement = await gatewayStub(box);
  const sha256 = await executableDigest(replacement.executable);
  const ledger = {
    version: 1,
    beforeMetadataSha256: sha(await readFile(paths.metadata)),
    beforeInstalledSha256: sha(await readFile(paths.installed)),
    nextManaged: { ...setup, executable: replacement.executable, executableSha256: sha256 },
    nextInstalled: { executable: replacement.executable, sha256 },
  };
  await privateFile(floor, "never delete");
  return { ...fixture, replacement, ledger };
}

const readOnlyProbe = ([arg]: ReadonlyArray<string>) => arg === "--version" || arg === "--diagnose";

const runningWitness = (machineId: string | undefined) =>
  machineId === undefined ? undefined : { machineId, gatewaySha256: undefined };

const updateNext = (ok: boolean) =>
  ok ? "This Pi is connected." : "Close all Pi sessions using this socket";

const expectedRestart = (ledger: RepairLedger, ok: boolean) =>
  ok ? [[ledger.nextManaged, expect.any(AbortSignal)]] : [];

const expectedReconnect = (ledger: RepairLedger, config: Plan["adapter"], ok: boolean) =>
  ok ? [[true, { config, setup: ledger.nextManaged }]] : [];

const repairComplete = { ok: true, headline: "✓ Installation repaired" };

const repairPending = {
  ok: false,
  headline: "! Installation repaired but not active yet",
  next: "Choose Reconnect. If that fails, choose Setup › Activate saved configuration.",
};

const expectedRepairAcquisition = (downloads: number) =>
  downloads === 0 ? [] : [[matches(/\/repair-install-[a-f0-9]{24}$/u), expect.any(Function)]];

function rejectReconnect(ok: boolean) {
  if (!ok) {
    throw new Error("guarded admission rejected the old generation");
  }
}

async function seedRepairPrefix(
  { paths, ledger, repair }: { paths: Paths; ledger: RepairLedger; repair: string },
  count: number,
) {
  if (count >= 0) {
    await privateFile(repair, json(ledger));
  }
  if (count >= 1) {
    await privateFile(paths.metadata, json(ledger.nextManaged));
  }
  if (count >= 2) {
    await privateFile(paths.installed, json(ledger.nextInstalled));
  }
}

type RepairLedger = Awaited<ReturnType<typeof repairFixture>>["ledger"];

const repairLedgerEdits = [
  {
    field: "prior setup hash",
    edit: (ledger: RepairLedger) => ({ ...ledger, beforeMetadataSha256: "0".repeat(64) }),
  },
  {
    field: "prior installed hash",
    edit: (ledger: RepairLedger) => ({ ...ledger, beforeInstalledSha256: "0".repeat(64) }),
  },
  {
    field: "successor installed hash",
    edit: (ledger: RepairLedger) => ({
      ...ledger,
      nextInstalled: { ...ledger.nextInstalled, sha256: "0".repeat(64) },
    }),
  },
  {
    field: "successor program path",
    edit: (ledger: RepairLedger) => ({
      ...ledger,
      nextInstalled: { ...ledger.nextInstalled, executable: "/different-program" },
    }),
  },
  ...Object.entries({
    adapterSha256: "0".repeat(64),
    gatewaySha256: "0".repeat(64),
    pairingSha256: "0".repeat(64),
    socketPath: "/different-socket",
    gatewayPath: "/different-gateway",
  }).map(([field, value]) => ({
    field,
    edit: (ledger: RepairLedger) => ({
      ...ledger,
      nextManaged: { ...ledger.nextManaged, [field]: value },
    }),
  })),
];

const expectedRepairLevel = (ok: boolean) => (ok ? "info" : "warning");

function approveWithProgress(screen: (progress: Progress) => Screen) {
  const finished = Promise.withResolvers<Outcome>();
  const steps: Array<string> = [];
  const planned: Array<string> = [];
  const model = new MenuModel(
    screen((_title, plan, work) => {
      planned.push(...plan);
      void work((step) => steps.push(step)).then(finished.resolve, finished.reject);
    }),
  );
  model.activate("apply");
  return { steps, planned, outcome: finished.promise };
}

function repairSteps(downloads: number) {
  const get = "Getting the verified gateway";
  const reconnect = "Reconnecting this Pi";
  return downloads === 0 ? [get, reconnect] : [get, get, "Updating the install record", reconnect];
}

function repairReview(downloads: number) {
  return downloads === 0 ? /no download is needed/iu : /downloads or builds a verified gateway/u;
}

function repairNext(ok: boolean) {
  return ok ? /settings and this session were kept.*choose Status/iu : /choose Reconnect/iu;
}

function openRepairReview(screen: Screen) {
  const model = new MenuModel(screen);
  model.activate("review");
  assert(model.top.kind === "report");
  return model.top.lines().join("\n");
}

describe("saved Peers setup records", () => {
  test.each([
    { stage: "fresh", count: -1, outcome: repairComplete, downloads: 1 },
    { stage: "pending", count: 0, outcome: repairComplete, downloads: 0 },
    { stage: "metadata committed", count: 1, outcome: repairComplete, downloads: 0 },
    { stage: "both committed", count: 2, outcome: repairComplete, downloads: 0 },
    { stage: "reconnect fails", count: -1, outcome: repairPending, downloads: 1 },
  ])(
    "repair uses only the verified replacement lock and commits records before reconnect ($stage)",
    async ({ count, outcome: expectedOutcome, downloads }) => {
      const {
        box,
        old,
        replacement,
        paths,
        ledger,
        repair,
        floor,
        pairing: oldPairing,
        config,
      } = await repairFixture();
      await seedRepairPrefix({ paths, ledger, repair }, count);
      const preserved = [paths.adapter, paths.gateway, oldPairing, floor, old.executable];
      const original = await Promise.all(preserved.map(async (file) => tree(file)));
      const verifyCommit = async () => {
        await expect(tree(repair)).resolves.toBeUndefined();
        await expect(readFile(paths.metadata, "utf8")).resolves.toBe(json(ledger.nextManaged));
        await expect(readFile(paths.installed, "utf8")).resolves.toBe(json(ledger.nextInstalled));
        await expect(Promise.all(preserved.map(async (file) => tree(file)))).resolves.toStrictEqual(
          original,
        );
      };
      const reconnect = vi.fn<Reconnect>(async () => {
        await verifyCommit();
        rejectReconnect(expectedOutcome.ok);
      });
      const acquire = vi.fn<SetupBackend["acquire"]>(async (_root, progress) => {
        progress("Acquiring the reviewed release");
        progress("Verifying the downloaded program");
        return replacement.executable;
      });
      const acquisition = vi.fn<(remote: boolean) => Promise<Acquisition>>(async () => ({
        backend: { acquire },
        description: "replacement",
      }));
      const discovery = await prepareSetup(box.agentDir, unexpected, {
        backend: { acquire },
        description: "replacement",
      });
      expect(discovery.value).toBe("Repair needed");
      const start = old.calls().length;
      const route = await repairRoute(box.agentDir, acquisition, reconnect);
      assert(route, "repair not offered");
      expect(acquire).not.toHaveBeenCalled();
      const preview = route.screen(failProgress);
      assert(preview.kind === "list");
      expect(preview.note).toMatch(
        /missing, changed or too old.*settings and this session are kept/u,
      );
      const [review, apply] = rows(preview);
      expect(review?.description).toMatch(/changes and keeps/u);
      expect(apply?.description).toMatch(/replace only the gateway program.*reconnect/iu);
      const details = openRepairReview(preview);
      expect(details).toMatch(repairReview(downloads));
      expect(details).toMatch(/settings and this session are kept.*nothing is restarted/iu);
      expect(details).toContain(paths.metadata);
      expect(details).toContain("repair.json");
      const work = approveWithProgress(route.screen);
      const result = await work.outcome;
      expect(work.steps).toStrictEqual(repairSteps(downloads));
      expect(work.planned).toStrictEqual(repairSteps(1).slice(1));
      expect(result.next).toMatch(repairNext(expectedOutcome.ok));
      expect(result).toMatchObject(expectedOutcome);
      expect(outcomeLevel(result)).toBe(expectedRepairLevel(expectedOutcome.ok));
      await verifyCommit();
      expect(reconnect).toHaveBeenCalledOnce();
      expect(acquisition).toHaveBeenCalledTimes(downloads);
      expect(acquire.mock.calls).toStrictEqual(expectedRepairAcquisition(downloads));
      expect(old.calls().slice(start)).toStrictEqual(safeVersionCalls(downloads === 1));
      expect(old.calls().every((call) => readOnlyProbe(call))).toBe(true);
      expect(replacement.calls()).toStrictEqual([versionCall, lockCall(paths)]);
      await expect(listing(box.agentDir)).resolves.not.toMatch(/\.previous-|\.staged-/u);
      await expect(readManaged(box.agentDir, config)).resolves.toStrictEqual(ledger.nextManaged);
      await expect(resetLocal(box.agentDir)).resolves.toMatch(/\.disabled-[a-f0-9]{24}$/u);
      expect(replacement.calls().slice(-2)).toStrictEqual([versionCall, lockCall(paths)]);
    },
  );

  test.each([
    { name: "readable by other users", edit: async (path: string) => chmod(path, 0o755) },
    {
      name: "a link to a moved directory",
      edit: async (path: string) => {
        await rename(path, `${path}.moved`);
        await symlink(`${path}.moved`, path);
      },
    },
  ])("Repair refuses a setup folder that is $name before probing any helper", async ({ edit }) => {
    const { box, paths, old, replacement } = await repairFixture();
    await edit(paths.directory);
    const acquire = vi.fn<() => Promise<Acquisition>>(unexpected);
    await unchanged(box.agentDir, async () => {
      await expect(repairRoute(box.agentDir, acquire)).rejects.toMatchObject({
        message: matches(/folder is not private.*repair stopped/u),
      });
    });
    expect(acquire).not.toHaveBeenCalled();
    expect(old.calls()).toStrictEqual([]);
    expect(replacement.calls()).toStrictEqual([]);
  });

  test.each([
    { field: "program path", changes: { executable: "/different-gateway" } },
    { field: "program hash", changes: { sha256: "f".repeat(64) } },
  ])("Repair blocks when installed.json disagrees about the $field", async ({ changes }) => {
    const { box, paths, old, setup, replacement } = await repairFixture();
    await privateFile(
      paths.installed,
      json({ executable: setup.executable, sha256: setup.executableSha256, ...changes }),
    );
    const acquire = vi.fn<() => Promise<Acquisition>>(unexpected);
    await unchanged(box.agentDir, async () => {
      await expect(repairRoute(box.agentDir, acquire)).rejects.toMatchObject({
        message: matches(/records disagree about the gateway program.*files were kept/u),
      });
    });
    expect(acquire).not.toHaveBeenCalled();
    expect(old.calls()).toStrictEqual([]);
    expect(replacement.calls()).toStrictEqual([]);
  });

  test("repair stops on a concurrent metadata edit made during acquisition", async () => {
    const { box, old, replacement, paths, repair } = await repairFixture();
    let competing: Tree;
    const acquire = vi.fn<SetupBackend["acquire"]>(async () => {
      await privateFile(paths.metadata, `${await readFile(paths.metadata, "utf8")}\n`);
      competing = await tree(box.agentDir);
      return replacement.executable;
    });
    const reconnect = vi.fn<Reconnect>(unexpected);
    const route = await repairRoute(
      box.agentDir,
      async () => ({ backend: { acquire }, description: "replacement" }),
      reconnect,
    );
    assert(route, "repair not offered");
    await expect(approve(route.screen, "Repair installation")).resolves.toMatchObject({
      ok: false,
      headline: "✗ Repair failed: the saved settings changed",
    });
    await expect(tree(box.agentDir)).resolves.toStrictEqual(competing);
    await expect(tree(repair)).resolves.toBeUndefined();
    expect(reconnect).not.toHaveBeenCalled();
    expect(old.calls()).toStrictEqual([versionCall]);
    expect(replacement.calls()).toStrictEqual([versionCall, lockCall(paths)]);
  });

  test("repair refuses a tampered successor without running it or touching reviewed records", async () => {
    const { box, old, replacement, ledger, repair } = await repairFixture();
    const denied = backend();
    const reconnect = vi.fn<Reconnect>(unexpected);
    await privateFile(repair, json(ledger));
    const route = await prepareSetup(
      box.agentDir,
      unexpected,
      { backend: denied, description: "offline" },
      reconnect,
    );
    expect(route.value).toBe("Repair needed");
    await substitute(replacement.executable);
    await unchanged(box.agentDir, async () => {
      const outcome = await approve(route.screen, "Repair installation");
      expect(outcome.headline).toContain("Repair failed");
      expect(outcome.technical).toContain(
        "The new gateway program changed before it ran; it was not run",
      );
    });
    await expect(tree(`${replacement.executable}.ran`)).resolves.toBeUndefined();
    expect(old.calls()).toStrictEqual([]);
    expect(replacement.calls()).toStrictEqual([]);
    expect(denied.acquire).not.toHaveBeenCalled();
    expect(reconnect).not.toHaveBeenCalled();
  });

  test.each(repairLedgerEdits)(
    "Setup blocks repair with a changed $field in its ledger",
    async ({ edit }) => {
      const { box, old, replacement, ledger, repair } = await repairFixture();
      const denied = backend();
      const reconnect = vi.fn<Reconnect>(unexpected);
      await privateFile(repair, json(edit(ledger)));
      await unchanged(box.agentDir, async () => {
        const blocked = await prepareSetup(
          box.agentDir,
          unexpected,
          { backend: denied, description: "offline" },
          reconnect,
        );
        expect(blocked.value).toBe("Blocked");
        expect(blocked.cancelled().message).toContain("Setup blocked");
      });
      expect(old.calls()).toStrictEqual([]);
      expect(replacement.calls()).toStrictEqual([]);
      expect(denied.acquire).not.toHaveBeenCalled();
      expect(reconnect).not.toHaveBeenCalled();
    },
  );

  test.each(["config-generation-v1", "gateway-control-v1"])(
    "a committed helper without %s gets an explicit cancellable repair, not Apply",
    async (missing) => {
      const { box, old, paths } = await repairFixture(localCaps.filter((cap) => cap !== missing));
      const denied = backend();
      const runtime = vi.fn<typeof createAdapterRuntime>(unexpected);
      const restart = vi.fn<Restart>(unexpected);
      const host = extensionHost(box, {
        setup: { backend: denied, description: "verified test source", runtime, restart },
      });
      await unchanged(box.agentDir, async () => {
        const run = host.command("setup");
        const form = await host.menu.dialog(0);
        expect(form).toMatchObject({
          choices: ["Review details", "Repair installation: Ready", "Back"],
        });
        form.answer("Back");
        const root = await host.menu.dialog(1);
        root.answer(undefined);
        await run;
        expect(host.notifications.items).toContainEqual({
          message: "Cancelled. Nothing was changed.",
          level: "info",
        });
        const noSource = await prepareSetup(box.agentDir, unexpected, undefined, undefined, noPin);
        expect(noSource.value).toBe("Repair needed");
        expect(noSource.cancelled()).toMatchObject({
          message: contains("Repair unavailable"),
          level: "warning",
        });
        expect(
          rows(noSource.screen?.(failProgress)).find(
            (item) => item.label === "Repair installation",
          ),
        ).toMatchObject({ activation: { kind: "none" } });
      });
      expect(host.consents.items).toStrictEqual([]);
      expect(denied.acquire).not.toHaveBeenCalled();
      expect(runtime).not.toHaveBeenCalled();
      expect(restart).not.toHaveBeenCalled();
      expect(old.calls()).not.toContainEqual(lockCall(paths));
      expect(old.calls().every((call) => readOnlyProbe(call))).toBe(true);
    },
  );

  test("a local-only helper is not a repair candidate until an explicit linked upgrade", async () => {
    const { box, old } = await setUp({
      settings: { version: { release: "0.0.1", capabilities: localCaps } },
    });
    const { acquire } = backend();
    const discovery = vi.fn<(remote: boolean) => Promise<Acquisition>>(async () => ({
      backend: { acquire },
      description: "trusted source",
    }));
    await unchanged(box.agentDir, async () => {
      await expect(repairRoute(box.agentDir, discovery)).resolves.toBeUndefined();
      expect(discovery).not.toHaveBeenCalled();
      const upgrade = await repairRoute(box.agentDir, discovery, undefined, true);
      expect(
        rows(upgrade?.screen(failProgress)).find((item) => item.label === "Repair installation"),
      ).toMatchObject({ value: "Ready" });
    });
    expect(discovery).toHaveBeenCalledExactlyOnceWith(true);
    expect(acquire).not.toHaveBeenCalled();
    expect(old.calls()).toStrictEqual([versionCall, versionCall]);
  });

  test.each(["adapter", "gateway", "pairing", "unexpected pairing"] as const)(
    "Setup blocks repair before acquisition when %s bytes have drifted",
    async (drift) => {
      const { box, paths } = await setUp({
        legacyPairing: drift !== "unexpected pairing",
        settings: { version: { capabilities: localCaps.slice(0, -1) } },
      });
      await driftRepairProjection(paths, drift);
      const denied = backend();
      const activate = neverActivate();
      await unchanged(box.agentDir, async () => {
        const route = await prepareSetup(box.agentDir, activate, {
          backend: denied,
          description: "offline",
        });
        expect(route.value).toBe("Blocked");
        expect(route.cancelled()).toMatchObject({
          message: contains("Setup blocked: its saved files were changed"),
          level: "warning",
        });
        expect(route.screen?.(failProgress)).toMatchObject({ kind: "report" });
      });
      expect(activate).not.toHaveBeenCalled();
      expect(denied.acquire).not.toHaveBeenCalled();
    },
  );

  test("Doctor reports all changed, unreadable and missing projections together before gateway advice", async () => {
    const { box, paths, pairing: oldPairing } = await setUp({ legacyPairing: true });
    await privateFile(paths.adapter, `${await readFile(paths.adapter, "utf8")}\n`);
    await unlink(paths.gateway);
    await unlink(oldPairing);
    await symlink(join(box.root, "absent-pairing"), oldPairing);
    await unchanged(box.agentDir, async () => {
      const result = await doctorReport(box.agentDir);
      expect(result.rows[0]).toMatchObject({
        label: "Setup files",
        level: "error",
        value: `Missing: ${paths.gateway}. Changed since setup, or unreadable: ${paths.adapter}, ${oldPairing}. Undo each change, or move those files aside and choose Reset in /peers, then Setup again.`,
      });
    });
  });

  test.each(["prepared", "reset", "journal"] as const)(
    "standalone %s beside a live adapter is reported as Interrupted",
    async (stage) => {
      const { box, paths } = await setUp();
      await privateFile(projection(paths, stage), "{}");
      const activate = neverActivate();
      await unchanged(box.agentDir, async () => {
        const route = await prepareSetup(box.agentDir, activate, undefined, undefined, noPin);
        expect(route.value).toBe("Interrupted");
        expect(route.cancelled().message).toBe(
          "A previous setup or reset did not finish. Choose Reset in /peers, then Setup again.",
        );
      });
      expect(activate).not.toHaveBeenCalled();
    },
  );

  const pinned = pinnedGatewayVersion(gatewayCatalog);

  assert(pinned !== undefined);

  test.each([
    { installed: "0.0.1", catalog: gatewayCatalog, value: "Update available" },
    { installed: pinned, catalog: gatewayCatalog, value: "Manage" },
    { installed: "99.0.0", catalog: gatewayCatalog, value: "Manage" },
    { installed: null, catalog: gatewayCatalog, value: "Manage" },
    { installed: "0.0.1", catalog: noPin.catalog, value: "Manage" },
  ])(
    "offers $value for verified helper version $installed against the selected catalog",
    async ({ installed, catalog, value }) => {
      const { box, old } = await setUp({ settings: { version: { release: installed } } });
      const denied = backend();
      await unchanged(box.agentDir, async () => {
        const route = await prepareSetup(
          box.agentDir,
          unexpected,
          { backend: denied, description: "offline" },
          undefined,
          { catalog },
        );
        expect(route.value).toBe(value);
        const labels = rows(route.screen?.(failProgress)).map((row) => row.label);
        expect(labels.includes("Update gateway")).toBe(value === "Update available");
      });
      expect(denied.acquire).not.toHaveBeenCalled();
      expect(
        old.calls().every((call) => JSON.stringify(call) === JSON.stringify(versionCall)),
      ).toBe(true);
    },
  );

  test("Update ignores a healthy helper's malformed release but offers a readable older version", async () => {
    const { box, old, config, setup } = await setUp({
      settings: { version: { release: "0.0.1+unparsed" } },
    });
    const denied = backend();
    const discovery = vi.fn<(remote: boolean) => Promise<Acquisition>>(async () => ({
      backend: denied,
      description: "verified source",
    }));
    const restart = vi.fn<Restart>(unexpected);
    const reconnect = vi.fn<Reconnect>(unexpected);
    const control = { running: undefined, restart };

    await unchanged(box.agentDir, async () => {
      await expect(
        updateRoute(box.agentDir, pinned, discovery, control, reconnect),
      ).resolves.toBeUndefined();
      expect(old.calls()).toStrictEqual([versionCall, versionCall]);
      expect(discovery).not.toHaveBeenCalled();
      await expect(loadConfiguration(box.agentDir)).resolves.toStrictEqual(config);
      await expect(readManaged(box.agentDir, config)).resolves.toStrictEqual(setup);
      await expect(reusableExecutable(box.agentDir)).resolves.toBe(old.executable);

      await old.configure({ version: { release: "0.0.1" } });
      const offer = await updateRoute(box.agentDir, pinned, discovery, control, reconnect);
      expect(offer).toMatchObject({ installed: "0.0.1", pinned });
      expect(
        rows(offer?.screen(failProgress)).find(({ label }) => label === "Update gateway")?.value,
      ).toBe("Ready");
    });
    expect(discovery).toHaveBeenCalledExactlyOnceWith(false);
    expect(denied.acquire).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
    expect(reconnect).not.toHaveBeenCalled();
    expect(old.calls()).toStrictEqual(Array.from({ length: 5 }, () => versionCall));
  });

  test.each([
    { running: "desk", ok: true, restarts: 1, reconnects: 1 },
    { running: "another-machine", ok: false, restarts: 0, reconnects: 0 },
    { running: undefined, ok: false, restarts: 0, reconnects: 0 },
  ])(
    "reviewed Update commits the new program and restarts only a verified same-name gateway ($running)",
    async ({ running, ok, restarts, reconnects }) => {
      const {
        box,
        old,
        paths,
        config,
        ledger,
        replacement,
        repair,
        floor,
        pairing: oldPairing,
      } = await repairFixture([...localCaps, "tailscale-identity-v1"]);
      const socket = await wirePeer(box, config.socketPath);
      const keep = [paths.adapter, paths.gateway, oldPairing, floor, old.executable];
      const original = await Promise.all(keep.map(async (file) => tree(file)));
      const restart = vi.fn<Restart>(async () => "acknowledged" as const);
      const reconnect = vi.fn<Reconnect>(async () => undefined);
      const acquire = vi.fn<SetupBackend["acquire"]>(async () => replacement.executable);
      const offered = await updateRoute(
        box.agentDir,
        "0.4.9",
        async () => ({ backend: { acquire }, description: "trusted pin" }),
        {
          restart,
          running: () => runningWitness(running),
        },
        reconnect,
      );
      expect(offered).toMatchObject({ installed: "0.0.1", pinned: "0.4.9" });
      assert(offered, "update not offered");
      expect(acquire).not.toHaveBeenCalled();
      const outcome = await approve(offered.screen, "Update gateway");
      expect(outcome.ok).toBe(ok);
      expect(outcome.next).toContain(updateNext(ok));
      await expect(readFile(paths.metadata, "utf8")).resolves.toBe(json(ledger.nextManaged));
      await expect(readFile(paths.installed, "utf8")).resolves.toBe(json(ledger.nextInstalled));
      await expect(tree(repair)).resolves.toBeUndefined();
      await expect(Promise.all(keep.map(async (file) => tree(file)))).resolves.toStrictEqual(
        original,
      );
      expect(restart).toHaveBeenCalledTimes(restarts);
      expect(restart.mock.calls).toStrictEqual(expectedRestart(ledger, ok));
      expect(reconnect).toHaveBeenCalledTimes(reconnects);
      expect(reconnect.mock.calls).toStrictEqual(expectedReconnect(ledger, config, ok));
      expect(acquire).toHaveBeenCalledOnce();
      expect(old.calls()).toStrictEqual([versionCall, versionCall]);
      expect(replacement.calls()).toStrictEqual([versionCall, lockCall(paths), lockCall(paths)]);
      expect(socket.frames).toStrictEqual([]);
    },
  );

  test.each([
    {
      name: "connected",
      ok: true,
      reconnect: async () => undefined,
      next: /this Pi is connected/iu,
    },
    {
      name: "no reconnect facility",
      ok: false,
      reconnect: undefined,
      next: /open a new Pi session/iu,
    },
    {
      name: "reconnect refused",
      ok: false,
      reconnect: async () => {
        throw new RefusalError("saved settings require review", "Open /peers again");
      },
      next: /saved settings require review.*open \/peers again/iu,
    },
  ])(
    "Update reports installation separately from connecting ($name)",
    async ({ ok, reconnect, next }) => {
      const { box, paths, ledger, replacement, repair } = await repairFixture(localCaps);
      const adapter = await readFile(paths.adapter);
      const gateway = await readFile(paths.gateway);
      const restart = vi.fn<Restart>(unexpected);
      const offer = await updateRoute(
        box.agentDir,
        pinned,
        async () => ({
          description: "Verified release",
          backend: {
            acquire: async (_root, progress) => {
              progress("Acquiring the revised release");
              progress("Verifying the download");
              return replacement.executable;
            },
          },
        }),
        { running: undefined, restart },
        reconnect,
      );
      assert(offer);
      const preview = offer.screen(failProgress);
      assert(preview.kind === "list");
      expect(preview.note).toMatch(/restart once only if its machine name matches/u);
      const details = openRepairReview(preview);
      expect(details).toMatch(/downloads or builds the verified gateway/u);
      expect(details).toMatch(/settings and keys are kept/iu);
      expect(details).toContain("repair.json");
      expect(rows(preview)[0]?.description).toMatch(/downloads, changes and restarts/u);
      expect(rows(preview)[1]?.description).toMatch(
        /restart.*once if its machine name matches.*reconnect/u,
      );
      const work = approveWithProgress(offer.screen);
      const result = await work.outcome;
      expect(work.steps).toStrictEqual([
        "Getting the verified gateway",
        "Getting the verified gateway",
        "Updating the install record",
        "Checking whether to restart the gateway",
        "Reconnecting this Pi",
      ]);
      expect(work.planned).toStrictEqual(work.steps.slice(1));
      expect(result.ok).toBe(ok);
      expect(result.headline).toContain(`Gateway ${pinned} installed`);
      expect(result.next).toMatch(next);
      await expect(readFile(paths.adapter)).resolves.toStrictEqual(adapter);
      await expect(readFile(paths.gateway)).resolves.toStrictEqual(gateway);
      await expect(readFile(paths.metadata, "utf8")).resolves.toBe(json(ledger.nextManaged));
      await expect(tree(repair)).resolves.toBeUndefined();
      expect(restart).not.toHaveBeenCalled();
    },
  );

  test("Update failure before the install record is written gives retry advice and no reconnect", async () => {
    const { box, paths, replacement } = await repairFixture(localCaps);
    const restart = vi.fn<Restart>(unexpected);
    const reconnect = vi.fn<Reconnect>(unexpected);
    const offer = await updateRoute(
      box.agentDir,
      pinned,
      async () => ({
        description: "Verified release",
        backend: {
          acquire: async () => {
            throw new Error("Download unavailable");
          },
        },
      }),
      { running: undefined, restart },
      reconnect,
    );
    assert(offer);
    await unchanged(box.agentDir, async () => {
      const result = await approve(offer.screen, "Update gateway");
      expect(result.ok).toBe(false);
      expect(result.headline).toMatch(/update failed/iu);
      expect(result.next).toMatch(/settings were not changed.*try again/iu);
      expect(result.technical).toContain("Download unavailable");
      await expect(tree(paths.journal)).resolves.toBeUndefined();
    });
    expect(restart).not.toHaveBeenCalled();
    expect(reconnect).not.toHaveBeenCalled();
    expect(replacement.calls()).toStrictEqual([]);
  });

  test("approved repair never executes a replaced old gateway and keeps the reviewed pairing and key floor", async () => {
    const {
      box,
      old,
      replacement,
      ledger,
      paths,
      pairing: oldPairing,
      floor,
    } = await repairFixture();
    const { marker } = await substitute(old.executable);
    const retained = [old.executable, paths.adapter, paths.gateway, oldPairing, floor];
    const bytes = await Promise.all(retained.map(async (file) => tree(file)));
    const acquire = vi.fn<SetupBackend["acquire"]>(async () => replacement.executable);
    const reconnect = vi.fn<Reconnect>(async () => undefined);
    const route = await prepareSetup(
      box.agentDir,
      unexpected,
      { backend: { acquire }, description: "reviewed replacement" },
      reconnect,
    );
    expect(route.value).toBe("Repair needed");
    await expect(approve(route.screen, "Repair installation")).resolves.toMatchObject(
      repairComplete,
    );
    await expect(Promise.all(retained.map(async (file) => tree(file)))).resolves.toStrictEqual(
      bytes,
    );
    await expect(readFile(paths.installed, "utf8")).resolves.toBe(json(ledger.nextInstalled));
    await expect(readFile(paths.metadata, "utf8")).resolves.toBe(json(ledger.nextManaged));
    await expect(tree(marker)).resolves.toBeUndefined();
    expect(acquire).toHaveBeenCalledOnce();
    expect(reconnect).toHaveBeenCalledOnce();
    expect(old.calls()).toStrictEqual([]);
    expect(replacement.calls()).toStrictEqual([versionCall, lockCall(paths)]);
  });
});
