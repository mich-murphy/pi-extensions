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
import { arrays, booleans, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test, vi } from "vitest";
import {
  assertHegel,
  propertySettings,
  propertyTimeout,
} from "../../../../test-support/hegel-settings.js";
import { setupPaths } from "../../onboarding/backend.js";
import {
  GATEWAY_LOCAL_SETUP_CAPABILITIES,
  GATEWAY_MANAGED_CAPABILITY,
} from "../../onboarding/catalog.js";
import type { GatewayCatalog } from "../../onboarding/catalog.js";
import { digest } from "../../onboarding/files.js";
import type { Progress } from "../../onboarding/menu/forms.js";
import { MenuModel } from "../../onboarding/menu/model.js";
import type { Screen } from "../../onboarding/menu/model.js";
import { peersMenu } from "../../onboarding/menu/root.js";
import { defaultChoices, localPlan } from "../../onboarding/plan.js";
import { linkedPlan } from "../../onboarding/remote.js";
import { repairRoute, updateRoute } from "../../onboarding/repair.js";
import type { ActivatePlan, SetupRoute } from "../../onboarding/route.js";
import { prepareSetup } from "../../onboarding/setup.js";
import { manageRoute } from "../../onboarding/upgrade.js";
import { gatewayStub, sandbox, seedManaged, wirePeer } from "./support.js";

function effects(description = "Verified gateway pin 0.4.9 and native fallback pin 0.4.9") {
  const acquire = vi.fn<() => Promise<string>>(async () => {
    throw new Error("unexpected acquisition");
  });
  const activate = vi.fn<() => never>();
  const restart = vi.fn<() => never>();
  return { acquire, activate, restart, supplied: { backend: { acquire }, restart, description } };
}

function rows(model: MenuModel) {
  if (model.top.kind !== "list") {
    throw new Error(`Expected list: ${model.title()}`);
  }
  return model.top.rows();
}

function lines(model: MenuModel) {
  if (model.top.kind !== "report" && model.top.kind !== "outcome") {
    throw new Error(`Expected report: ${model.title()}`);
  }
  return model.top.lines();
}

function opener(screen: Screen, id: string) {
  return { id, label: id, value: "", activation: { kind: "open" as const, screen: () => screen } };
}

function effectRecorder(
  trace: Array<string>,
  finished: Map<string, string>,
  model: () => MenuModel,
): Progress {
  return (title, _steps, _work, result = "Result") => {
    const effect = finished.get(title) ?? title;
    trace.push(`start:${effect}`, `finish:${effect}`);
    model().push({ kind: "outcome", title: result, lines: () => [effect] });
  };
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
  const model = new MenuModel(openSetup(route, progress), { consented });
  return {
    model,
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
    async () => {
      await expectConfiguredWalks();
    },
    propertyTimeout(5000),
  );

  test.each(["reconnect", "reset"] as const)(
    "Configured root %s authorizes only its matching work",
    async (action) => {
      await expectRootConsent(action);
    },
  );

  test("A newer native catalog pin is offered and disclosed without acquiring it or changing saved setup", async () => {
    const { model, route, expectReadOnly } = await nativeCatalogManage(newerNativePin.version);
    expect(route.value).toBe("Update available");
    expect(route.description).toContain("Gateway 8.2.0 is available; 8.1.0 is installed.");
    expect(rows(model).map(({ label }) => label)).toContain("Update gateway");
    model.activate("update");
    expect(rows(model).map(({ label, value }) => [label, value])).toStrictEqual([
      ["Review details", ""],
      ["Update gateway", "Ready"],
    ]);
    model.activate("review");
    expect(model.title()).toBe("Setup › Update gateway › Details");
    const { version, sourceRevision, manifestSha256 } = newerNativePin;
    expect(lines(model).join("\n")).toContain(
      `Acquire ${version} from reviewed native source ${sourceRevision}, artifact manifest SHA256 ${manifestSha256}.`,
    );
    model.back();
    model.back();
    expect(model.title()).toBe("Setup");
    await expectReadOnly();
  });

  test("An equal native catalog pin leaves Manage without offering an update", async () => {
    const { model, route, expectReadOnly } = await nativeCatalogManage(installedRelease);
    expect(route.value).toBe("Manage");
    expect(rows(model).map(({ label }) => label)).not.toContain("Update gateway");
    model.activate("review");
    expect(lines(model)).toContain("Apply is not ready: No changes");
    model.back();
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
    expect(route.cancelled().message).toContain("pi-peers.json was written by hand");
    const outside = new MenuModel(openSetup(route, vi.fn<Progress>()));
    expect(lines(outside).join("\n")).toMatch(/written by hand.*won't change it/su);
    expect(lines(outside).join("\n")).toMatch(/edit the file yourself.*choose Reconnect/su);
    expect(lines(outside).join("\n")).toMatch(
      /external and linked configurations are never overwritten/u,
    );
    box.setEnv("HOME", join(box.root, "missing-home"));
    const missing = await prepareSetup(box.agentDir, activate, supplied);
    expect(missing.value).toBe("Blocked");
    const blocked = new MenuModel(openSetup(missing, vi.fn<Progress>()));
    expect(missing.description).toMatch(/can't continue.*your home folder/u);
    expect(lines(blocked)[0]).toMatch(/can't continue.*your home folder/u);
    expect(lines(blocked)[1]).toMatch(/^Next:.*HOME.*reopen Pi/u);
    expect(missing.cancelled().message).toContain(
      "your home folder can't be found. Check that HOME names a folder that you can open, then reopen Pi.",
    );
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
    const text = route.cancelled().message;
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
    const progress = vi.fn<Progress>();
    const consented = vi.fn<(action: string) => void>();
    const model = new MenuModel(openSetup(route, progress), { consented });
    model.activate("link");
    expect(listNote(model)).toContain("needs a newer gateway program");
    expect(rows(model).map(({ label, value }) => [label, value])).toStrictEqual([
      ["Review details", ""],
      ["Repair installation", "Ready"],
    ]);
    expect(consented).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    await expect(readFile(paths.gateway)).resolves.toStrictEqual(bytes);
  });
});

type ConfiguredWalkState = {
  readonly levels: Array<string>;
  readonly trace: Array<string>;
  readonly unavailable: boolean;
  closed: boolean;
};

const configuredApprovals = new Map([
  ["activate", ["Activate", "Connect and activate"]],
  ["link", ["Link", "Link"]],
  ["unlink", ["Remove", "Remove link"]],
  ["update", ["Update", "Update gateway"]],
  ["repair", ["Repair", "Repair installation"]],
]);

const configuredNavigation = new Map([
  [
    "root",
    new Map([
      ["setup", "setup"],
      ["repair", "repair"],
    ]),
  ],
  [
    "setup",
    new Map([
      ["activate", "activate"],
      ["link", "link"],
      ["unlink", "unlink"],
      ["update", "update"],
      ["review", "details"],
    ]),
  ],
  ...Array.from(
    configuredApprovals.keys(),
    (level) => [level, new Map([["review", "details"]])] as const,
  ),
]);

function advanceConfiguredWalk(state: ConfiguredWalkState, step: string): void {
  const { levels, trace, unavailable } = state;
  const level = levels.at(-1) ?? "root";
  if (step === "back" && level === "root") {
    state.closed = true;
    return;
  }
  if (step === "back") {
    levels.splice(level === "result" ? 1 : -1);
    return;
  }

  const destination = configuredNavigation.get(level)?.get(step);
  if (destination !== undefined) {
    levels.push(destination);
    return;
  }

  let action: string | undefined;
  if (step === "keep" && level === "setup") {
    action = "Reconnect";
  } else if (step === "apply" && (level !== "repair" || !unavailable)) {
    action = configuredApprovals.get(level)?.[0];
  }
  if (action !== undefined) {
    levels.push("result");
    trace.push(`consent:${action}`, `start:${action}`, `finish:${action}`);
  }
}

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
  const update = await updateRoute(
    box.agentDir,
    "0.9.0",
    async () => supplied,
    control,
    vi.fn<() => never>(),
  );
  expect(update).toMatchObject({ installed: "0.1.0", pinned: "0.9.0" });
  const manage = await manageRoute(
    box.agentDir,
    activate,
    vi.fn<() => never>(),
    control,
    undefined,
    undefined,
    update,
  );
  if (manage === undefined) {
    throw new Error("Managed setup unavailable");
  }
  await stub.configure({ version: { capabilities: [] } });
  const ready = await repairRoute(box.agentDir, async () => supplied);
  const blocked = await repairRoute(box.agentDir, async () => ({
    description: "no verified gateway source",
  }));
  if (ready === undefined || blocked === undefined) {
    throw new Error("Repair should be offered for an incompatible program");
  }
  const effectsByTitle = new Map([
    ["Reconnecting", "Reconnect"],
    ["Activating", "Activate"],
    ["Linking", "Link"],
    ["Removing the link", "Remove"],
    ["Updating", "Update"],
    ["Repairing", "Repair"],
  ]);
  const labels = new Map([
    ["keep", "Keep and reconnect"],
    ["activate", "Activate saved configuration"],
    ["link", "Link a remote computer"],
    ["unlink", "Remove the remote link"],
    ["update", "Update gateway"],
  ]);
  const menu = (trace: Array<string>, unavailable: boolean) => {
    const progress = effectRecorder(trace, effectsByTitle, () => model);
    const model: MenuModel = new MenuModel(
      {
        kind: "list",
        title: "Peers",
        rows: () => [
          opener(manage(progress), "setup"),
          opener((unavailable ? blocked : ready).screen(progress), "repair"),
        ],
      },
      { consented: (action) => trace.push(`consent:${action}`) },
    );
    return model;
  };
  const concrete = (id: string, action: string, label: string) => {
    const trace: Array<string> = [];
    const model = menu(trace, false);
    if (id !== "repair") {
      model.activate("setup");
    }
    const openingLabel =
      id === "repair" ? undefined : rows(model).find((entry) => entry.id === id)?.label;
    expect(openingLabel).toBe(labels.get(id));
    if (id === "keep") {
      model.activate(id);
    } else {
      model.activate(id);
      expectApprovalForm(model, label, trace);
      model.activate("apply");
    }
    expect(trace).toStrictEqual([`consent:${action}`, `start:${action}`, `finish:${action}`]);
    model.back();
    expect(model.title()).toBe("Peers");
  };
  for (const [id, [action, label]] of configuredApprovals) {
    concrete(id, action ?? "", label ?? "");
  }
  concrete("keep", "Reconnect", "");
  assertHegel(propertySettings(200), (tc) => {
    const unavailable = tc.draw(booleans());
    const steps = tc.draw(
      arrays(
        sampledFrom([
          "setup",
          "repair",
          "keep",
          "activate",
          "link",
          "unlink",
          "update",
          "review",
          "apply",
          "back",
          "disable",
          "reconnect",
          "missing",
        ]),
        { minSize: 1, maxSize: 40 },
      ),
    );
    const trace: Array<string> = [];
    const model = menu(trace, unavailable);
    const expected: ConfiguredWalkState = {
      levels: ["root"],
      trace: [],
      unavailable,
      closed: false,
    };
    for (const step of steps) {
      if (step === "back") {
        model.back();
      } else {
        model.activate(step);
      }
      advanceConfiguredWalk(expected, step);
      if (expected.closed) {
        break;
      }
      expect(model.depth).toBe(expected.levels.length - 1);
      expect(trace).toStrictEqual(expected.trace);
    }
    expect(model.closed).toBe(expected.closed);
  });
  expect(acquire).not.toHaveBeenCalled();
  expect(activate).not.toHaveBeenCalled();
  expect(restart).not.toHaveBeenCalled();
}

async function expectRootConsent(action: "reconnect" | "reset") {
  await sandbox();
  const trace: Array<string> = [];
  const execute = (name: string) => async () => {
    trace.push(`start:${name}`);
    return { ok: true, headline: name, facts: [] };
  };
  const model = peersMenu(
    {
      state: () => ({
        status: { value: "Connected", lines: [] },
        doctor: [],
        busy: false,
        resettable: true,
        setup: {
          value: "Manage",
          description: "",
          configured: true,
          cancelled: () => ({ message: "Cancelled", level: "info" }),
        },
      }),
      started: vi.fn<() => never>(),
      reset: execute("Disable"),
      reconnect: execute("Reconnect"),
      finished: (result, hidden) => trace.push(`finish:${result.headline}:${String(hidden)}`),
    },
    { consented: (name) => trace.push(`consent:${name}`) },
  );
  expect(rows(model).find(({ id }) => id === action)?.label).toBe(
    action === "reset" ? "Reset" : "Reconnect",
  );
  model.activate(action);
  const confirmation = action === "reset" ? rows(model).map(({ label }) => label) : [];
  expect(confirmation).toStrictEqual(action === "reset" ? ["Turn off peers"] : []);
  const before = action === "reset" ? [...trace] : [];
  expect(before).toStrictEqual([]);
  if (action === "reset") {
    model.activate("disable");
  }
  const consent = action === "reset" ? "Disable" : "Reconnect";
  expect(trace).toStrictEqual([`consent:${consent}`, `start:${consent}`]);
  if (model.top.kind !== "progress") {
    throw new Error("Expected approved work in progress");
  }
  await model.top.done;
  expect(model.top.kind).toBe("outcome");
  expect(model.title()).toBe(
    action === "reconnect" ? "Peers › Reconnect › Result" : "Peers › Reset › Result",
  );
  expect(trace).toStrictEqual([
    `consent:${consent}`,
    `start:${consent}`,
    `finish:${consent}:false`,
  ]);
  model.back();
  expect(model.title()).toBe("Peers");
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
  const model = new MenuModel(
    { kind: "list", title: "Peers", rows: () => [opener(open(progress), "setup")] },
    { consented: (action) => trace.push(`consent:${action}`) },
  );
  let completed = Promise.resolve();
  const progress: Progress = (title, steps, work) => {
    completed = (async () => {
      trace.push("start:Apply");
      const result = await work(() => undefined);
      trace.push(`finish:Apply:${String(result.ok)}`);
      expect(title).toBe("Applying");
      expect(steps.length).toBeGreaterThan(0);
    })();
  };
  model.activate("setup");
  expect(model.top.kind === "list" && model.top.note).toContain(
    "linked over Tailscale (listening on 100.64.0.1:7443)",
  );
  model.activate("review");
  const unchanged = lines(model).join("\n");
  expect(unchanged).toContain("Apply is not ready: No changes");
  expect(unchanged).not.toContain("Machine: laptop; scope: local;");
  expect(unchanged).not.toContain("Same-machine grants:");
  model.back();
  model.activate("machineId");
  expect(model.error).toContain("must match this computer's tailnet name");
  model.activate("scopeId");
  expect(model.error).toBe(
    "Can't change here: your tailnet policy grants name this scope. Remove the remote link to change it.",
  );
  expect(model.title()).toBe("Peers › Setup");
  model.activate("permissions");
  model.toggle("push");
  model.back();
  model.activate("review");
  const reviewed = lines(model).join("\n");
  expect(reviewed).not.toContain("Apply is not ready");
  expect(reviewed).toContain("Machine: laptop; scope: local; label: laptop");
  expect(reviewed.split("\n")).toContain("Same-machine grants: discover");
  expect(reviewed).toContain("Your tailnet policy, not these permissions, decides");
  model.back();
  expect(trace).toStrictEqual([]);
  expect(stub.calls()).toStrictEqual([]);
  model.activate("apply");
  await completed;
  expect(trace).toStrictEqual(["consent:Apply", "start:Apply", "activate", "finish:Apply:true"]);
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
  const model = new MenuModel(openSetup(route, vi.fn<Progress>()));
  model.activate("machineId");
  await model.submit("review-host");
  model.activate("review");
  const disclosures = lines(model);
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
    disclosures.map((line) => headings.find((heading) => line.startsWith(heading))),
  ).toStrictEqual(headings);
  const text = disclosures.join("\n");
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
  model.back();
  expect(model.title()).toBe("Setup");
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
  const model = new MenuModel(openSetup(route, vi.fn<Progress>()));
  expect(rows(model).some(({ id }) => id === "socket")).toBe(bytes === 101);
  expect(rows(model).find(({ id }) => id === "apply")?.value).toBe(
    bytes === 101 ? "Missing: Socket" : "Ready",
  );
}

async function expectUnavailableSource() {
  const box = await sandbox();
  const { activate } = effects();
  const route = await prepareSetup(box.agentDir, activate, undefined, undefined, {
    catalog: { nix: null, native: null },
  });
  const start = vi.fn<() => never>();
  const consented = vi.fn<() => never>();
  const model = new MenuModel(openSetup(route, start), { consented });
  expect(rows(model).find(({ id }) => id === "apply")?.value).toMatch(
    /^Blocked: .*no verified gateway/u,
  );
  model.activate("apply");
  expect(start).not.toHaveBeenCalled();
  expect(consented).not.toHaveBeenCalled();
  expect(activate).not.toHaveBeenCalled();
  await expect(stat(box.agentDir)).rejects.toMatchObject({ code: "ENOENT" });
}

async function expectSocketChanged(when: "appears" | "disappears") {
  const box = await sandbox();
  const paths = setupPaths(box.agentDir);
  const { acquire, activate, supplied } = effects();
  const initially = when === "disappears" ? await wirePeer(box, paths.socket) : undefined;
  const route = await prepareSetup(box.agentDir, activate, supplied);
  const trace: Array<string> = [];
  const model = peersMenu(
    {
      state: () => ({
        status: { value: "", lines: [] },
        doctor: [],
        setup: route,
        busy: false,
        resettable: false,
      }),
      started: vi.fn<() => never>(),
      reset: vi.fn<() => never>(),
      reconnect: vi.fn<() => never>(),
      finished: (result) => trace.push(`finish:${result.headline}`),
    },
    { consented: (action) => trace.push(`consent:${action}`) },
    "setup",
  );
  model.activate("review");
  expect(lines(model).join("\n")).toContain(
    when === "appears"
      ? "No pre-existing shared socket"
      : "A pre-existing shared socket is present",
  );
  model.back();
  if (initially === undefined) {
    await wirePeer(box, paths.socket);
  } else {
    await initially.close();
  }
  model.activate("apply");
  if (model.top.kind !== "progress") {
    throw new Error("Expected approval to start the reviewed action");
  }
  await model.top.done;
  const headline = "✗ Setup failed: the gateway started or stopped since you reviewed";
  expect(trace).toStrictEqual(["consent:Apply", `finish:${headline}`]);
  expect(lines(model)).toStrictEqual([
    headline,
    "Next: Nothing was changed. Open Review details, then choose Apply again.",
  ]);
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
  expect(route.cancelled().message).toBe(
    "A previous setup or reset did not finish. Choose Reset in /peers, then Setup again.",
  );
  const start = vi.fn<() => never>();
  const screen = route.screen?.(start);
  expect(screen?.kind).toBe("report");
  expect(screen?.kind === "report" && screen.lines()[0]).toContain(
    "A previous setup or reset did not finish",
  );
  expect(screen?.title).toBe("Setup");
  assert(screen?.kind === "report");
  expect(screen.lines().join("\n")).toMatch(/keys were kept.*choose Reset/su);
  expect(screen.lines().join("\n")).toMatch(/interrupted setup record exists/u);
  expect(start).not.toHaveBeenCalled();
  expect(acquire).not.toHaveBeenCalled();
  expect(activate).not.toHaveBeenCalled();
  expect(stub.calls()).toStrictEqual([]);
}

function expectApprovalForm(model: MenuModel, label: string, trace: Array<string>) {
  model.activate("review");
  expect(model.top.kind).toBe("report");
  model.back();
  expect(rows(model).find((entry) => entry.id === "apply")).toMatchObject({
    label,
    value: "Ready",
  });
  expect(trace).toStrictEqual([]);
}

function openSetup(route: SetupRoute, progress: Progress) {
  if (route.screen === undefined) {
    throw new Error(`Expected a Setup screen: ${route.value}`);
  }
  return route.screen(progress);
}

function listNote(model: MenuModel) {
  if (model.top.kind !== "list") {
    throw new Error(`Expected list: ${model.title()}`);
  }
  return model.top.note;
}
