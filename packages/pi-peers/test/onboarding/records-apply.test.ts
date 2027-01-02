import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import fs, { chmod, mkdir, readFile, readdir, symlink, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { loadConfiguration } from "../../adapter/config.js";
import type { createAdapterRuntime } from "../../adapter/runtime.js";
import {
  applyLocal,
  executableDigest,
  readManaged,
  resetLocal,
  setupPaths,
} from "../../onboarding/backend.js";
import type { SetupBackend } from "../../onboarding/backend.js";
import { selectChoice } from "../../onboarding/dialog.js";
import type { Progress } from "../../onboarding/menu/forms.js";
import { MenuModel } from "../../onboarding/menu/model.js";
import type { Screen } from "../../onboarding/menu/model.js";
import type { Outcome } from "../../onboarding/menu/progress.js";
import { defaultChoices, localPlan } from "../../onboarding/plan.js";
import type { ActivatePlan } from "../../onboarding/route.js";
import { prepareSetup } from "../../onboarding/setup.js";
import {
  versionCall,
  ignore,
  json,
  sha,
  listing,
  privateFile,
  unexpected,
  backend,
  neverActivate,
  failProgress,
  matcher,
  contains,
  matches,
  tree,
  modeOf,
  unchanged,
  lockCall,
  extras,
  cacheOnly,
  setUp,
  rows,
  approve,
  isFileSnapshot,
} from "./records-support.js";
import type { Tree, Paths, Stub, Box } from "./records-support.js";
import { extensionHost, gatewayStub, sandbox, wirePeer } from "./support.js";

function includes(items: Array<unknown>) {
  return matcher(expect.arrayContaining(items));
}

function recordApplyCheckpoint(paths: Paths, stub: Stub) {
  const snapshots: Array<{
    calls: ReturnType<Stub["calls"]>;
    installed: string;
    journal: string;
    mode: number;
    published: Array<boolean>;
  }> = [];
  return {
    snapshots,
    progress: (step: string) => {
      if (step !== "Applying reviewed private configuration") {
        return;
      }
      snapshots.push({
        calls: stub.calls(),
        installed: readFileSync(paths.installed, "utf8"),
        journal: readFileSync(paths.journal, "utf8"),
        mode: statSync(paths.journal).mode & 0o777,
        published: [paths.prepared, paths.gateway, paths.metadata, paths.adapter].map((file) =>
          existsSync(file),
        ),
      });
    },
  };
}

async function seedPrivateSocketParents(box: Box, customParent: string, defaultParent: string) {
  await mkdir(customParent, { mode: 0o500 });
  await chmod(customParent, 0o500);
  box.cleanup(async () => chmod(customParent, 0o700));
  await mkdir(defaultParent, { recursive: true, mode: 0o700 });
  await privateFile(join(defaultParent, "keep"), "existing default socket folder");
  await chmod(defaultParent, 0o500);
  box.cleanup(async () => chmod(defaultParent, 0o700));
}

function reviewDetails(screen: (progress: Progress) => Screen) {
  const details = rows(screen(failProgress)).find((row) => row.label === "Review details");
  assert(details?.activation.kind === "open");
  const report = details.activation.screen();
  assert(report.kind === "report");
  return report;
}

async function withTrustedFetch<T>(
  arch: "arm64" | "ia32" | "x64",
  run: (
    setup: { prepareSetup: typeof prepareSetup },
    fetcher: ReturnType<typeof vi.fn<typeof fetch>>,
  ) => Promise<T>,
): Promise<T> {
  const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
  assert(originalArch, "missing process architecture");
  const fetcher = vi.fn<typeof fetch>(async () => {
    throw new Error("manifest offline");
  });
  vi.stubGlobal("fetch", fetcher);
  Object.defineProperty(process, "arch", { ...originalArch, value: arch });
  vi.resetModules();
  try {
    return await run(await import("../../onboarding/setup.js"), fetcher);
  } finally {
    vi.resetModules();
    vi.unstubAllGlobals();
    Object.defineProperty(process, "arch", originalArch);
  }
}

async function installStubNix(box: Box) {
  const stub = join(box.home, "nix");
  await writeFile(stub, "#!/bin/sh\necho 'nix (Nix) 2.31.0'\n", { mode: 0o700 });
  const { access, realpath } = fs;
  const redirect = <Path>(path: Path) =>
    typeof path === "string" && path.endsWith("/bin/nix") ? stub : path;
  const spies = [
    vi.spyOn(fs, "access").mockImplementation(async (path, mode) => access(redirect(path), mode)),
    vi.spyOn(fs, "realpath").mockImplementation(async (path) => realpath(redirect(path))),
  ];
  syncBuiltinESMExports();
  box.cleanup(async () => {
    for (const spy of spies) {
      spy.mockRestore();
    }
    syncBuiltinESMExports();
  });
}

const unsupportedArch = () => (process.platform === "darwin" ? "x64" : "ia32");

function publishCompetitor(file: string) {
  return (step: string) => {
    if (step.startsWith("Applying")) {
      writeFileSync(file, "external", { mode: 0o600, flag: "wx" });
    }
  };
}

async function optionalBytes(path: string) {
  const info = await tree(path);
  if (isFileSnapshot(info) && Buffer.isBuffer(info.bytes)) {
    return info.bytes.toString("utf8");
  }
  return undefined;
}

function independentPrefix<Key extends string>(
  names: ReadonlyArray<Key>,
  published: ReadonlyArray<Key>,
  owned: Readonly<Record<Key, string>>,
) {
  return names.map((key) => ({ key, bytes: published.includes(key) ? owned[key] : undefined }));
}

function expectedSetupSteps(titles: ReadonlyArray<string>, saved: boolean) {
  const [get, write, connect] = titles;
  return saved
    ? [get, "Waiting for the verified artifact", write, connect]
    : [get, "Waiting for the verified artifact"];
}

function savedSetupFacts(paths: Paths, saved: boolean, testedMachine: string) {
  return saved
    ? [
        ["Machine", testedMachine],
        ["Scope", "local"],
        ["Permissions", "none"],
        ["Config file", paths.adapter],
        ["Gateway socket", paths.socket],
      ]
    : [];
}

describe("saved Peers setup records", () => {
  test("publishes a private setup, archives it without control, and reapplies using the cached program", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const paths = setupPaths(box.agentDir);
    const plan = localPlan(defaultChoices("desk"), paths.socket);
    const acquire = vi.fn<SetupBackend["acquire"]>(async () => stub.executable);
    const adapter = json(plan.adapter);
    const gateway = json(plan.gateway);
    const sha256 = await executableDigest(stub.executable);
    const floor = extras(paths).floor;
    const checkpoint = recordApplyCheckpoint(paths, stub);
    const setup = await applyLocal(box.agentDir, plan, { acquire }, checkpoint.progress);
    expect(checkpoint.snapshots).toStrictEqual([
      {
        calls: [versionCall, lockCall(paths)],
        installed: JSON.stringify({ executable: stub.executable, sha256 }),
        journal: JSON.stringify({
          version: 1,
          adapterSha256: sha(adapter),
          gatewaySha256: sha(gateway),
        }),
        mode: 0o600,
        published: [false, false, false, false],
      },
    ]);
    expect(setup).toStrictEqual({
      version: 1,
      executable: stub.executable,
      executableSha256: sha256,
      adapterSha256: sha(adapter),
      gatewaySha256: sha(gateway),
      gatewayPath: paths.gateway,
      socketPath: paths.socket,
    });
    await expect(readFile(paths.adapter, "utf8")).resolves.toBe(adapter);
    await expect(readFile(paths.gateway, "utf8")).resolves.toBe(gateway);
    await expect(readFile(paths.metadata, "utf8")).resolves.toBe(json(setup));
    await expect(modeOf(paths.adapter)).resolves.toBe(0o600);
    await expect(modeOf(dirname(paths.socket))).resolves.toBe(0o700);
    await expect(modeOf(dirname(dirname(paths.socket)))).resolves.toBe(0o700);
    await expect(readManaged(box.agentDir, plan.adapter)).resolves.toStrictEqual(setup);
    await expect(listing(paths.directory)).resolves.not.toMatch(/pending\.json|prepared\.json/u);
    await privateFile(floor, "never delete");
    const descriptor = await tree(paths.installed);
    const backup = await resetLocal(box.agentDir);
    expect(backup).toMatch(/pi-peers\.json\.disabled-[a-f0-9]{24}$/u);
    await expect(readFile(backup, "utf8")).resolves.toBe(adapter);
    await expect(loadConfiguration(box.agentDir)).resolves.toBeUndefined();
    await expect(tree(paths.installed)).resolves.toStrictEqual(descriptor);
    await expect(readFile(floor, "utf8")).resolves.toBe("never delete");
    expect(stub.calls().slice(2)).toStrictEqual([versionCall, lockCall(paths)]);
    await expect(applyLocal(box.agentDir, plan, { acquire }, ignore)).resolves.toStrictEqual(setup);
    expect(acquire).toHaveBeenCalledOnce();
    await expect(tree(paths.installed)).resolves.toStrictEqual(descriptor);
  });

  test.each([
    { parent: "missing", prepare: ignore, mode: 0o700 },
    { parent: "already private", prepare: seedPrivateSocketParents, mode: 0o500 },
  ])(
    "fresh Apply uses the reviewed custom socket with a $parent parent and leaves the default tree alone",
    async ({ prepare, mode }) => {
      const box = await sandbox();
      const stub = await gatewayStub(box);
      const paths = setupPaths(box.agentDir);
      const parent = join(box.root, "custom");
      const socket = join(parent, "s");
      expect(Buffer.byteLength(socket)).toBeLessThan(100);
      const plan = localPlan(defaultChoices("desk"), socket);
      await prepare(box, parent, dirname(paths.socket));
      const acquire: SetupBackend["acquire"] = async () => stub.executable;

      await unchanged(join(box.home, ".pi"), async () => {
        const setup = await applyLocal(box.agentDir, plan, { acquire }, ignore);
        expect(setup.socketPath).toBe(socket);
        await expect(readFile(paths.adapter, "utf8")).resolves.toBe(
          json({ ...plan.adapter, socketPath: socket }),
        );
        await expect(readFile(paths.gateway, "utf8")).resolves.toBe(
          json({ ...plan.gateway, socketPath: socket }),
        );
        await expect(readFile(paths.metadata, "utf8")).resolves.toBe(json(setup));
        await expect(modeOf(parent)).resolves.toBe(mode);
      });
      expect(stub.calls()).toStrictEqual([versionCall, lockCall(paths)]);
    },
  );

  test("does not acquire over a prepared projection even when the orphan helper is missing", async () => {
    const { box, old, paths, plan } = await cacheOnly();
    await unlink(old.executable);
    await privateFile(paths.prepared, "{}");
    const denied = backend();
    await unchanged(box.agentDir, async () => {
      await expect(applyLocal(box.agentDir, plan, denied, ignore)).rejects.toThrow(
        "a setup did not finish",
      );
    });
    expect(denied.acquire).not.toHaveBeenCalled();
    expect(old.calls()).toStrictEqual([]);
  });

  test("a competing external adapter stops Apply and is not marked as owned for Reset", async () => {
    const { box, old, paths, plan } = await cacheOnly();
    await unlink(paths.installed);
    let competingTree: Tree;
    const acquire = vi.fn<SetupBackend["acquire"]>(async () => {
      await privateFile(paths.adapter, "external");
      competingTree = await tree(box.agentDir);
      return old.executable;
    });
    await expect(applyLocal(box.agentDir, plan, { acquire }, ignore)).rejects.toThrow(
      "already set up",
    );
    await expect(tree(box.agentDir)).resolves.toStrictEqual(competingTree);
    await expect(readFile(paths.adapter, "utf8")).resolves.toBe("external");
    await expect(tree(paths.journal)).resolves.toBeUndefined();
    await unchanged(box.agentDir, async () => {
      await expect(resetLocal(box.agentDir)).rejects.toThrow("setup never finished");
    });
  });

  test.each([
    {
      name: "success",
      acquire: async (file: string) => file,
      saved: true,
      next: /open another Pi session/iu,
    },
    {
      name: "offline",
      acquire: unexpected,
      saved: false,
      next: /settings were not changed.*try again/iu,
    },
  ])("Setup reports actual progress and persistence on $name", async ({ acquire, saved, next }) => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const paths = setupPaths(box.agentDir);
    const activated = vi.fn<() => Promise<void>>(async () => {
      await expect(readFile(paths.adapter)).resolves.toBeInstanceOf(Buffer);
    });
    const setup = await prepareSetup(box.agentDir, activated, {
      backend: {
        acquire: async (_install, progress) => {
          progress("Waiting for the verified artifact");
          return acquire(stub.executable);
        },
      },
      description: "Sandbox gateway",
    });
    const work = Promise.withResolvers<Outcome>();
    const steps: Array<string> = [];
    const titles = [
      "Getting the verified gateway",
      "Saving private configuration",
      "Starting the gateway and connecting",
    ];
    assert(setup.screen);
    const menu = new MenuModel(
      setup.screen((_title, planned, run) => {
        expect(planned).toStrictEqual(titles);
        void run((step) => steps.push(step)).then(work.resolve, work.reject);
      }),
    );
    menu.activate("machineId");
    await menu.submit("reviewed-host");
    menu.activate("permissions");
    menu.toggle("discover");
    menu.toggle("push");
    menu.back();
    menu.activate("apply");
    const outcome = await work.promise;
    expect(outcome.ok).toBe(saved);
    expect(outcome.next).toMatch(next);
    expect(steps).toStrictEqual(expectedSetupSteps(titles, saved));
    expect(activated).toHaveBeenCalledTimes(Number(saved));
    expect((await loadConfiguration(box.agentDir)) !== undefined).toBe(saved);
    await expect(tree(paths.journal)).resolves.toBeUndefined();
    expect(outcome.facts).toStrictEqual(savedSetupFacts(paths, saved, "reviewed-host"));
  });

  test("refused activation leaves the reviewed settings on disk and does not imply rollback", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const paths = setupPaths(box.agentDir);
    const activate = vi.fn<ActivatePlan>(async (plan) => {
      expect(plan.adapter).toMatchObject({ socketPath: paths.socket, scopeIds: ["local"] });
      throw new Error("The gateway rejected registration");
    });
    const route = await prepareSetup(box.agentDir, activate, {
      backend: { acquire: async () => stub.executable },
      description: "Sandbox gateway",
    });
    const outcome = await approve(route.screen, "Apply");
    expect(outcome.headline).toMatch(/settings saved but not active/iu);
    expect(outcome.next).toMatch(/choose Reconnect/iu);
    expect(outcome.technical).toContain("The gateway rejected registration");
    expect(outcome.technical).toContainEqual(expect.stringMatching(/nothing was sent twice/iu));
    expect(activate).toHaveBeenCalledTimes(1);
    await expect(loadConfiguration(box.agentDir)).resolves.toMatchObject({
      socketPath: paths.socket,
    });
    await expect(tree(paths.journal)).resolves.toBeUndefined();
  });

  test("offline acquisition leaves no configuration or journal and a clean retry can commit", async () => {
    const { box, old, paths, plan } = await cacheOnly();
    await unlink(paths.installed);
    const acquire = vi
      .fn<SetupBackend["acquire"]>(async () => old.executable)
      .mockRejectedValueOnce(new Error("offline"));
    await unchanged(box.agentDir, async () => {
      await expect(applyLocal(box.agentDir, plan, { acquire }, ignore)).rejects.toThrow("offline");
      await expect(loadConfiguration(box.agentDir)).resolves.toBeUndefined();
    });
    await expect(applyLocal(box.agentDir, plan, { acquire }, ignore)).resolves.toMatchObject({
      executable: old.executable,
    });
    expect(acquire).toHaveBeenCalledTimes(2);
  });

  test("names the missing home folder without acquiring or creating setup state", async () => {
    const box = await sandbox();
    const plan = localPlan(defaultChoices("desk"), setupPaths(box.agentDir).socket);
    box.setEnv("HOME", join(box.root, "missing"));
    const denied = backend();
    await unchanged(box.root, async () => {
      await expect(applyLocal(box.agentDir, plan, denied, ignore)).rejects.toMatchObject({
        message: "your home folder can't be found",
        fix: contains("HOME"),
      });
    });
    expect(denied.acquire).not.toHaveBeenCalled();
  });

  test.each(["print", "json"] as const)(
    "%s mode blocks Setup and Reset commands but still starts from saved settings",
    async (mode) => {
      const { box, old, config } = await setUp();
      const wire = await wirePeer(box, config.socketPath);
      const denied = backend();
      const host = extensionHost(box, {
        mode,
        hasUI: false,
        setup: { backend: denied, description: "offline" },
      });
      await host.start();
      const { frame, reply } = await wire.registration(0);
      reply({
        tag: "ok",
        value: {
          peer: {
            machineId: config.machineId,
            sessionId: frame.sessionId,
            runtimeNonce: frame.runtimeNonce,
          },
          scopeIds: config.scopeIds,
        },
      });
      await host.statuses.matching(({ text }) => text?.includes("✓") === true);
      await unchanged(box.agentDir, async () => {
        await host.command("setup");
        await host.command("reset");
        expect(host.notifications.items).toStrictEqual([
          { message: "/peers setup needs an interactive session.", level: "warning" },
          { message: "/peers reset needs an interactive session.", level: "warning" },
        ]);
      });
      expect(host.menu.dialogs).toStrictEqual([]);
      expect(host.consents.items).toStrictEqual([]);
      expect(denied.acquire).not.toHaveBeenCalled();
      expect(old.calls()).toStrictEqual([]);
    },
  );

  test("attended Setup waits for a real answer and abandonment writes nothing", async () => {
    const box = await sandbox();
    const denied = backend();
    const runtime = vi.fn<typeof createAdapterRuntime>(unexpected);
    const host = extensionHost(box, {
      setup: { backend: denied, description: "offline", runtime },
    });
    await unchanged(box.root, async () => {
      const command = host.command("setup");
      const open = await host.menu.dialog(0);
      expect(open).toMatchObject({ choices: includes(["Apply: Ready"]) });
      await expect(tree(box.agentDir)).resolves.toBeUndefined();
      expect(denied.acquire).not.toHaveBeenCalled();
      open.answer(undefined);
      const root = await host.menu.dialog(1);
      root.answer(undefined);
      await command;
      expect(host.notifications.items).toStrictEqual([
        { message: "Cancelled. Nothing was changed.", level: "info" },
      ]);
    });
    expect(runtime).not.toHaveBeenCalled();
    expect(host.consents.items).toStrictEqual([]);
  });

  test("attended RPC rejects a forged setup choice before it can select Apply", async () => {
    const box = await sandbox();
    await unchanged(box.root, async () => {
      await expect(
        selectChoice(
          {
            mode: "rpc",
            hasUI: true,
            signal: box.signal,
            ui: {
              select: async () => "forged-option",
              input: async () => undefined,
              notify: ignore,
            },
          },
          "Setup",
          ["Apply: Ready", "Back"],
        ),
      ).resolves.toBeUndefined();
    });
  });

  test("Setup does not follow or replace a dangling external adapter symlink", async () => {
    const { box, paths, plan, old } = await cacheOnly();
    const target = join(box.root, "absent-settings");
    await symlink(target, paths.adapter);
    const denied = backend();
    await unchanged(box.root, async () => {
      await expect(applyLocal(box.agentDir, plan, denied, ignore)).rejects.toThrow(
        /symbolic|link|file|ELOOP/u,
      );
      await expect(tree(target)).resolves.toBeUndefined();
    });
    expect(denied.acquire).not.toHaveBeenCalled();
    expect(old.calls()).toStrictEqual([]);
  });

  const reviewedCatalog = {
    nix: null,
    native: {
      sourceRevision: "0123456789abcdef0123456789abcdef01234567",
      version: "0.1.0",
      manifestSha256: "c".repeat(64),
    },
  };

  test("Apply requests the reviewed native release, not the shipped pin, and stops on manifest failure", async () => {
    const box = await sandbox();
    const paths = setupPaths(box.agentDir);
    const activate = neverActivate();
    await withTrustedFetch("arm64", async (module, fetcher) => {
      const route = await module.prepareSetup(box.agentDir, activate, undefined, undefined, {
        catalog: reviewedCatalog,
      });
      const screen = route.screen;
      assert(screen, "Setup did not open");
      const report = reviewDetails(screen);
      expect(report.lines().join("\n")).toContain(
        `Acquire 0.1.0 from reviewed native source ${reviewedCatalog.native.sourceRevision}, artifact manifest SHA256 ${reviewedCatalog.native.manifestSha256}`,
      );
      expect(fetcher).not.toHaveBeenCalled();
      const result = await approve(screen, "Apply");
      expect(result).toMatchObject({
        ok: false,
        headline: contains("Setup failed"),
      });
      expect(fetcher).toHaveBeenCalledExactlyOnceWith(
        "https://github.com/mich-murphy/pi-extensions/releases/download/pi-gateway-v0.1.0/manifest.json",
        expect.any(Object),
      );
    });
    expect(activate).not.toHaveBeenCalled();
    await expect(readdir(box.agentDir)).resolves.toStrictEqual(["pi-peers"]);
    const roots = await readdir(paths.directory);
    expect(roots).toStrictEqual([matches(/^install-[a-f0-9]{24}$/u)]);
    await Promise.all(
      roots.map(async (folder) =>
        expect(readdir(join(paths.directory, folder))).resolves.toStrictEqual([]),
      ),
    );
  });

  test.each([
    {
      name: "no native fallback",
      native: null,
      clause: "; no published native fallback is available",
    },
    {
      name: "the native fallback that Apply also authorizes",
      native: reviewedCatalog.native,
      clause: `; if Nix is unusable/build fails, this Apply also authorizes verified native fallback 0.1.0 source ${reviewedCatalog.native.sourceRevision} manifest SHA256 ${reviewedCatalog.native.manifestSha256}`,
    },
  ])("the Nix review names the pin and $name", async ({ native, clause }) => {
    const box = await sandbox();
    await installStubNix(box);
    const nix = {
      version: "0.2.0",
      sourceRevision: "b".repeat(40),
      narHash: `sha256-${Buffer.alloc(32).toString("base64")}`,
    };
    const activate = neverActivate();
    await withTrustedFetch("arm64", async (module, fetcher) => {
      const route = await module.prepareSetup(box.agentDir, activate, undefined, undefined, {
        catalog: { nix, native },
      });
      assert(route.screen, "Setup did not open");
      expect(reviewDetails(route.screen).lines().join("\n")).toContain(
        `Acquire 0.2.0 from reviewed nix source ${nix.sourceRevision}, source NAR hash ${nix.narHash}${clause}. Private dedicated install, no shell profile or OS service registration.`,
      );
      expect(fetcher).not.toHaveBeenCalled();
    });
    expect(activate).not.toHaveBeenCalled();
  });

  test("Setup can review and reuse a verified cached program with no published release", async () => {
    const { box, paths, old, descriptor } = await cacheOnly();
    const activate = vi.fn<ActivatePlan>(async () => undefined);
    const route = await prepareSetup(box.agentDir, activate, undefined, undefined, {
      catalog: { nix: null, native: null },
    });
    assert(route.screen);
    const review = reviewDetails(route.screen).lines().join("\n");
    expect(review).toContain(`Reuse existing setup executable ${old.executable}`);
    expect(review).toContain("verified against its recorded SHA256");
    expect(review).toMatch(/config-generation-v1.*no download/iu);
    expect(activate).not.toHaveBeenCalled();
    const result = await approve(route.screen, "Apply");
    expect(result.ok).toBe(true);
    expect(activate).toHaveBeenCalledTimes(1);
    const record: unknown = JSON.parse(await readFile(paths.metadata, "utf8"));
    expect(record).toMatchObject({
      executable: old.executable,
      executableSha256: descriptor.sha256,
    });
    await expect(tree(paths.journal)).resolves.toBeUndefined();
  });

  test.each([
    {
      name: "a separately reviewed native fallback",
      native: reviewedCatalog.native,
      download: 1,
      progress: ["Using the verified download instead"],
      next: /check your internet connection/iu,
    },
    {
      name: "no fallback",
      native: null,
      download: 0,
      progress: [],
      next: /settings were not changed/iu,
    },
  ])(
    "Apply with unusable Nix tries only $name",
    async ({ native, download, progress: fallback, next }) => {
      const box = await sandbox();
      await installStubNix(box);
      const paths = setupPaths(box.agentDir);
      const activate = neverActivate();
      const nix = {
        version: "0.2.0",
        sourceRevision: "b".repeat(40),
        narHash: `sha256-${Buffer.alloc(32).toString("base64")}`,
      };
      await withTrustedFetch("arm64", async (module, fetcher) => {
        const route = await module.prepareSetup(box.agentDir, activate, undefined, undefined, {
          catalog: { nix, native },
        });
        const screen = route.screen;
        assert(screen);
        const steps: Array<string> = [];
        const outcome = await approve(
          (run) =>
            screen((title, plan, work) => {
              run(title, plan, async () => work((step) => steps.push(step)));
            }),
          "Apply",
        );
        expect(outcome.ok).toBe(false);
        expect(outcome.next).toMatch(next);
        expect(steps).toStrictEqual([
          "Getting the verified gateway",
          "Getting the verified gateway",
          ...fallback,
        ]);
        expect(fetcher).toHaveBeenCalledTimes(download);
      });
      expect(activate).not.toHaveBeenCalled();
      await expect(tree(paths.adapter)).resolves.toBeUndefined();
      await expect(tree(paths.journal)).resolves.toBeUndefined();
      const roots = await readdir(paths.directory);
      expect(roots).toStrictEqual([matches(/^install-[a-f0-9]{24}$/u)]);
      await expect(readdir(join(paths.directory, String(roots[0])))).resolves.toStrictEqual([]);
    },
  );

  test("unsupported architecture has no ready Apply, no fetch and no setup state", async () => {
    const box = await sandbox();
    const activate = neverActivate();
    await unchanged(box.agentDir, async () => {
      await withTrustedFetch(unsupportedArch(), async (module, fetcher) => {
        const route = await module.prepareSetup(box.agentDir, activate, undefined, undefined, {
          catalog: reviewedCatalog,
        });
        expect(
          rows(route.screen?.(failProgress)).find((item) => item.label === "Apply"),
        ).toMatchObject({
          value: contains("Blocked"),
          activation: { kind: "none" },
        });
        expect(route.cancelled()).toMatchObject({
          level: "warning",
          message: contains("Setup unavailable"),
        });
        expect(fetcher).not.toHaveBeenCalled();
      });
    });
    expect(activate).not.toHaveBeenCalled();
  });

  test("pinned acquisition identifies a writable install ancestor and tells the user how to fix it", async () => {
    const box = await sandbox();
    await mkdir(box.agentDir, { mode: 0o700 });
    const paths = setupPaths(box.agentDir);
    await mkdir(paths.directory, { mode: 0o700 });
    await chmod(box.agentDir, 0o770);
    const activate = neverActivate();
    await unchanged(box.agentDir, async () => {
      await withTrustedFetch("arm64", async (module, fetcher) => {
        const route = await module.prepareSetup(box.agentDir, activate, undefined, undefined, {
          catalog: reviewedCatalog,
        });
        assert(route.screen, "Setup did not open");
        const result = await approve(route.screen, "Apply");
        expect(result).toMatchObject({
          ok: false,
          headline: `✗ Setup failed: ${box.agentDir} is writable by other users`,
          next: contains(`chmod go-w ${box.agentDir}`),
        });
        expect(fetcher).not.toHaveBeenCalled();
      });
    });
    expect(activate).not.toHaveBeenCalled();
  });

  test("Apply rechecks the acquired program digest after the helper takes its lock", async () => {
    const box = await sandbox();
    const next = await gatewayStub(box);
    const settings = `${next.executable}.settings`;
    await privateFile(
      settings,
      `if [ "$1" = --setup-lock ]; then printf '\\n' >> "$0"; fi\n${await readFile(settings, "utf8")}`,
    );
    const paths = setupPaths(box.agentDir);
    await mkdir(paths.directory, { recursive: true, mode: 0o700 });
    const plan = localPlan(defaultChoices("desk"), paths.socket);
    const acquire = vi.fn<SetupBackend["acquire"]>(async () => next.executable);
    await unchanged(box.agentDir, async () => {
      await expect(applyLocal(box.agentDir, plan, { acquire }, ignore)).rejects.toThrow(
        "the downloaded gateway changed before it was used",
      );
    });
    expect(next.calls()).toStrictEqual([versionCall, lockCall(paths)]);
  });

  test.each([
    { stage: "prepared", published: ["prepared"] },
    { stage: "gateway", published: ["prepared", "gateway"] },
    { stage: "metadata", published: ["prepared", "gateway", "metadata"] },
    { stage: "adapter", published: ["prepared", "gateway", "metadata", "adapter"] },
  ] as const)(
    "Apply publishes create-only files in order and preserves competing $stage bytes",
    async ({ stage, published }) => {
      const box = await sandbox();
      const stub = await gatewayStub(box);
      const paths = setupPaths(box.agentDir);
      const plan = localPlan(defaultChoices("desk"), paths.socket);
      const expected = {
        version: 1,
        executable: stub.executable,
        executableSha256: await executableDigest(stub.executable),
        adapterSha256: sha(json(plan.adapter)),
        gatewaySha256: sha(json(plan.gateway)),
        gatewayPath: paths.gateway,
        socketPath: paths.socket,
      };
      const owned = {
        prepared: JSON.stringify({
          adapterSha256: expected.adapterSha256,
          gatewaySha256: expected.gatewaySha256,
        }),
        gateway: json(plan.gateway),
        metadata: json(expected),
        adapter: json(plan.adapter),
        [stage]: "external",
      };
      const acquire = vi.fn<SetupBackend["acquire"]>(async () => stub.executable);
      await expect(
        applyLocal(box.agentDir, plan, { acquire }, publishCompetitor(paths[stage])),
      ).rejects.toThrow("EEXIST");
      const projectionNames = ["prepared", "gateway", "metadata", "adapter"] as const;
      const actual = await Promise.all(
        projectionNames.map(async (key) => ({ key, bytes: await optionalBytes(paths[key]) })),
      );
      const expectedFiles = independentPrefix(projectionNames, published, owned);
      expect(actual).toStrictEqual(expectedFiles);
      await expect(listing(box.agentDir)).resolves.not.toMatch(/\.staged-|\.previous-/u);
      const pending: unknown = JSON.parse(await readFile(paths.journal, "utf8"));
      expect(pending).toStrictEqual({
        version: 1,
        adapterSha256: expected.adapterSha256,
        gatewaySha256: expected.gatewaySha256,
      });
      expect(stub.calls()).toStrictEqual([versionCall, lockCall(paths)]);
    },
  );
});
