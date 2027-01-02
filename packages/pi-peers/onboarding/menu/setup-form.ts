import { normalize } from "node:path";
import { stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import { isLabel, isSocketPath, SOCKET_PATH_MAX_BYTES } from "../../adapter/config.ts";
import { localPlan, permissions } from "../plan.ts";
import type { LocalChoices, LocalPlan } from "../plan.ts";
import { displayValue, showReport } from "./dialogs.ts";
import type { Dialogs } from "./dialogs.ts";
import { BLOCKED_HELP, editText, gateText, review } from "./forms.ts";
import type { Flow, Gate, Progress } from "./forms.ts";
import type { Outcome, Step } from "./progress.ts";

export type SetupDraft = {
  choices: LocalChoices;
  socket: string;
  socketRequired: boolean;
  shared: boolean;
};

export type SetupChoice = {
  readonly plan: LocalPlan;
  readonly shared: boolean;
};

type Field = "machineId" | "scopeId" | "label";

function validateField(field: Field, value: string): string | undefined {
  if (field === "machineId") {
    return /^[a-z][a-z0-9-]{0,31}$/u.test(value)
      ? undefined
      : "Use lowercase letters, digits and dashes, starting with a letter (at most 32).";
  }

  if (field === "scopeId") {
    return /^[A-Za-z0-9_-]{1,64}$/u.test(value)
      ? undefined
      : "Use 1–64 letters, digits, dashes or underscores.";
  }

  return isLabel(value) ? undefined : "Use 1–128 bytes of visible text.";
}

function validateSocket(value: string): string | undefined {
  return isSocketPath(value) &&
    normalize(value) === value &&
    !/^\/(?:private\/)?(?:tmp|var\/folders)(?:\/|$)/u.test(value)
    ? undefined
    : `Use a normalized absolute file path of at most ${SOCKET_PATH_MAX_BYTES} bytes, outside OS temporary storage.`;
}

const labels: Record<Field, string> = { machineId: "Machine", scopeId: "Scope", label: "Label" };

const descriptions: Record<Field, string> = {
  machineId: "How other sessions name this computer. Lowercase letters, digits and dashes.",
  scopeId: "Sessions only see peers in the same scope. It covers every project on this account.",
  label: "The name other sessions see for this Pi.",
};

const PERMISSION_TEXT: Record<(typeof permissions)[number], string> = {
  discover: "See that this session exists",
  push: "Send messages to this session (can wake the model at provider cost)",
};

function invalidField(choices: LocalChoices): Field | undefined {
  return (["machineId", "scopeId", "label"] as const).find(
    (field) => validateField(field, choices[field]) !== undefined,
  );
}

function localGate(
  choices: LocalChoices,
  socket: string,
  socketRequired: boolean,
): Gate<LocalPlan> {
  if (socketRequired && socket === "") {
    return { kind: "missing", reason: "Socket" };
  }

  const invalid = invalidField(choices);

  if (invalid !== undefined) {
    return { kind: "invalid", reason: `check ${labels[invalid]}` };
  }

  if (socketRequired && validateSocket(socket) !== undefined) {
    return { kind: "invalid", reason: "check Socket" };
  }

  try {
    return { kind: "ready", value: localPlan(choices, socket) };
  } catch {
    return { kind: "invalid", reason: "check the settings above" };
  }
}

function applyState(draft: SetupDraft): Gate<SetupChoice> {
  const local = localGate(draft.choices, draft.socket, draft.socketRequired);

  return local.kind === "ready"
    ? { kind: "ready", value: { plan: local.value, shared: draft.shared } }
    : local;
}

function sameChoices(left: LocalChoices, right: LocalChoices): boolean {
  return (
    left.machineId === right.machineId &&
    left.scopeId === right.scopeId &&
    left.label === right.label &&
    left.permissions.length === right.permissions.length &&
    permissions.every(
      (permission) =>
        left.permissions.includes(permission) === right.permissions.includes(permission),
    )
  );
}

function editState(
  saved: LocalChoices,
  edited: LocalChoices,
  rebuild: ((choices: LocalChoices) => LocalPlan) | undefined,
): Gate<LocalPlan> {
  if (sameChoices(saved, edited)) {
    return { kind: "unchanged" };
  }

  const invalid = invalidField(edited);

  if (invalid !== undefined) {
    return { kind: "invalid", reason: `check ${labels[invalid]}` };
  }

  if (rebuild === undefined) {
    return {
      kind: "blocked",
      reason: "settings were edited by hand — change pi-peers.json by hand or Reset",
    };
  }

  try {
    return { kind: "ready", value: rebuild(edited) };
  } catch {
    return { kind: "invalid", reason: "check the settings above" };
  }
}

const localFields = ["machineId", "scopeId", "label"] as const;
const CHOICE_WIDTH = 76;
const PERMISSIONS_HELP = "What other sessions on this account may do with this one.";
const LABEL_ONLY_RESTART =
  "Label-only edits skip restart if the saved gateway settings are already live.";
const IDENTITY = "Linked identity (fixed)";
const BACK = "Back";

type ChoicesDraft = { choices: LocalChoices };

function permissionLabel(choices: LocalChoices): string {
  return `Permissions: ${choices.permissions.length} of ${permissions.length} on`;
}

function choiceLabels({ choices }: ChoicesDraft, fixedIdentity?: string): Array<string> {
  const fields = fixedIdentity === undefined ? localFields : (["label"] as const);
  return fields.map((field) => {
    const text = `${labels[field]}: ${displayValue(choices[field])}`;
    return stripTerminalSequences(truncateToWidth(text, CHOICE_WIDTH, "…"));
  });
}

async function editPermissions(dialog: Dialogs, draft: ChoicesDraft): Promise<void> {
  const current = draft.choices.permissions;
  const options = permissions.map(
    (id) => `${id}: ${current.includes(id) ? "On" : "Off"} — ${PERMISSION_TEXT[id]}`,
  );
  const answer = await dialog.select(
    `Permissions\n${PERMISSIONS_HELP}\nSelect a permission to toggle it.`,
    [BACK, ...options],
  );
  const changed = answer === undefined ? undefined : permissions[options.indexOf(answer)];
  if (changed !== undefined) {
    draft.choices = {
      ...draft.choices,
      permissions: permissions.filter((id) => current.includes(id) !== (id === changed)),
    };
    await editPermissions(dialog, draft);
  }
}

async function editChoice(
  dialog: Dialogs,
  draft: ChoicesDraft,
  answer: string,
  fixedIdentity?: string,
): Promise<void> {
  if (answer === permissionLabel(draft.choices)) {
    await editPermissions(dialog, draft);
    return;
  }

  if (answer === IDENTITY && fixedIdentity !== undefined) {
    await showReport(dialog, IDENTITY, [fixedIdentity]);
    return;
  }
  const field =
    fixedIdentity === undefined ? localFields[choiceLabels(draft).indexOf(answer)] : "label";
  if (field === undefined) {
    return;
  }
  const value = await editText(dialog, {
    label: labels[field],
    current: draft.choices[field],
    description: descriptions[field],
    validate: (input) => validateField(field, input),
  });
  if (value !== undefined) {
    draft.choices = { ...draft.choices, [field]: value };
  }
}

async function editSocket(
  dialog: Dialogs,
  draft: SetupDraft,
  probe: (socket: string) => Promise<boolean>,
  description = "A short private path for the gateway socket; the default is too long here.",
): Promise<void> {
  const socket = await editText(dialog, {
    label: "Socket",
    current: draft.socket,
    description,
    validate: validateSocket,
  });
  if (socket === undefined) {
    return;
  }
  try {
    const shared = await probe(socket);
    if (dialog.active()) {
      draft.socket = socket;
      draft.shared = shared;
    }
  } catch {
    await editSocket(
      dialog,
      draft,
      probe,
      "The socket could not be checked. Enter another private path or go back.",
    );
  }
}

type SetupFormOptions = Parameters<typeof setupForm>[0];

async function reviewSetup(
  dialog: Dialogs,
  run: Progress,
  state: Gate<SetupChoice>,
  options: SetupFormOptions,
): Promise<boolean> {
  const details = state.kind === "ready" ? [options.details(state.value)] : [];
  const reason = state.kind === "ready" ? undefined : `Apply is not ready: ${gateText(state)}`;
  const blocked = options.blocked === undefined ? reason : BLOCKED_HELP;
  return (
    (await review(dialog, "Apply", details, blocked)) &&
    state.kind === "ready" &&
    run("Apply", "Applying", async (step) => options.apply(state.value, step))
  );
}

export function setupForm(options: {
  readonly draft: SetupDraft;
  readonly blocked?: string;
  readonly details: (choice: SetupChoice) => string;
  readonly apply: (choice: SetupChoice, step: Step) => Promise<Outcome>;
  readonly probe: (socket: string) => Promise<boolean>;
}): Flow {
  const { draft } = options;
  const present: Flow = async (dialog, run) => {
    const state = applyState(draft);
    const blocked = options.blocked === undefined ? undefined : BLOCKED_HELP;
    const apply = `Apply: ${blocked === undefined ? gateText(state) : `Blocked: ${options.blocked ?? ""}`}`;
    const socket = `Socket: ${draft.socket === "" ? "Required" : displayValue(draft.socket)}`;
    const answer = await dialog.select("Setup\nNothing changes until you approve Apply.", [
      ...choiceLabels(draft),
      permissionLabel(draft.choices),
      ...(draft.socketRequired ? [socket] : []),
      apply,
      BACK,
    ]);
    if (answer === undefined || answer === BACK) {
      return false;
    }
    if (answer === apply) {
      if (await reviewSetup(dialog, run, state, options)) {
        return true;
      }
    } else if (answer === socket) {
      await editSocket(dialog, draft, options.probe);
    } else {
      await editChoice(dialog, draft, answer);
    }
    return present(dialog, run);
  };
  return present;
}

export type ManageFormOptions = {
  readonly fixedIdentity?: string;
  readonly saved: LocalChoices;
  readonly rebuild?: (choices: LocalChoices) => LocalPlan;
  readonly details: (plan: LocalPlan | undefined) => ReadonlyArray<string>;
  readonly apply: (plan: LocalPlan, step: Step) => Promise<Outcome>;
  readonly actions: ReadonlyArray<{ readonly label: string; readonly open: Flow }>;
};

export function manageForm(options: ManageFormOptions): Flow {
  const draft = { choices: options.saved };
  const present: Flow = async (dialog, run) => {
    const state = editState(options.saved, draft.choices, options.rebuild);
    const apply = `Apply: ${gateText(state)}`;
    const answer = await dialog.select("Setup", [
      ...(options.fixedIdentity === undefined ? [] : [IDENTITY]),
      ...choiceLabels(draft, options.fixedIdentity),
      permissionLabel(draft.choices),
      apply,
      ...options.actions.map(({ label }) => label),
    ]);
    if (answer === undefined) {
      return false;
    }
    if (answer === apply) {
      const plan = state.kind === "ready" ? state.value : undefined;
      const reason = plan === undefined ? `Apply is not ready: ${gateText(state)}` : undefined;
      if (
        (await review(dialog, "Apply", [LABEL_ONLY_RESTART, ...options.details(plan)], reason)) &&
        plan !== undefined
      ) {
        return run("Apply", "Applying", async (step) => options.apply(plan, step));
      }
    } else {
      const action = options.actions.find(({ label }) => label === answer);
      if (action === undefined) {
        await editChoice(dialog, draft, answer, options.fixedIdentity);
      } else if (await action.open(dialog, run)) {
        return true;
      }
    }
    return present(dialog, run);
  };
  return present;
}
