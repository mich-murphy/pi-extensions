import { arrays, booleans, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test, vi } from "vitest";
import {
  assertHegel,
  propertySettings,
  propertyTimeout,
} from "../../../../test-support/hegel-settings.js";
import { actionForm, withTechnical } from "../../onboarding/menu/forms.js";
import { MenuModel } from "../../onboarding/menu/model.js";
import type { Screen } from "../../onboarding/menu/model.js";
import { remoteDraft, remoteGate, remoteRows } from "../../onboarding/menu/remote-form.js";
import { manageForm, setupForm } from "../../onboarding/menu/setup-form.js";
import type { SetupChoice, SetupDraft } from "../../onboarding/menu/setup-form.js";
import { defaultChoices, localPlan, localReview, savedChoices } from "../../onboarding/plan.js";
import { linkedPlan, remoteReview } from "../../onboarding/remote.js";
import { sandbox } from "./support.js";

const socket = "/private/owned/s";
const initial = defaultChoices("render-host");

function fresh(
  options: {
    required?: boolean;
    blocked?: string;
    probe?: (path: string) => Promise<boolean>;
    choices?: SetupDraft["choices"];
    socket?: string;
  } = {},
) {
  const draft: SetupDraft = {
    choices: options.choices ?? initial,
    socket: options.socket ?? (options.required === true ? "" : socket),
    socketRequired: options.required ?? false,
    shared: false,
  };
  const trace: Array<string> = [];
  const apply = vi.fn<(choice: SetupChoice) => void>(() => {
    trace.push("start:Apply", "finish:Apply");
  });
  const form = setupForm({
    draft,
    apply,
    details: ({ plan, shared }) => `Reviewed ${plan.adapter.machineId}\nShared: ${String(shared)}`,
    ...(options.blocked === undefined ? null : { blocked: options.blocked }),
    ...(options.probe === undefined ? null : { probe: options.probe }),
  });
  const model = underRoot(form, trace);
  model.activate("setup");
  return { model, draft, trace, apply };
}

function underRoot(form: Screen, trace: Array<string>) {
  return new MenuModel(
    {
      kind: "list",
      title: "Peers",
      rows: () => [
        {
          id: "setup",
          label: "Setup",
          value: "",
          activation: { kind: "open", screen: () => form },
        },
      ],
    },
    { consented: (action) => trace.push(`consent:${action}`) },
  );
}

function rows(model: MenuModel) {
  if (model.top.kind !== "list") {
    throw new Error(`Expected list: ${model.title()}`);
  }
  return model.top.rows();
}

function row(model: MenuModel, id: string) {
  const found = rows(model).find((entry) => entry.id === id);
  if (found === undefined) {
    throw new Error(`Missing ${id} from ${model.title()}`);
  }
  return found;
}

const walk = [
  "back",
  "setup",
  "machineId",
  "scopeId",
  "label",
  "socket",
  "review",
  "permissions",
  "apply",
  "reconnect",
  "discover",
  "push",
  "",
  "ok-host",
  "BAD VALUE",
  "team",
  "x".repeat(200),
] as const;

describe("Peers menu forms", () => {
  test(
    "Only the current enabled Apply authorizes work during a generated setup walk",
    async () => {
      await expectSetupWalks();
    },
    propertyTimeout(5000),
  );

  test("Review and edits do not apply until approval saves team with only discover", async () => {
    await sandbox();
    const { model, trace, apply } = fresh();
    model.activate("scopeId");
    await model.submit("team");
    model.activate("permissions");
    model.toggle("push");
    model.back();
    model.activate("review");
    expect(model.title()).toBe("Peers › Setup › Details");
    model.back();
    expect(trace).toStrictEqual([]);
    expect(row(model, "apply")).toMatchObject({ label: "Apply", value: "Ready" });
    model.activate("apply");
    expect(trace).toStrictEqual(["consent:Apply", "start:Apply", "finish:Apply"]);
    expect(apply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        plan: expect.objectContaining({
          gateway: {
            machineId: "render-host",
            socketPath: socket,
            scopeIds: ["team"],
            policies: [{ machineId: "render-host", scopeId: "team", permissions: ["discover"] }],
          },
        }) as unknown,
      }),
    );
  });

  test("Machine suggestions normalize hostnames and set local defaults", async () => {
    await sandbox();
    expect(
      ["Menu Host", "  MENU--- HOST!!!", "!", "1st", `${"x".repeat(31)} .tail`, "X".repeat(33)].map(
        (hostname) => defaultChoices(hostname),
      ),
    ).toStrictEqual(
      ["menu-host", "menu-host", "machine", "m-1st", "x".repeat(31), "x".repeat(32)].map(
        (machineId) => ({
          machineId,
          scopeId: "local",
          label: machineId,
          permissions: ["discover", "push"],
        }),
      ),
    );
    expect(localPlan({ ...initial, permissions: [] }, socket).gateway.policies).toStrictEqual([]);
    expect(() => localPlan({ ...initial, permissions: ["push", "push"] }, socket)).toThrow(
      "A permission is listed twice",
    );
  });

  test("Review names an explicitly empty grant list rather than omitting the answer", async () => {
    await sandbox();
    const plan = localPlan({ ...initial, permissions: [] }, socket);
    expect(localReview(plan)).toContain("Same-machine grants: none");
  });

  test("Manage restores only grants for this machine and its first scope", async () => {
    await sandbox();
    const { adapter } = localPlan(initial, socket);
    expect(
      savedChoices({
        ...adapter,
        scopeIds: ["local", "other"],
        policies: [
          { machineId: "remote", scopeId: "local", permissions: ["push"] },
          { machineId: adapter.machineId, scopeId: "other", permissions: ["push"] },
          { machineId: adapter.machineId, scopeId: "local", permissions: ["discover"] },
        ],
      }),
    ).toMatchObject({ scopeId: "local", permissions: ["discover"] });
  });

  test("Cannot reconstruct Manage choices from an adapter snapshot with no scope", async () => {
    await sandbox();
    const { adapter } = localPlan(initial, socket);
    expect(() => savedChoices({ ...adapter, scopeIds: [] })).toThrow(
      /pi-peers.json lists no scope/u,
    );
  });

  test.each([
    {
      field: "machineId",
      good: ["a", "a".repeat(32)],
      bad: ["a".repeat(33), "A", "render-host!"],
      hint: "Use lowercase letters, digits and dashes, starting with a letter (at most 32).",
    },
    {
      field: "scopeId",
      good: ["A", "_-".repeat(32)],
      bad: ["", "a".repeat(65), "bad scope!"],
      hint: "Use 1–64 letters, digits, dashes or underscores.",
    },
    {
      field: "label",
      good: ["x", "é".repeat(64)],
      bad: [`${"é".repeat(64)}x`, "", "bad\u0007label", "bad\u202elabel"],
      hint: "Use 1–128 bytes of visible text.",
    },
  ] as const)(
    "The $field editor rejects invalid values and commits valid boundaries",
    async (boundaries) => {
      await expectFieldBoundaries(boundaries);
    },
  );

  test.each([
    ["only spaces", "   "],
    ["a lone surrogate", "bad\ud800label"],
    ["a left-to-right mark", "bad\u200elabel"],
    ["a right-to-left mark", "bad\u200flabel"],
    ["an Arabic letter mark", "bad\u061clabel"],
  ])("The label editor retains the previous value for %s", async (_name, value) => {
    await expectFieldBoundaries({
      field: "label",
      good: ["Good label"],
      bad: [value],
      hint: "Use 1–128 bytes of visible text.",
    });
  });

  test("The plan rejects blank or ill-formed adapter labels before work can be approved", async () => {
    await sandbox();
    expect(() => localPlan({ ...initial, label: " " }, socket)).toThrow(/label/u);
    expect(() => localPlan({ ...initial, label: "\ud800" }, socket)).toThrow(/label/u);
  });

  test("An invalid socket neither probes nor enables Apply, but an exact 100-byte path is checked", async () => {
    await sandbox();
    const probe = vi.fn<(path: string) => Promise<boolean>>(async () => false);
    const { model, draft, trace } = fresh({ required: true, probe });
    expect(row(model, "apply")).toMatchObject({
      value: "Missing: Socket",
      description: "Fill in Socket above first.",
    });
    const maximum = `/run/${"é".repeat(47)}s`;
    model.activate("socket");
    for (const path of [
      "/tmp",
      "/tmp/s",
      "/private/tmp/s",
      "/var/folders/s",
      "/private/var/folders/s",
      "/home/alice/run/",
      "/run/.",
      "/run/..",
      "relative",
      "/run//s",
      "/run/\u0007s",
      `${maximum}x`,
    ]) {
      await model.submit(path);
      expect(model.top.kind).toBe("text");
      expect(model.error).toContain("normalized absolute file path");
      expect(draft.socket).toBe("");
    }
    expect(probe).not.toHaveBeenCalled();
    await model.submit(maximum);
    expect(probe).toHaveBeenCalledExactlyOnceWith(maximum);
    expect(row(model, "apply").value).toBe("Ready");
    draft.socket = "/tmp/s";
    expect(row(model, "apply").value).toBe("Invalid: check Socket");
    model.activate("apply");
    expect(trace).toStrictEqual([]);
  });

  test.each([
    { options: { required: true }, gate: "Missing: Socket", review: [] },
    {
      options: { choices: { ...initial, machineId: "INVALID" } },
      gate: "Invalid: check Machine",
      review: [],
    },
    { options: { socket: "not-a-socket" }, gate: "Invalid: check the settings above", review: [] },
    {
      options: { blocked: "No trusted installer" },
      gate: "Blocked: No trusted installer",
      review: ["Reviewed render-host", "Shared: false"],
    },
  ])("Setup explains $gate before authorizing work", async ({ options, gate, review }) => {
    await sandbox();
    const { model, apply } = fresh(options);
    expect(row(model, "apply").value).toBe(gate);
    expect(row(model, "review").description).toMatch(/download, write and start/u);
    model.activate("apply");
    expect(apply).not.toHaveBeenCalled();
    model.activate("review");
    expect(modelReport(model)).toStrictEqual([`Apply is not ready: ${gate}`, ...review]);
  });

  test("A blocked setup points users at manual installation without requesting consent", async () => {
    await sandbox();
    const { model, apply } = fresh({ blocked: "No trusted installer" });
    model.activate("apply");
    expect(model.error).toMatch(/README for manual setup/u);
    expect(apply).not.toHaveBeenCalled();
  });

  test("Stale rows cannot authorize work on a report or a closed menu", async () => {
    await sandbox();
    const { model, apply } = fresh();
    const offered = row(model, "apply");
    model.activate("review");
    model.activateRow(offered);
    expect(apply).not.toHaveBeenCalled();
    model.back();
    model.close();
    model.activateRow(offered);
    expect(apply).not.toHaveBeenCalled();
  });

  test("Setup accepts a private socket whose parent resembles temporary storage", async () => {
    await sandbox();
    const { model, apply, draft } = fresh({ required: true });
    expect(row(model, "socket").description).toMatch(/default is too long/u);
    await edit(model, "socket", "/home/dev/tmp/s");
    expect(row(model, "apply").description).toMatch(/reviewed changes and turns peers on/u);
    model.activate("apply");
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ shared: false }));
    expect(draft.socket).toBe("/home/dev/tmp/s");
    await edit(model, "socket", "/tmp-cache/s");
    expect(draft.socket).toBe("/tmp-cache/s");
  });

  test("A blocked action form explains the reason and keeps technical details in the review", async () => {
    await sandbox();
    const run = vi.fn<() => void>();
    const gate = { kind: "blocked", reason: "Cannot check the gateway" } as const;
    const model = underRoot(
      actionForm({
        title: "Check",
        details: () => withTechnical(["No changes"], ["Gateway unavailable"]),
        consent: () => ({
          label: "Apply",
          action: "Apply",
          gate,
          description: "Apply changes",
          run,
        }),
      }),
      [],
    );
    model.activate("setup");
    model.activate("apply");
    expect(model.error).toMatch(/can't run here.*reason is shown/u);
    model.activate("review");
    expect(modelReport(model)).toStrictEqual([
      "No changes",
      "Technical details:",
      "  Gateway unavailable",
    ]);
    expect(withTechnical(["No changes"], [])).toStrictEqual(["No changes"]);
    expect(run).not.toHaveBeenCalled();
  });

  test("Manage offers local reconnection for a machine-only edit and keeps rebuild failures disabled", async () => {
    await sandbox();
    const model = underRoot(
      manageForm({
        saved: initial,
        note: "Manage",
        shared: () => false,
        rebuild: rebuildLocalMachine,
        details: managedMachineDetails,
        apply: vi.fn<() => void>(),
        actions: () => [],
      }),
      [],
    );
    model.activate("setup");
    model.activate("apply");
    expect(model.error).toMatch(/Change a setting/u);
    await edit(model, "machineId", "office");
    expect(row(model, "apply").description).toMatch(/reconnects this Pi/u);
    expect(row(model, "review").description).toMatch(/What Apply will change/u);
    model.activate("review");
    expect(modelReport(model)).toContain("office");
    expect(modelReport(model)).toHaveLength(2);
    model.back();
    await edit(model, "machineId", "offline");
    expect(row(model, "apply").value).toBe("Invalid: check the settings above");
    model.activate("apply");
    expect(model.error).toMatch(/Fix the setting/u);
  });

  test("A pending Socket save ignores another submit and accepts a new save once settled", async () => {
    await sandbox();
    const check = Promise.withResolvers<boolean>();
    const probe = vi.fn<(path: string) => Promise<boolean>>().mockReturnValue(check.promise);
    const { model, draft } = fresh({ required: true, probe });
    model.activate("socket");
    const saving = model.submit(socket);
    const busyWhileChecking = model.busy;
    const duplicate = model.submit("/private/owned/second");
    check.resolve(false);
    await Promise.all([saving, duplicate]);

    expect(probe).toHaveBeenCalledExactlyOnceWith(socket);
    expect(busyWhileChecking).toBe(true);
    expect(model.busy).toBe(false);
    expect(model.title()).toBe("Peers › Setup");
    expect(draft.socket).toBe(socket);

    probe.mockResolvedValueOnce(true);
    model.activate("socket");
    await model.submit("/private/owned/second");
    expect(probe).toHaveBeenNthCalledWith(2, "/private/owned/second");
    expect(draft).toMatchObject({ socket: "/private/owned/second", shared: true });
    expect(row(model, "apply").description).toMatch(
      /restarts.*machine name can be verified and matches/u,
    );
  });

  test.each(["escape", "keep open", "check failed"] as const)(
    "A delayed socket check respects the editor lifetime: %s",
    async (action) => {
      await expectSocketEditor(action);
    },
  );

  test.each([
    { setup: "local", linked: false, remote: "Remote: none; no TCP listener." },
    { setup: "linked", linked: true, remote: "Remote: one linked computer over Tailscale." },
  ])(
    "Manage Review reflects unchanged, invalid, blocked and ready $setup edits without acting",
    async ({ linked, remote }) => {
      await expectManageGates(linked, remote);
    },
  );

  test.each(["junk:[fd7a:115c:a1e0::2]:7443", "[fd7a:115c:a1e0::2]:7443 trailing"])(
    "An unparseable saved endpoint is not offered as a host: %s",
    async (address) => {
      await sandbox();
      expect(remoteDraft({ mode: "connect", address })).toStrictEqual({
        mode: "connect",
        host: "",
        port: "7443",
      });
    },
  );

  test("Link requires a host only when connecting and distinguishes missing from invalid ports", async () => {
    await sandbox();
    const draft = remoteDraft();
    const model = new MenuModel({ kind: "list", title: "Link", rows: () => remoteRows(draft) });
    expect(row(model, "port").description).toMatch(/default is 7443/u);
    expect(row(model, "host").description).toMatch(/Required to connect; optional when listening/u);
    await edit(model, "host", "not a host");
    expect(model.error).toMatch(/MagicDNS/u);
    await model.submit("  ");
    expect(model.title()).toBe("Link");
    expect(row(model, "host").value).toBe("Optional");
    model.activate("connection");
    model.activate("host");
    expect(model.top).toMatchObject({ placeholder: "MagicDNS name or tailnet IP" });
    await model.submit("  ");
    expect(model.error).toMatch(/MagicDNS/u);
    await model.submit("dev-01");
    expect(model.title()).toBe("Link");
    draft.port = "";
    expect(remoteGate(draft)).toStrictEqual({ kind: "missing", reason: "Port" });
    draft.port = "0";
    expect(remoteGate(draft)).toStrictEqual({
      kind: "invalid",
      reason: "use a port number from 1 to 65535, like 7443",
    });
    draft.host = "not a host";
    expect(remoteGate(draft)).toMatchObject({
      kind: "invalid",
      reason: expect.stringMatching(/100\.101\.102\.103$/u) as unknown,
    });
  });

  test("Link editors validate addresses and ports before producing the reviewed connect intent", async () => {
    await expectLinkFields();
  });
});

type SetupWalkStep = (typeof walk)[number];

type SetupWalkState = {
  readonly stack: Array<string>;
  readonly trace: Array<string>;
  readonly blocked: boolean;
  closed: boolean;
};

const setupChildren = new Map([
  ["Peers", new Map([["setup", "Setup"]])],
  [
    "Setup",
    new Map([
      ["machineId", "Machine"],
      ["scopeId", "Scope"],
      ["label", "Label"],
      ["permissions", "Permissions"],
      ["review", "Details"],
    ]),
  ],
]);

const acceptedEdits = new Map([
  ["Machine", ["ok-host", "team"]],
  ["Scope", ["ok-host", "team"]],
  ["Label", ["ok-host", "team", "BAD VALUE"]],
]);

function advanceSetupWalk(state: SetupWalkState, step: SetupWalkStep): void {
  const { stack, trace, blocked } = state;
  const top = stack.at(-1) ?? "Peers";
  const child = setupChildren.get(top)?.get(step);
  if (step === "back" && top === "Peers") {
    state.closed = true;
  } else if (step === "back" || acceptedEdits.get(top)?.includes(step) === true) {
    stack.pop();
  } else if (child !== undefined) {
    stack.push(child);
  } else if (top === "Setup" && step === "apply" && !blocked) {
    trace.push("consent:Apply", "start:Apply", "finish:Apply");
  }
}

const editInputs = new Set<string>(["", "ok-host", "BAD VALUE", "team", "x".repeat(200)]);

function driveSetupWalk(model: MenuModel, step: SetupWalkStep): void {
  if (step === "back") {
    model.back();
  } else if (step === "discover" || step === "push") {
    model.toggle(step);
  } else if (editInputs.has(step)) {
    void model.submit(step);
  } else {
    model.activate(step);
  }
}

async function expectSetupWalks() {
  await sandbox();
  assertHegel(propertySettings(200), (tc) => {
    const blocked = tc.draw(booleans());
    const steps = tc.draw(arrays(sampledFrom(walk), { minSize: 1, maxSize: 40 }));
    const { model, trace } = fresh(blocked ? { blocked: "no verified gateway source" } : {});
    const expected: SetupWalkState = {
      stack: ["Peers", "Setup"],
      trace: [],
      blocked,
      closed: false,
    };
    for (const step of steps) {
      if (expected.closed) {
        break;
      }
      driveSetupWalk(model, step);
      advanceSetupWalk(expected, step);
      expect(model.depth).toBe(expected.stack.length - 1);
      expect(model.title()).toBe(expected.stack.join(" › "));
      expect(model.closed).toBe(expected.closed);
      expect(trace).toStrictEqual(expected.trace);
    }
  });
}

async function expectFieldBoundaries({
  field,
  good,
  bad,
  hint,
}: {
  field: "machineId" | "scopeId" | "label";
  good: ReadonlyArray<string>;
  bad: ReadonlyArray<string>;
  hint: string;
}) {
  await sandbox();
  const { model, draft, trace } = fresh();
  model.activate(field);
  for (const value of bad) {
    await model.submit(value);
    expect(model.top.kind).toBe("text");
    expect(model.error).toBe(hint);
    expect(draft.choices[field]).toBe(initial[field]);
  }
  for (const value of good) {
    if (model.top.kind === "list") {
      model.activate(field);
    }
    await model.submit(value);
    expect(model.title()).toBe("Peers › Setup");
    expect(draft.choices[field]).toBe(value);
    expect(row(model, "apply").value).toBe("Ready");
  }
  expect(trace).toStrictEqual([]);
}

async function expectSocketEditor(action: "escape" | "keep open" | "check failed") {
  await sandbox();
  const deferred = Promise.withResolvers<boolean>();
  const probe = vi.fn<(path: string) => Promise<boolean>>(async () => deferred.promise);
  const { model, draft, trace } = fresh({ required: true, probe });
  model.activate("socket");
  const submitting = model.submit("/private/owned/s");
  expect(probe).toHaveBeenCalledExactlyOnceWith("/private/owned/s");
  if (action === "escape") {
    model.back();
  }
  if (action === "check failed") {
    deferred.reject(new Error("not readable"));
  } else {
    deferred.resolve(true);
  }
  await submitting;
  expect(model.busy).toBe(false);
  expect(trace).toStrictEqual([]);
  expect(draft).toMatchObject(
    action === "keep open" ? { socket, shared: true } : { socket: "", shared: false },
  );
  expect(model.title()).toBe(
    action === "check failed" ? "Peers › Setup › Socket" : "Peers › Setup",
  );
  expect(model.error).toBe(action === "check failed" ? "That could not be checked." : undefined);
  if (action === "check failed") {
    probe.mockResolvedValueOnce(false);
    await model.submit(socket);
  }
  expect(draft).toMatchObject(
    action === "escape"
      ? { socket: "", shared: false }
      : { socket, shared: action === "keep open" },
  );
}

function expectManageReview(
  model: MenuModel,
  gate: string,
  trace: Array<string>,
  plan: ReadonlyArray<string> = [],
) {
  const apply = row(model, "apply");
  expect(apply.value).toBe(gate);
  const before = model.title();
  model.activate("review");
  expect(model.title()).toBe(`${before} › Details`);
  if (model.top.kind !== "report") {
    throw new Error(`Expected Review details: ${model.title()}`);
  }
  const lines = model.top.lines().flatMap((line) => line.split("\n"));
  expect(lines.filter((line) => line.startsWith("Apply is not ready"))).toStrictEqual(
    gate === "Ready" ? [] : [`Apply is not ready: ${apply.value}`],
  );
  expect(lines).toContain(
    "Label-only edits skip restart if the saved gateway settings are already live.",
  );
  expect(lines.includes("Enable participation for this user-agent directory")).toBe(
    gate === "Ready",
  );
  const reviewed = lines.filter((line) =>
    /^(?:Machine: |Same-machine grants: |Remote: )/u.test(line),
  );
  expect(reviewed).toHaveLength(plan.length);
  for (const [index, expected] of plan.entries()) {
    expect(reviewed[index]).toContain(expected);
  }
  expect(trace).toStrictEqual([]);
  model.back();
  expect(model.title()).toBe(before);
}

async function expectManageGates(linked: boolean, remote: string) {
  await sandbox();
  const trace: Array<string> = [];
  const apply = vi.fn<(plan: ReturnType<typeof localPlan>) => void>(() => {
    trace.push("start:Apply", "finish:Apply");
  });
  const base = { ...initial, machineId: "saved-host", label: "Saved label" };
  const rebuild = (choices: typeof base) => {
    const plan = localPlan(choices, socket);
    return linked ? linkedPlan(plan, { mode: "listen", address: "100.64.0.1:7443" }) : plan;
  };
  const form = (label: string, canRebuild = true) =>
    manageForm({
      saved: { ...base, label },
      note: "Manage saved settings",
      shared: () => true,
      linked,
      ...(linked ? { fixedMachine: "Unlink to rename this computer." } : null),
      details: (plan) => (plan === undefined ? [] : [localReview(plan, linked)]),
      apply,
      actions: () => [],
      ...(canRebuild ? { rebuild } : null),
    });
  const model = underRoot(form("Saved label"), trace);
  model.activate("setup");
  expect(rows(model).map(({ label, value }) => [label, value])).toStrictEqual([
    ["Machine", "saved-host"],
    ["Scope", "local"],
    ["Label", "Saved label"],
    ["Permissions", "2 of 2 on"],
    ["Review details", ""],
    ["Apply", "No changes"],
  ]);

  expectManageReview(model, "No changes", trace);
  await edit(model, "label", "Renamed");
  const restart = "Label-only edits skip restart if the saved gateway settings are already live.";
  expect(row(model, "apply").description).toContain(restart);
  expect(row(model, "apply").description).toContain("machine name is unchanged and verified");
  expectManageReview(model, "Ready", trace, [
    "Machine: saved-host; scope: local; label: Renamed",
    "Same-machine grants: discover, push",
    remote,
  ]);
  await edit(model, "label", "Saved label");
  model.activate("apply");
  expectManageReview(model, "No changes", trace);

  const invalid = underRoot(form(""), trace);
  invalid.activate("setup");
  invalid.activate("permissions");
  invalid.toggle("push");
  invalid.back();
  expectManageReview(invalid, "Invalid: check Label", trace);
  await edit(invalid, "label", "x");
  expectManageReview(invalid, "Ready", trace, [
    "Machine: saved-host; scope: local; label: x",
    "Same-machine grants: discover",
    remote,
  ]);

  const blocked = underRoot(form("Saved label", false), trace);
  blocked.activate("setup");
  await edit(blocked, "label", "Renamed");
  expectManageReview(
    blocked,
    "Blocked: settings were edited by hand — change pi-peers.json by hand or Reset",
    trace,
  );
  blocked.activate("apply");
  expect(trace).toStrictEqual([]);
  await edit(model, "label", "Renamed");
  model.activate("apply");
  expect(trace).toStrictEqual(["consent:Apply", "start:Apply", "finish:Apply"]);
  expect(apply).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ adapter: expect.objectContaining({ label: "Renamed" }) as unknown }),
  );
}

async function expectLinkFields() {
  await sandbox();
  const draft = remoteDraft();
  const model = new MenuModel({ kind: "list", title: "Link", rows: () => remoteRows(draft) });
  expect(rows(model).map(({ label, value }) => [label, value])).toStrictEqual([
    ["Connection", "Listen on this computer"],
    ["Other computer", "Optional"],
    ["Port", "7443"],
  ]);
  expect(row(model, "connection").description).toContain("waits on its own tailnet IP");
  const listening = remoteGate(draft);
  expect(listening).toStrictEqual({
    kind: "ready",
    value: { mode: "listen", host: "", port: 7443 },
  });
  expect(listening.kind === "ready" && remoteReview(listening.value, "desk").join("\n")).toContain(
    "<other computer>",
  );
  model.activate("connection");
  expect(remoteGate(draft)).toStrictEqual({ kind: "missing", reason: "Other computer" });
  model.activate("host");
  await model.submit("dev 01");
  expect(model.title()).toBe("Link › Other computer");
  expect(model.error).toContain("Use the other computer's MagicDNS name");
  const longestHost = [63, 63, 63, 61].map((size) => "a".repeat(size)).join(".");
  for (const host of [`${longestHost}a`, "a".repeat(64)]) {
    await model.submit(host);
    expect(model.top.kind).toBe("text");
  }
  for (const host of [
    longestHost,
    "  100.64.0.2 ",
    "dev-01.tail1234.ts.net",
    "dev-01.tail1234.ts.net.",
    "fd7a:115c:a1e0::2",
    "dev-01",
  ]) {
    if (model.top.kind === "list") {
      model.activate("host");
    }
    await model.submit(host);
    expect(draft.host).toBe(host.trim());
    expect(model.title()).toBe("Link");
  }
  model.activate("port");
  for (const port of ["0", "65536", "000001", "１"]) {
    await model.submit(port);
    expect(model.error).toBe("Use a port number from 1 to 65535, like 7443.");
    expect(draft.port).toBe("7443");
  }
  for (const port of ["1", "65535", " 7500 "]) {
    if (model.top.kind === "list") {
      model.activate("port");
    }
    await model.submit(port);
    expect(model.title()).toBe("Link");
    expect(remoteGate(draft)).toMatchObject({ kind: "ready", value: { port: Number(port) } });
    expect(row(model, "port").value).toBe(port.trim());
  }
  expect(remoteGate(draft)).toStrictEqual({
    kind: "ready",
    value: { mode: "connect", host: "dev-01", port: 7500 },
  });
  expect(remoteDraft({ mode: "connect", address: "100.64.0.2:7500" })).toStrictEqual({
    mode: "connect",
    host: "100.64.0.2",
    port: "7500",
  });
  expect(remoteDraft({ mode: "connect", address: "[fd7a:115c:a1e0::2]:7443" })).toStrictEqual({
    mode: "connect",
    host: "fd7a:115c:a1e0::2",
    port: "7443",
  });
  expect(remoteDraft({ mode: "listen", address: "100.64.0.1:7600" })).toStrictEqual({
    mode: "listen",
    host: "",
    port: "7600",
  });
}

function modelReport(model: MenuModel) {
  if (model.top.kind !== "report") {
    throw new Error(`Expected a report at ${model.title()}`);
  }
  return model.top.lines();
}

async function edit(target: MenuModel, id: string, value: string) {
  target.activate(id);
  await target.submit(value);
}

function rebuildLocalMachine(choices: typeof initial) {
  return localPlan(choices, choices.machineId === "offline" ? "bad-path" : socket);
}

function managedMachineDetails(plan: ReturnType<typeof localPlan> | undefined) {
  return plan === undefined ? [] : [plan.adapter.machineId];
}
