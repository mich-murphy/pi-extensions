import assert from "node:assert/strict";
import { Hegel } from "@hegeldev/hegel";
import { oneOf, sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, expect, test, vi } from "vitest";
import { propertySettings, propertyTimeout } from "../../../../test-support/hegel-settings.js";
import { dialogs } from "../../onboarding/menu/dialogs.ts";
import type { Progress } from "../../onboarding/menu/forms.js";
import { reviewedAction, withTechnical } from "../../onboarding/menu/forms.js";
import {
  editRemote,
  remoteDraft,
  remoteGate,
  remoteOptions,
} from "../../onboarding/menu/remote-form.js";
import { manageForm, setupForm } from "../../onboarding/menu/setup-form.js";
import type { SetupChoice, SetupDraft } from "../../onboarding/menu/setup-form.js";
import { defaultChoices, localPlan, localReview, savedChoices } from "../../onboarding/plan.js";
import { linkedPlan } from "../../onboarding/remote.js";
import { approve, drive, reviewText } from "./records-support.ts";
import { sandbox, terminalMenu } from "./support.js";
import { answer } from "./terminal-menu.ts";

const socket = "/private/owned/s";
const initial = defaultChoices("render-host");
const success = { ok: true, headline: "✓ Ready", facts: [] };
const discoverOn = "discover: On — See that this session exists";
const pushOn = "push: On — Send messages to this session (can wake the model at provider cost)";
const pushOff = "push: Off — Send messages to this session (can wake the model at provider cost)";

function fresh(
  options: {
    readonly required?: boolean;
    readonly blocked?: string;
    readonly choices?: SetupDraft["choices"];
    readonly socket?: string;
  } = {},
  probe = vi.fn<(path: string) => Promise<boolean>>().mockResolvedValue(false),
) {
  const draft: SetupDraft = {
    choices: options.choices ?? initial,
    socket: options.socket ?? (options.required === true ? "" : socket),
    socketRequired: options.required ?? false,
    shared: false,
  };
  const apply = vi
    .fn<(choice: SetupChoice) => Promise<typeof success>>()
    .mockResolvedValue(success);
  const form = setupForm({
    draft,
    probe,
    apply,
    details: ({ plan, shared }) => `Reviewed ${plan.adapter.machineId}\nShared: ${String(shared)}`,
    ...(options.blocked === undefined ? null : { blocked: options.blocked }),
  });
  return { form, draft, apply, probe };
}

const fieldNames = { machineId: "Machine", scopeId: "Scope", label: "Label" } as const;

async function expectFieldBoundaries({
  field,
  good,
  bad,
  hint,
}: {
  readonly field: keyof typeof fieldNames;
  readonly good: ReadonlyArray<string>;
  readonly bad: ReadonlyArray<string>;
  readonly hint: string;
}) {
  await sandbox();
  const { form, draft, apply } = fresh();
  const label = fieldNames[field];
  const preview = await drive(form, [`${label}: ${initial[field]}`, ...bad]);
  expect(draft.choices[field]).toBe(initial[field]);
  expect(preview.acted).toBe(false);
  const attempts = await drive(form, [
    `${label}: ${initial[field]}`,
    ...bad,
    good[0],
    `${label}: ${good[0] ?? ""}`,
    good.at(-1),
  ]);
  expect(draft.choices[field]).toBe(good.at(-1));
  expect(attempts.acted).toBe(false);
  expect(preview.inputs.slice(1).every((title) => title.includes(hint))).toBe(true);
  expect(preview.inputs).toHaveLength(bad.length + 1);
  expect(apply).not.toHaveBeenCalled();
}

type SocketCheck = {
  readonly abort: AbortController;
  readonly checked: PromiseWithResolvers<boolean>;
  readonly menu: ReturnType<typeof terminalMenu>;
};

async function abortSocket({ abort, checked }: SocketCheck) {
  abort.abort();
  checked.resolve(true);
}

async function acceptSocket({ checked, menu }: SocketCheck) {
  checked.resolve(true);
  const next = await menu.screen(2);
  expect(next).toMatchObject({
    choices: expect.arrayContaining([`Socket: ${socket}`, "Apply: Ready"]) as unknown,
  });
  next.answer(undefined);
}

async function rejectSocket({ checked, menu }: SocketCheck) {
  checked.reject(new Error("secret token"));
  const retry = await menu.screen(2);
  expect(retry.title).toContain("The socket could not be checked");
  expect(retry.title).not.toContain("secret token");
  retry.answer(undefined);
  await answer(menu, 3, undefined);
}

function linkedLocalPlan(choices: SetupDraft["choices"], path: string) {
  return linkedPlan(localPlan(choices, path), { mode: "listen", address: "100.64.0.1:7443" });
}

function planDetails(plan: ReturnType<typeof localPlan> | undefined, linked: boolean) {
  return plan === undefined ? [] : [localReview(plan, linked)];
}

async function expectReadyApproval(): Promise<void> {
  await new Hegel(async (tc) => {
    const gate = tc.draw(
      sampledFrom([
        { options: {}, ready: true },
        { options: { required: true }, ready: false },
        { options: { blocked: "No trusted installer" }, ready: false },
        { options: { choices: { ...initial, machineId: "INVALID" } }, ready: false },
      ]),
    );
    const reply = tc.draw(oneOf(sampledFrom(["Apply", "Back", undefined]), text()));
    const { form } = fresh(gate.options);
    const run = vi.fn<Progress>().mockResolvedValue(true);
    let entered = false;
    const dialog = dialogs({
      select: async (title, options) => {
        if (title.startsWith("Review Apply")) {
          return reply;
        }
        if (entered) {
          return undefined;
        }
        entered = true;
        return options.find((choice) => choice.startsWith("Apply:"));
      },
      input: async () => undefined,
    });
    const shouldRun = gate.ready && reply === "Apply";
    await expect(form(dialog, run)).resolves.toBe(shouldRun);
    expect(run.mock.calls.map(([action]) => action)).toStrictEqual(shouldRun ? ["Apply"] : []);
  })
    .settings(propertySettings(200))
    .run();
}

describe("Peers native forms", () => {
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
      bad: ["a".repeat(65), "bad scope!"],
      hint: "Use 1–64 letters, digits, dashes or underscores.",
    },
    {
      field: "label",
      good: ["x", "é".repeat(64)],
      bad: [`${"é".repeat(64)}x`, "bad\u0007label", "bad\u202elabel"],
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

  test("Setup keeps a wide label on one selector row without shortening the edit or review", async () => {
    await sandbox();
    const label = `${"界".repeat(40)}-desktop`;
    const preview = `Label: ${"界".repeat(34)}…`;
    const form = manageForm({
      saved: initial,
      rebuild: (choices) => localPlan(choices, socket),
      details: (plan) => planDetails(plan, false),
      apply: async () => success,
      actions: [],
    });
    const result = await drive(form, [
      "Label: render-host",
      label,
      preview,
      "",
      "Apply: Ready",
      "Back",
    ]);
    expect(result.inputs[1]).toContain(`Label: ${label} (blank keeps current)`);
    expect(reviewText(result.prompts)).toContain(`label: ${label}`);
    expect(result.acted).toBe(false);
  });

  test("The plan rejects blank or ill-formed adapter labels before work can be approved", async () => {
    await sandbox();
    expect(() => localPlan({ ...initial, label: " " }, socket)).toThrow(/label/u);
    expect(() => localPlan({ ...initial, label: "\ud800" }, socket)).toThrow(/label/u);
  });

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

  test(
    "only literal approval from ready Setup starts work",
    { timeout: propertyTimeout(5000) },
    async () => {
      await sandbox();
      await expectReadyApproval();
    },
  );

  test("Review, blank/cancelled edits and permission changes do not apply without explicit consent", async () => {
    await sandbox();
    const { form, draft, apply } = fresh();
    const preview = await drive(form, [
      "Machine: render-host",
      "",
      "Label: render-host",
      undefined,
      "Scope: local",
      "team",
      "Permissions: 2 of 2 on",
      pushOn,
      "Back",
      "Apply: Ready",
      "Back",
    ]);
    expect(preview.inputs[0]).toContain("Machine: render-host (blank keeps current)");
    expect(preview.prompts.find(({ choices }) => choices.includes(pushOn))?.title).toContain(
      "Select a permission to toggle it",
    );
    expect(preview.prompts.find(({ choices }) => choices.includes(pushOff))?.choices).toContain(
      discoverOn,
    );
    expect(preview.acted).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    expect(draft.choices).toStrictEqual({ ...initial, scopeId: "team", permissions: ["discover"] });
    await expect(approve(form, "Apply")).resolves.toStrictEqual(success);
    expect(apply.mock.calls[0]?.[0].plan.choices).toStrictEqual(draft.choices);
  });

  test("Invalid sockets never probe; the exact 100-byte boundary is valid", async () => {
    await sandbox();
    const { form, draft, apply, probe } = fresh({ required: true });
    const maximum = `/run/${"é".repeat(47)}s`;
    const invalid = [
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
    ];
    const preview = await drive(form, ["Socket: Required", ...invalid]);
    expect(
      preview.inputs.slice(1).every((title) => title.includes("normalized absolute file path")),
    ).toBe(true);
    expect(probe).not.toHaveBeenCalled();
    expect(draft.socket).toBe("");
    await drive(form, ["Socket: Required", maximum]);
    expect(probe).toHaveBeenCalledExactlyOnceWith(maximum);
    expect(draft.socket).toBe(maximum);
    draft.socket = "/tmp/s";
    const blocked = await drive(form, ["Apply: Invalid: check Socket", "Back"]);
    expect(blocked.acted).toBe(false);
    expect(apply).not.toHaveBeenCalled();
  });

  test.each(["/home/dev/tmp/s", "/tmp-cache/s"])(
    "Setup accepts a private socket resembling temporary storage: %s",
    async (path) => {
      await sandbox();
      const { form, draft, apply } = fresh({ required: true });
      const result = await approve(form, "Apply", () => undefined, ["Socket: Required", path]);
      expect(result.ok).toBe(true);
      expect(apply.mock.calls[0]?.[0].shared).toBe(false);
      expect(draft.socket).toBe(path);
    },
  );

  test.each([
    {
      options: { required: true },
      gate: "Missing: Socket",
      hint: "Apply is not ready: Missing: Socket",
    },
    {
      options: { choices: { ...initial, machineId: "INVALID" } },
      gate: "Invalid: check Machine",
      hint: "Apply is not ready: Invalid: check Machine",
    },
    {
      options: { socket: "not-a-socket" },
      gate: "Invalid: check the settings above",
      hint: "Apply is not ready: Invalid: check the settings above",
    },
    {
      options: { blocked: "No trusted installer" },
      gate: "Blocked: No trusted installer",
      hint: "See the pi-peers README for manual setup.",
    },
  ])("Setup explains $gate without offering approval", async ({ options, gate, hint }) => {
    await sandbox();
    const { form, apply } = fresh(options);
    const preview = await drive(form, [`Apply: ${gate}`, "Back"]);
    expect(reviewText(preview.prompts)).toContain(hint);
    expect(
      preview.prompts.find(({ title }) => title.startsWith("Review Apply"))?.choices,
    ).toStrictEqual(["Back"]);
    expect(preview.acted).toBe(false);
    expect(apply).not.toHaveBeenCalled();
  });

  test("A blocked action keeps its technical details visible without approval", async () => {
    await sandbox();
    const work = vi.fn<() => Promise<typeof success>>().mockResolvedValue(success);
    const flow = reviewedAction(
      "Apply",
      "Applying",
      withTechnical(["No changes"], ["Gateway unavailable"]),
      work,
      { blocked: "Cannot check the gateway" },
    );
    const result = await drive(flow, ["Back"]);
    expect(reviewText(result.prompts)).toBe(
      "Cannot check the gateway\nNo changes\nTechnical details:\n  Gateway unavailable",
    );
    expect(withTechnical(["No changes"], [])).toStrictEqual(["No changes"]);
    expect(result.acted).toBe(false);
    expect(work).not.toHaveBeenCalled();
  });

  test.each([
    { action: "abort", settle: abortSocket, expected: { socket: "", shared: false } },
    { action: "success", settle: acceptSocket, expected: { socket, shared: true } },
    { action: "check failed", settle: rejectSocket, expected: { socket: "", shared: false } },
  ])("A delayed socket check can settle after $action", async ({ settle, expected }) => {
    await sandbox();
    const checked = Promise.withResolvers<boolean>();
    const entered = Promise.withResolvers<string>();
    const probe = vi.fn<(path: string) => Promise<boolean>>(async (path) => {
      entered.resolve(path);
      return checked.promise;
    });
    const { form, draft, apply } = fresh({ required: true }, probe);
    const abort = new AbortController();
    const menu = terminalMenu(abort.signal);
    const done = form(dialogs(menu.context.ui, abort.signal), vi.fn<Progress>());
    await answer(menu, 0, "Socket: Required");
    await answer(menu, 1, socket);
    await expect(entered.promise).resolves.toBe(socket);
    expect(draft.socket).toBe("");
    expect(menu.screens).toHaveLength(2);
    await settle({ abort, checked, menu });
    await expect(done).resolves.toBe(false);
    expect(draft).toMatchObject(expected);
    expect(apply).not.toHaveBeenCalled();
    expect(probe).toHaveBeenCalledExactlyOnceWith(socket);
  });

  test.each([
    { linked: false, remote: "Remote: none; no TCP listener.", project: localPlan },
    { linked: true, remote: "Remote: one linked computer", project: linkedLocalPlan },
  ])(
    "Manage gates unchanged, invalid, blocked and ready edits (linked: $linked)",
    async ({ linked, remote, project }) => {
      await sandbox();
      const saved = { ...initial, permissions: ["push", "discover"] as const };
      const rebuild = (choices: SetupDraft["choices"]) => {
        assert(choices.machineId !== "offline", "Cannot rebuild");
        return project(choices, socket);
      };
      const apply = vi
        .fn<(plan: ReturnType<typeof localPlan>) => Promise<typeof success>>()
        .mockResolvedValue(success);
      const options = {
        details: (plan: ReturnType<typeof localPlan> | undefined) => planDetails(plan, linked),
        apply,
        actions: [],
      };
      const form = manageForm({ ...options, saved, rebuild });
      const unchanged = await drive(form, [
        "Permissions: 2 of 2 on",
        pushOn,
        pushOff,
        "Back",
        "Apply: No changes",
        "Back",
      ]);
      expect(reviewText(unchanged.prompts)).toContain("Apply is not ready: No changes");
      const review = await drive(form, ["Label: render-host", "Renamed", "Apply: Ready", "Back"]);
      expect(reviewText(review.prompts)).toContain("Label-only edits skip restart");
      expect(reviewText(review.prompts)).toContain(
        "Machine: render-host; scope: local; label: Renamed",
      );
      expect(reviewText(review.prompts)).toContain(remote);
      const invalid = await drive(form, [
        "Machine: render-host",
        "offline",
        "Apply: Invalid: check the settings above",
        "Back",
      ]);
      expect(reviewText(invalid.prompts)).toContain("Apply is not ready: Invalid");
      const blocked = await drive(manageForm({ ...options, saved }), [
        "Label: render-host",
        "Renamed",
        "Apply: Blocked: settings were edited by hand — change pi-peers.json by hand or Reset",
        "Back",
      ]);
      expect(reviewText(blocked.prompts)).toContain("settings were edited by hand");
      expect(apply).not.toHaveBeenCalled();
      const approved = await approve(form, "Apply", () => undefined, [
        "Machine: offline",
        "office",
      ]);
      expect(approved.ok).toBe(true);
      expect(apply.mock.calls[0]?.[0].adapter.label).toBe("Renamed");
    },
  );

  test("Remote inputs distinguish missing, invalid and valid endpoint values", async () => {
    await sandbox();
    const draft = remoteDraft();
    expect(remoteGate(draft)).toStrictEqual({
      kind: "ready",
      value: { mode: "listen", host: "", port: 7443 },
    });
    const choose = dialogs({
      input: async () => undefined,
      select: async () => "Connect to another computer",
    });
    await editRemote(choose, draft, "Connection: Listen on this computer");
    expect(remoteGate(draft)).toStrictEqual({ kind: "missing", reason: "Other computer" });
    const values = ["bad host", "fd7a:115c:a1e0::2", "65536", "1"];
    const titles: Array<string> = [];
    const input = dialogs({
      input: async (title) => {
        titles.push(title);
        return values.shift();
      },
      select: async () => undefined,
    });
    await editRemote(input, draft, "Other computer: Required");
    await editRemote(input, draft, "Port: 7443");
    expect(titles[1]).toContain("MagicDNS");
    expect(titles[3]).toContain("1 to 65535");
    expect(remoteGate(draft)).toStrictEqual({
      kind: "ready",
      value: { mode: "connect", host: "fd7a:115c:a1e0::2", port: 1 },
    });
    draft.port = "";
    expect(remoteGate(draft)).toStrictEqual({ kind: "missing", reason: "Port" });
    draft.port = "invalid";
    expect(remoteGate(draft)).toMatchObject({ kind: "invalid" });
    draft.mode = "listen";
    expect(remoteOptions(draft)).toContain("Clear other computer");
    await editRemote(input, draft, "Clear other computer");
    expect(draft.host).toBe("");
  });
});
