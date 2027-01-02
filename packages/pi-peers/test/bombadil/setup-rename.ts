import { always, eventually } from "@antithesishq/bombadil";
import type { Formula } from "@antithesishq/bombadil";
import { actions, extract } from "@antithesishq/bombadil/terminal";
import type { ActionTemplate, State } from "@antithesishq/bombadil/terminal";
import type { Screen } from "./peers-screen.ts";
import { settledScreen } from "./peers-screen.ts";
import {
  choose,
  ENTER,
  ESCAPE,
  idle,
  issue,
  key,
  readResult,
  reviewAtCompactHeight,
  ui,
  wait,
} from "./setup-keys.ts";

const MACHINE = "Machine: ";
const ACTIVATE = "Activate saved configuration";
const UPDATE = "Update gateway";
const RENAME = /^rename-[a-z]{1,8}$/u;
const SET_UP_AS = "✓ Peers set up — connected as ";

const state = {
  old: null as string | null,
  saved: null as string | null,
  beforeEdit: 0,
  renameConsent: 0,
  handled: 0,
  renameOutcome: false,
  activations: 0,
  updated: false,
  failure: null as string | null,
  repeatedFailure: false,
  missingIdentity: false,
};

function captureDraft(screen: Screen): void {
  if (screen.headline?.startsWith(SET_UP_AS) === true) {
    state.old ??= screen.headline.slice(SET_UP_AS.length);
  }
  if (state.old === null || state.renameConsent !== 0) {
    return;
  }
  const machine = screen.dialog?.options
    .find((option) => option.startsWith(MACHINE))
    ?.slice(MACHINE.length);
  if (
    state.saved === null &&
    machine !== undefined &&
    RENAME.test(machine) &&
    machine !== state.old
  ) {
    state.saved = machine;
    state.beforeEdit = screen.consent?.count ?? 0;
  }
  const consent = screen.consent;
  if (state.saved !== null && consent?.action === "Apply" && consent.count > state.beforeEdit) {
    state.renameConsent = consent.count;
  }
}

function recordActivation(failure: string | null): void {
  state.repeatedFailure ||= failure !== null && state.failure === failure;
  state.failure = failure;
  state.activations++;
}

const resultPages = new Map<number, ReadonlyArray<string>>();
let resultCount = 0;
let failure: string | null = null;

function captureOutcome(screen: Screen): void {
  const consent = screen.consent;
  const dialog = screen.dialog;
  if (
    consent === null ||
    state.renameConsent === 0 ||
    dialog === null ||
    !screen.result ||
    state.updated
  ) {
    return;
  }
  if (consent.count < state.renameConsent || state.handled >= consent.count) {
    return;
  }
  if (resultCount !== consent.count) {
    resultCount = consent.count;
    resultPages.clear();
    failure = null;
  }
  resultPages.set(dialog.page, dialog.lines);
  if (screen.outcome === "fail") {
    failure = screen.headline;
  }
  if (dialog.page !== dialog.pages) {
    return;
  }

  state.handled = consent.count;
  state.renameOutcome ||= consent.count === state.renameConsent;
  if (consent.action === "Activate") {
    recordActivation(failure);
  }
  state.updated ||= consent.action === "Update";
  const outcomeText = [...resultPages.values()].flat().join(" ");
  state.missingIdentity ||=
    !outcomeText.includes(`Running machine ID: ${state.old}; saved machine ID: ${state.saved}`) ||
    !outcomeText.includes("Close all Pi sessions using this socket") ||
    !outcomeText.includes("then reopen Pi");
}

const rename = extract((sample: State) => {
  const { screen } = settledScreen(sample);
  captureDraft(screen);
  captureOutcome(screen);
  return { ...state, text: screen.text };
});

export const renameWalkDone = (): boolean => {
  const seen = rename.current;
  return seen !== undefined && seen.renameOutcome && seen.activations >= 2 && seen.updated;
};

function target(): string {
  const seen = rename.current;
  if (seen?.renameOutcome) {
    return seen.activations < 2 ? ACTIVATE : UPDATE;
  }
  return (seen?.saved ?? null) === null ? MACHINE : "Apply: Ready";
}

function walk(screen: Screen): Array<ActionTemplate> {
  if (screen.dialog === null) {
    if (!idle()) {
      return [wait];
    }
    return [issue(" setup")];
  }
  if (screen.result) {
    return readResult(screen);
  }
  if (screen.dialog.input) {
    if (RENAME.test(screen.dialog.inputText ?? "")) {
      return [key(ENTER)];
    }
    return [{ TypeText: { Regexp: "rename-[a-z]{1,8}" } }];
  }
  if (screen.dialog.title?.startsWith("Review ") === true) {
    return reviewAtCompactHeight(screen);
  }
  if (screen.dialog.title === "Setup") {
    return choose(screen, target());
  }
  if (screen.dialog.title === "Peers") {
    return choose(screen, "Setup:");
  }
  return [key(ESCAPE)];
}

export const renameKeys = actions(() => (ui.current === undefined ? [] : walk(ui.current)));

export const renameNeverShowsUnconfirmed: Formula = always(() => {
  const seen = rename.current;
  return (
    !seen?.renameConsent ||
    !/did not confirm the (?:restart|request)|the restart was not confirmed/iu.test(seen.text)
  );
});

export const renameNamesBothIds: Formula = always(() => !rename.current?.missingIdentity);

export const renameApplyHasOutcome: Formula = always(
  () =>
    !rename.current?.renameConsent ||
    eventually(() => rename.current?.renameOutcome ?? false).within(60, "seconds"),
);

export const renameActivateDoesNotRepeatFailure: Formula = always(
  () => !(rename.current?.repeatedFailure ?? false),
);

export const renameActionsReached: Formula = eventually(renameWalkDone).within(210, "seconds");
