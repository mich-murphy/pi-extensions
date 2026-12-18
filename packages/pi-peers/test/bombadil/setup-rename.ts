import { always, eventually } from "@antithesishq/bombadil";
import type { Formula } from "@antithesishq/bombadil";
import { actions, extract } from "@antithesishq/bombadil/terminal";
import type { ActionTemplate, State } from "@antithesishq/bombadil/terminal";
import { screenRows } from "../../../../test-support/bombadil-screen.ts";
import { command, ENTER, ESCAPE, key, lastKey, readScreen, stepToward, ui } from "./setup-keys.ts";
import type { Screen } from "./setup-keys.ts";

const MACHINE = "Machine";
const ACTIVATE = "Activate saved configuration";
const UPDATE = "Update gateway";
const RENAME = /^rename-[a-z]{1,8}$/u;
const SETUP = "\u0015/peers setup";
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
};

function runningMachine(screen: Screen): string | null {
  const lines = [screen.headline ?? "", ...screen.reported];
  const report = lines.find((line) => line.startsWith(SET_UP_AS));

  return report?.slice(SET_UP_AS.length) ?? null;
}

function draftedMachine(screen: Screen): string | undefined {
  const machine = screen.rows.find((row) => row.label === MACHINE)?.value;

  return machine !== undefined && RENAME.test(machine) && machine !== state.old
    ? machine
    : undefined;
}

function captureMachine(screen: Screen): void {
  state.old ??= runningMachine(screen);
  if (state.old === null || state.saved !== null) {
    return;
  }

  const machine = draftedMachine(screen);
  if (machine !== undefined) {
    state.saved = machine;
    state.beforeEdit = screen.consent?.count ?? 0;
  }
}

function captureDraft(screen: Screen): void {
  if (state.renameConsent !== 0) {
    return;
  }
  captureMachine(screen);
  const consent = screen.consent;
  if (state.saved !== null && consent?.action === "Apply" && consent.count > state.beforeEdit) {
    state.renameConsent = consent.count;
  }
}

function recordActivation(screen: Screen): void {
  const failure = screen.outcome === "fail" ? screen.headline : null;
  state.repeatedFailure ||= failure !== null && state.failure === failure;
  state.failure = failure;
  state.activations++;
}

function captureOutcome(screen: Screen): void {
  const consent = screen.consent;
  if (consent === null || state.renameConsent === 0 || screen.outcome === null) {
    return;
  }
  if (consent.count < state.renameConsent || state.handled >= consent.count) {
    return;
  }

  state.handled = consent.count;
  state.renameOutcome ||= consent.count === state.renameConsent;
  if (consent.action === "Activate") {
    recordActivation(screen);
  }
  state.updated ||= consent.action === "Update";
}

const rename = extract((sample: State) => {
  const screen = readScreen(sample);
  captureDraft(screen);
  captureOutcome(screen);

  return {
    ...state,
    outcome: screen.outcome,
    setupInEditor: screenRows(sample).some((row) => row.trim() === "/peers setup"),
    relevant:
      screen.consent?.count === state.renameConsent ||
      screen.consent?.action === "Activate" ||
      screen.consent?.action === "Update",
    outcomeText: screen.body.map((row) => row.trim()).join(" "),
    text: screenRows(sample)
      .map((row) => row.trim())
      .join(" "),
  };
});

export const renameWalkDone = (): boolean => {
  const seen = rename.current;

  return seen !== undefined && seen.renameOutcome && seen.activations >= 2 && seen.updated;
};

function target(screen: Screen): string {
  if (screen.rows.some((row) => row.label === "Connect and activate")) {
    return "Connect and activate";
  }

  if (screen.title?.endsWith(" › Update gateway") === true) {
    return UPDATE;
  }

  const seen = rename.current;
  if (seen !== undefined && seen.renameOutcome) {
    return seen.activations < 2 ? ACTIVATE : UPDATE;
  }

  return (rename.current?.saved ?? null) === null ? MACHINE : "Apply";
}

function editorKey(screen: Screen): ActionTemplate {
  return RENAME.test(screen.editorText ?? "")
    ? key(ENTER)
    : { TypeText: { Regexp: String.raw`\x15rename-[a-z]{1,8}` } };
}

function setupCommand(): ActionTemplate {
  const submitted = lastKey.current === SETUP || (rename.current?.setupInEditor ?? false);

  return submitted ? key(ENTER) : command(" setup");
}

function walk(screen: Screen): Array<ActionTemplate> {
  switch (screen.kind) {
    case "editor": {
      return [editorKey(screen)];
    }
    case "list": {
      const row = target(screen);

      return [stepToward(screen.rows, screen.selected, row)];
    }
    case "root": {
      return [stepToward(screen.rows, screen.selected, "Setup")];
    }
    case "outcome": {
      return [key(ENTER)];
    }
    case "report":
    case "toggle": {
      return [key(ESCAPE)];
    }
    case null: {
      return [setupCommand()];
    }
    case "progress": {
      return [{ Resize: { columns: 100, rows: 40 } }];
    }
  }

  return [];
}

export const renameKeys = actions(() => (ui.current === undefined ? [] : walk(ui.current)));

export const renameNeverShowsUnconfirmed: Formula = always(() => {
  const seen = rename.current;

  return (
    !seen?.renameConsent ||
    !/did not confirm the (?:restart|request)|the restart was not confirmed/iu.test(seen.text)
  );
});

export const renameNamesBothIds: Formula = always(() => {
  const seen = rename.current;
  if (
    !seen?.renameConsent ||
    seen.outcome === null ||
    seen.handled < seen.renameConsent ||
    !seen.relevant
  ) {
    return true;
  }

  return (
    seen.outcomeText.includes(`Running machine ID: ${seen.old}; saved machine ID: ${seen.saved}`) &&
    seen.outcomeText.includes("Close all Pi sessions using this socket") &&
    seen.outcomeText.includes("then reopen Pi")
  );
});

export const renameApplyHasOutcome: Formula = always(
  () =>
    !rename.current?.renameConsent ||
    eventually(() => rename.current?.renameOutcome ?? false).within(60, "seconds"),
);

export const renameActivateDoesNotRepeatFailure: Formula = always(
  () => !(rename.current?.repeatedFailure ?? false),
);

export const renameActionsReached: Formula = eventually(renameWalkDone).within(210, "seconds");
