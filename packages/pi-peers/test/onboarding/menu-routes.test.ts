import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { Hegel } from "@hegeldev/hegel";
import { oneOf, sampledFrom, text as arbitraryText } from "@hegeldev/hegel/generators";
import { describe, expect, test, vi } from "vitest";
import { propertySettings, propertyTimeout } from "../../../../test-support/hegel-settings.js";
import { setupPaths } from "../../onboarding/backend.js";
import {
  GATEWAY_LOCAL_SETUP_CAPABILITIES,
  GATEWAY_MANAGED_CAPABILITY,
} from "../../onboarding/catalog.js";
import type { GatewayCatalog } from "../../onboarding/catalog.js";
import { digest } from "../../onboarding/files.js";
import { dialogs } from "../../onboarding/menu/dialogs.ts";
import type { Progress } from "../../onboarding/menu/forms.js";
import { defaultChoices, localPlan } from "../../onboarding/plan.js";
import { linkedPlan } from "../../onboarding/remote.js";
import { repairRoute, updateRoute } from "../../onboarding/repair.js";
import type { ActivatePlan } from "../../onboarding/route.js";
import { prepareSetup } from "../../onboarding/setup.js";
import { manageRoute } from "../../onboarding/upgrade.js";
import { approve, drive, reviewText, setupReport } from "./records-support.js";
import {
  extensionHost,
  gatewayStub,
  sandbox,
  seedManaged,
  terminalMenu,
  wirePeer,
} from "./support.js";
import { answer } from "./terminal-menu.ts";

function effects(description = "Verified gateway pin 0.4.9 and native fallback pin 0.4.9") {
  const acquire = vi.fn<() => Promise<string>>(async () => {
    throw new Error("unexpected acquisition");
  });
  const activate = vi.fn<() => never>();
  const restart = vi.fn<() => never>();
  return { acquire, activate, restart, supplied: { backend: { acquire }, restart, description } };
}

const installedRelease = "8.1.0";
const newerNativePin = {
  version: "8.2.0",
  sourceRevision: "1234567890abcdef1234567890abcdef12345678",
  manifestSha256: "1f".repeat(32),
};

async function snapshotTree(root: string) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const recorded = await Promise.all(
    entries.map(async (entry) => {
      const absolute = join(entry.parentPath, entry.name);
      const path = relative(root, absolute);
      if (entry.isFile()) {
        return { path, kind: "file", bytes: await readFile(absolute) };
      }
      if (entry.isSymbolicLink()) {
        return { path, kind: "link", target: await readlink(absolute) };
      }
      return { path, kind: entry.isDirectory() ? "directory" : "other" };
    }),
  );
  return recorded.toSorted((left, right) => left.path.localeCompare(right.path));
}

async function nativeCatalogManage(version: string) {
  const box = await sandbox();
  const stub = await gatewayStub(box, { version: { release: installedRelease } });
  await seedManaged(box, stub.executable);
  const tree = async () =>
    Promise.all([snapshotTree(box.agentDir), snapshotTree(join(box.home, ".pi"))]);
  const before = await tree();
  const catalog: GatewayCatalog = { nix: null, native: { ...newerNativePin, version } };
  const activate = vi.fn<ActivatePlan>();
  const progress = vi.fn<Progress>();
  const consented = vi.fn<(action: string) => void>();
  const route = await prepareSetup(box.agentDir, activate, undefined, undefined, { catalog });
  return {
    route,
    expectReadOnly: async () => {
      await expect(tree()).resolves.toStrictEqual(before);
      expect(stub.calls().filter(([arg]) => arg !== "--version")).toStrictEqual([]);
      expect(activate).not.toHaveBeenCalled();
      expect(progress).not.toHaveBeenCalled();
      expect(consented).not.toHaveBeenCalled();
    },
  };
}

describe("Peers menu routes", () => {
  test(
    "Configured menu walks dispatch only the consent belonging to the active route",
    { timeout: propertyTimeout(5000) },
    async () => {
      await expectConfiguredWalks();
    },
  );

  test.each(["reconnect", "reset"] as const)(
    "Configured root %s authorizes only its matching work",
    async (action) => {
      await expectRootConsent(action);
    },
  );

  test("A newer native catalog pin is offered and disclosed without acquiring it or changing saved setup", async () => {
    const { route, expectReadOnly } = await nativeCatalogManage(newerNativePin.version);
    expect(route.value).toBe("Update available");
    expect(route.description).toContain("Gateway 8.2.0 is available; 8.1.0 is installed.");
    const { prompts } = await drive(route.open, ["Update gateway", "Back"]);
    expect(prompts[0]?.choices).toContain("Update gateway");
    expect(prompts.find(({ choices }) => choices.includes("Update"))?.choices).toStrictEqual([
      "Back",
      "Update",
    ]);
    const { version, sourceRevision, manifestSha256 } = newerNativePin;
    expect(reviewText(prompts)).toContain(
      `Acquire ${version} from reviewed native source ${sourceRevision}, artifact manifest SHA256 ${manifestSha256}.`,
    );
    await expectReadOnly();
  });

  test("An equal native catalog pin leaves Manage without offering an update", async () => {
    const { route, expectReadOnly } = await nativeCatalogManage(installedRelease);
    expect(route.value).toBe("Manage");
    const { prompts } = await drive(route.open, ["Apply: No changes", "Back"]);
    expect(prompts[0]?.choices).not.toContain("Update gateway");
    expect(reviewText(prompts)).toContain("Apply is not ready: No changes");
    await expectReadOnly();
  });

  test("Linked Manage previews only ready edits and saves the reviewed local grants without changing identity", async () => {
    await expectLinkedEdit();
  });

  test("Fresh Review discloses account scope, source, files, socket, lifecycle and message risk before consent", async () => {
    await expectDisclosure();
  });

  test.each([100, 101])(
    "A %i-byte default socket path gates the custom Socket field",
    async (bytes) => {
      await expectDefaultSocketBytes(bytes);
    },
  );

  test("No verified source leaves fresh Setup blocked before consent", async () => {
    await expectUnavailableSource();
  });

  test.each(["appears", "disappears"] as const)(
    "Apply refuses to save if a shared socket %s after review",
    async (when) => {
      await expectSocketChanged(when);
    },
  );

  test.each(["before archive", "after first archive", "prepared", "reset", "pending"] as const)(
    "Setup offers no work with an interrupted %s record",
    async (interruption) => {
      await expectInterruptedRoute(interruption);
    },
  );

  test("A handwritten adapter and a missing HOME never enter guided Apply", async () => {
    const box = await sandbox();
    const { activate, acquire, supplied } = effects();
    const paths = setupPaths(box.agentDir);
    const bytes = JSON.stringify(localPlan(defaultChoices("desk"), paths.socket).adapter);
    await mkdir(dirname(paths.adapter), { recursive: true, mode: 0o700 });
    await writeFile(paths.adapter, bytes, { mode: 0o600 });
    const route = await prepareSetup(box.agentDir, activate, supplied);
    expect(route.value).toBe("Managed outside setup");
    const outside = await setupReport(route);
    expect(outside).toContain("pi-peers.json was written by hand");
    expect(outside).toMatch(/written by hand.*won't change it/su);
    expect(outside).toMatch(/edit the file yourself.*choose Reconnect/su);
    expect(outside).toMatch(/external and linked configurations are never overwritten/u);
    box.setEnv("HOME", join(box.root, "missing-home"));
    const missing = await prepareSetup(box.agentDir, activate, supplied);
    expect(missing.value).toBe("Blocked");
    const blocked = await setupReport(missing);
    expect(missing.description).toMatch(/can't continue.*your home folder/u);
    expect(blocked).toMatch(/can't continue.*your home folder/u);
    expect(blocked).toMatch(/Next:.*HOME.*reopen Pi/u);
    await expect(readFile(paths.adapter, "utf8")).resolves.toBe(bytes);
    expect(acquire).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });

  test("A damaged private install record names the recovery paths without leaking its bytes", async () => {
    const box = await sandbox();
    const activate = vi.fn<() => never>();
    const paths = setupPaths(box.agentDir);
    await mkdir(paths.directory, { recursive: true, mode: 0o700 });
    await chmod(paths.directory, 0o700);
    await writeFile(paths.installed, "not json SECRET-TOKEN-4f2a", { mode: 0o600 });
    const route = await prepareSetup(box.agentDir, activate, undefined, undefined, {
      catalog: { nix: null, native: null },
    });
    const text = await setupReport(route);
    expect(route.value).toBe("Blocked");
    expect(text).toContain("the record of the installed gateway program is damaged");
    expect(text).toContain(paths.directory);
    expect(text).toContain(paths.adapter);
    expect(text).toContain("aside if they exist, then reopen Pi");
    expect(text).not.toContain("SECRET-TOKEN-4f2a");
    expect(activate).not.toHaveBeenCalled();
  });
  test("A retired link that needs a newer gateway opens explicit Repair instead of Link", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box, {
      version: { capabilities: [GATEWAY_MANAGED_CAPABILITY, ...GATEWAY_LOCAL_SETUP_CAPABILITIES] },
    });
    const base = localPlan(defaultChoices("desk"), setupPaths(box.agentDir).socket);
    const { paths } = await seedManaged(box, stub.executable, {
      plan: {
        ...base,
        gateway: {
          ...base.gateway,
          remote: {
            machineId: "laptop",
            endpoint: { mode: "listen", address: "100.64.0.1:7443" },
            privateKey: "/private/owned/key",
            peerPublicKey: "a".repeat(64),
          },
        },
      },
    });
    const bytes = await readFile(paths.gateway);
    const { activate, acquire, supplied } = effects();
    const route = await prepareSetup(box.agentDir, activate, supplied);
    const { prompts, acted } = await drive(route.open, [
      "Continue",
      "Link a remote computer",
      "Back",
    ]);
    expect(acted).toBe(false);
    expect(reviewText(prompts)).toMatch(/retired certificates or keys.*Old certificate folders/su);
    expect(reviewText(prompts)).toContain(
      "Linking a remote computer needs a newer gateway program",
    );
    expect(prompts.find(({ choices }) => choices.includes("Repair"))?.choices).toStrictEqual([
      "Back",
      "Repair",
    ]);
    await expect(readFile(paths.gateway)).resolves.toStrictEqual(bytes);
    expect(activate).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
  });
});

async function expectConfiguredWalks() {
  const box = await sandbox();
  const stub = await gatewayStub(box);
  const { acquire, activate, restart, supplied } = effects();
  const control = { running: undefined, restart };
  const plan = linkedPlan(localPlan(defaultChoices("laptop"), setupPaths(box.agentDir).socket), {
    mode: "listen",
    address: "100.64.0.1:7443",
  });
  await seedManaged(box, stub.executable, { plan });
  const update = await updateRoute(box.agentDir, "0.9.0", async () => supplied, control, undefined);
  expect(update).toMatchObject({ installed: "0.1.0", pinned: "0.9.0" });
  const manage = await manageRoute(
    box.agentDir,
    activate,
    undefined,
    control,
    undefined,
    undefined,
    update,
  );
  const actions = [
    ["Keep and reconnect", [], "Reconnect"],
    ["Activate saved configuration", [], "Activate"],
    ["Link a remote computer", ["Link: Ready"], "Link"],
    ["Remove the remote link", [], "Remove link"],
    ["Update gateway", [], "Update"],
  ] as const;
  for (const [opening, choice, action] of actions) {
    const run = vi.fn<Progress>().mockResolvedValue(true);
    const cancel = await drive(manage, [opening, ...choice, "Back"], run);
    expect(cancel.acted).toBe(false);
    expect(run).not.toHaveBeenCalled();
    const approved = await drive(manage, [opening, ...choice, action], run);
    expect(approved.acted).toBe(true);
    expect(run.mock.calls.map(([consent]) => consent)).toStrictEqual([action]);
  }
  await stub.configure({ version: { capabilities: [] } });
  const ready = await repairRoute(box.agentDir, async () => supplied);
  const blocked = await repairRoute(box.agentDir, async () => ({
    description: "no verified gateway source",
  }));
  const run = vi.fn<Progress>().mockResolvedValue(true);
  const unavailable = await drive(blocked?.open, ["Back"], run);
  expect(unavailable.acted).toBe(false);
  expect(run).not.toHaveBeenCalled();
  const approved = await drive(ready?.open, ["Repair"], run);
  expect(approved.acted).toBe(true);
  expect(run.mock.calls.map(([consent]) => consent)).toStrictEqual(["Repair"]);
  assert(manage !== undefined && ready !== undefined && blocked !== undefined);
  await new Hegel(async (tc) => {
    const route = tc.draw(
      sampledFrom([
        ...actions.map(([opening, choices, consent]) => ({
          flow: manage,
          options: [opening, ...choices],
          consent,
          ready: true,
        })),
        { flow: ready.open, options: [], consent: "Repair", ready: true },
        { flow: blocked.open, options: [], consent: "Repair", ready: false },
      ]),
    );
    const reply = tc.draw(
      oneOf(
        sampledFrom(["Back", undefined, ...actions.map((action) => action[2]), "Repair"]),
        arbitraryText(),
      ),
    );
    const responses = [...route.options, reply];
    const dialog = dialogs({
      select: async (_title, options) =>
        options.includes("Next page") ? "Next page" : responses.shift(),
      input: async () => undefined,
    });
    const dispatch = vi.fn<Progress>().mockResolvedValue(true);
    const permitted = route.ready && reply === route.consent;
    await expect(route.flow(dialog, dispatch)).resolves.toBe(permitted);
    expect(dispatch.mock.calls.map(([consent]) => consent)).toStrictEqual(
      permitted ? [route.consent] : [],
    );
  })
    .settings(propertySettings(200))
    .run();
  expect(acquire).not.toHaveBeenCalled();
  expect(activate).not.toHaveBeenCalled();
  expect(restart).not.toHaveBeenCalled();
}

async function expectRootConsent(action: "reconnect" | "reset") {
  const box = await sandbox();
  const stub = await gatewayStub(box);
  const { paths } = await seedManaged(box, stub.executable);
  const { supplied, acquire, restart } = effects();
  const host = extensionHost(box, { setup: supplied });
  const command = host.command("");
  const root = await host.menu.screen(0);
  root.answer(action === "reset" ? "Reset" : "Reconnect");
  const permission = await host.menu.screen(1);
  expect(host.consents.items).toStrictEqual([]);
  expect(permission).toMatchObject({
    permission: true,
    choices: ["Back", action === "reset" ? "Turn off peers" : "Reconnect"],
  });
  permission.answer("Back");
  await answer(host.menu, 2, undefined);
  await command;
  expect(host.consents.items).toStrictEqual([]);
  expect(host.reports.items).toStrictEqual([]);
  expect(acquire).not.toHaveBeenCalled();
  expect(restart).not.toHaveBeenCalled();
  await expect(stat(paths.adapter)).resolves.toBeDefined();
}

async function expectLinkedEdit() {
  const box = await sandbox();
  const stub = await gatewayStub(box);
  const endpoint = { mode: "listen", address: "100.64.0.1:7443" } as const;
  const { paths } = await seedManaged(box, stub.executable, {
    plan: linkedPlan(
      localPlan(defaultChoices("laptop"), setupPaths(box.agentDir).socket),
      endpoint,
    ),
  });
  const trace: Array<string> = [];
  const { acquire, restart } = effects();
  const activate = vi.fn<ActivatePlan>(async () => {
    trace.push("activate");
  });
  const open = await manageRoute(box.agentDir, activate, vi.fn<() => never>(), {
    running: undefined,
    restart,
  });
  if (open === undefined) {
    throw new Error("Expected linked Manage");
  }
  const preview = await drive(open, [
    "Apply: No changes",
    "Back",
    "Linked identity (fixed)",
    "Back",
  ]);
  const unchanged = reviewText(preview.prompts);
  expect(unchanged).toContain("linked over Tailscale (listening on 100.64.0.1:7443)");
  expect(unchanged).toContain("Apply is not ready: No changes");
  expect(unchanged).not.toContain("Machine: laptop; scope: local;");
  expect(unchanged).not.toContain("Same-machine grants:");
  expect(unchanged).toContain("must match this computer's tailnet name");
  expect(unchanged).toContain("your tailnet policy grants name this scope");
  const disclosure = await drive(open, [
    "Permissions: 2 of 2 on",
    "push: On — Send messages to this session (can wake the model at provider cost)",
    "Back",
    "Apply: Ready",
    "Back",
  ]);
  const reviewed = reviewText(disclosure.prompts);
  expect(reviewed).not.toContain("Apply is not ready");
  expect(reviewed).toContain("Machine: laptop; scope: local; label: laptop");
  expect(reviewed).toContain("Same-machine grants: discover");
  expect(reviewed).toContain("Your tailnet policy, not these permissions, decides");
  expect(trace).toStrictEqual([]);
  expect(stub.calls()).toStrictEqual([]);
  const result = await approve(open, "Apply");
  expect(result.ok).toBe(true);
  expect(trace).toStrictEqual(["activate"]);
  expect(activate).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(), true);
  const saved = JSON.parse(await readFile(paths.gateway, "utf8")) as unknown;
  expect(saved).toStrictEqual({
    machineId: "laptop",
    scopeIds: ["local"],
    socketPath: paths.socket,
    remote: { endpoint },
    policies: [{ machineId: "laptop", scopeId: "local", permissions: ["discover"] }],
  });
  expect(acquire).not.toHaveBeenCalled();
  expect(restart).not.toHaveBeenCalled();
}

async function expectDisclosure() {
  const box = await sandbox();
  const { acquire, activate, supplied } = effects();
  const paths = setupPaths(box.agentDir);
  const route = await prepareSetup(box.agentDir, activate, supplied);
  expect(route.value).toBe("Set up");
  const initial = await drive(route.open);
  const machine = initial.prompts[0]?.choices.find((label) => label.startsWith("Machine: "));
  assert(machine !== undefined);
  const review = await drive(route.open, [machine, "review-host", "Apply: Ready", "Back"]);
  const disclosures = reviewText(
    review.prompts.filter(({ title }) => title.startsWith("Review Apply")),
  ).split("\n");
  const headings = [
    "Enable participation for this user-agent directory",
    "Machine:",
    "Same-machine grants:",
    "Remote:",
    "Other participating Pi sessions",
    "The first participating Pi session starts the shared gateway",
    "Platform:",
    supplied.description,
    "Private files:",
    "Owned directory ",
    "Socket:",
    "No pre-existing shared socket observed.",
    "Apply acquires a verified gateway",
  ];
  expect(
    disclosures
      .map((line) => headings.find((heading) => line.startsWith(heading)))
      .filter((line) => line !== undefined),
  ).toStrictEqual(headings);
  const text = disclosures.join(" ").replaceAll(/\s+/gu, " ");
  const { directory, ...files } = paths;
  expect(text).toContain(directory);
  for (const file of Object.values(files)) {
    expect(text).toContain(file);
  }
  for (const phrase of [
    "Machine: review-host; scope: local; label:",
    "Same-machine grants: discover, push",
    "account-wide",
    "account UID",
    "Platform:",
    supplied.description,
    "No pre-existing shared socket",
    "no TCP listener",
    "No login/boot auto-start",
    "Session inboxes are volatile",
    "Peer content is untrusted",
    "incur provider usage",
    "whole transcript",
    "execute patches",
    "filesystem access",
    "older than an hour",
    "unless a setup, reset or repair is unfinished",
    "newest 20",
    "older than 14 days",
    "No existing directory is chmodded",
    ".previous-*",
    ".disabled-*",
    "no previous copy is kept",
    "reset never deletes keys",
  ]) {
    expect(text).toContain(phrase);
  }
  expect(acquire).not.toHaveBeenCalled();
  expect(activate).not.toHaveBeenCalled();
  await expect(stat(box.agentDir)).rejects.toMatchObject({ code: "ENOENT" });
}

async function expectDefaultSocketBytes(bytes: number) {
  const box = await sandbox();
  const length = Buffer.byteLength(setupPaths(box.agentDir).socket);
  const padding = "x".repeat(bytes - length);
  const home = `${box.home}${padding}`;
  await mkdir(home, { mode: 0o700, recursive: true });
  box.setEnv("HOME", home);
  expect(Buffer.byteLength(setupPaths(box.agentDir).socket)).toBe(bytes);
  const { activate, supplied } = effects();
  const route = await prepareSetup(box.agentDir, activate, supplied);
  const { prompts } = await drive(route.open);
  expect(prompts[0]?.choices.includes("Socket: Required")).toBe(bytes === 101);
  expect(prompts[0]?.choices).toContain(bytes === 101 ? "Apply: Missing: Socket" : "Apply: Ready");
}

async function expectUnavailableSource() {
  const box = await sandbox();
  const { activate } = effects();
  const route = await prepareSetup(box.agentDir, activate, undefined, undefined, {
    catalog: { nix: null, native: null },
  });
  const { prompts, acted } = await drive(route.open, [
    "Apply: Blocked: no verified gateway download for this platform",
    "Back",
  ]);
  expect(acted).toBe(false);
  expect(reviewText(prompts)).toContain("See the pi-peers README for manual setup.");
  expect(activate).not.toHaveBeenCalled();
  await expect(stat(box.agentDir)).rejects.toMatchObject({ code: "ENOENT" });
}

async function expectSocketChanged(when: "appears" | "disappears") {
  const box = await sandbox();
  const paths = setupPaths(box.agentDir);
  const { acquire, activate, supplied } = effects();
  const initially = when === "disappears" ? await wirePeer(box, paths.socket) : undefined;
  const host = extensionHost(box, { setup: supplied });
  const menu = terminalMenu();
  const work = host.command("setup", menu);
  await answer(menu, 0, "Apply: Ready");
  const review = await menu.screen(1);
  expect(review.title).toContain(
    when === "appears"
      ? "No pre-existing shared socket"
      : "A pre-existing shared socket is present",
  );
  if (initially === undefined) {
    await wirePeer(box, paths.socket);
  } else {
    await initially.close();
  }
  review.answer("Apply");
  await work;
  expect(host.consents.items).toStrictEqual(["Apply"]);
  const result = await menu.screen(2);
  expect(result.title).toContain(
    "✗ Setup failed: the gateway started or stopped since you reviewed",
  );
  expect(result.title).toContain("Next: Nothing was changed.");
  expect(acquire).not.toHaveBeenCalled();
  expect(activate).not.toHaveBeenCalled();
  await expect(stat(box.agentDir)).rejects.toMatchObject({ code: "ENOENT" });
}

async function expectInterruptedRoute(
  interruption: "before archive" | "after first archive" | "prepared" | "reset" | "pending",
) {
  const box = await sandbox();
  const stub = await gatewayStub(box);
  const { paths, setup } = await seedManaged(box, stub.executable);
  if (interruption === "before archive" || interruption === "after first archive") {
    const entries = [
      {
        path: paths.adapter,
        backup: `${paths.adapter}.disabled-1234`,
        sha256: setup.adapterSha256,
      },
      {
        path: paths.gateway,
        backup: `${paths.gateway}.disabled-1234`,
        sha256: setup.gatewaySha256,
      },
      {
        path: paths.metadata,
        backup: `${paths.metadata}.disabled-1234`,
        sha256: digest(await readFile(paths.metadata)),
      },
    ];
    await writeFile(join(paths.directory, "reset.json"), JSON.stringify(entries), {
      mode: 0o600,
    });
    if (interruption === "after first archive") {
      await rename(paths.adapter, `${paths.adapter}.disabled-1234`);
    }
  } else if (interruption === "pending") {
    await unlink(paths.adapter);
    await writeFile(
      paths.journal,
      JSON.stringify({
        version: 1,
        adapterSha256: setup.adapterSha256,
        gatewaySha256: setup.gatewaySha256,
      }),
      { mode: 0o600 },
    );
  } else {
    await writeFile(join(paths.directory, `${interruption}.json`), "{}", { mode: 0o600 });
  }
  const { activate, acquire, supplied } = effects();
  const route = await prepareSetup(box.agentDir, activate, supplied);
  expect(route.value).toBe("Interrupted");
  expect(route.configured).toBe(true);
  expect(route.description).toMatch(/interrupted/u);
  const report = await setupReport(route);
  expect(report).toContain("Next: choose Reset to turn peers off, then Setup to start again.");
  expect(report).toMatch(
    /A previous setup or reset did not finish.*keys were kept.*choose Reset/su,
  );
  expect(report).toMatch(/interrupted setup record exists/u);
  expect(acquire).not.toHaveBeenCalled();
  expect(activate).not.toHaveBeenCalled();
  expect(stub.calls()).toStrictEqual([]);
}
