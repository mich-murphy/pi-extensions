import { always, eventually } from "@antithesishq/bombadil";
import type { Formula } from "@antithesishq/bombadil";
import { actions, extract, weighted } from "@antithesishq/bombadil/terminal";
import type { ActionTemplate, State } from "@antithesishq/bombadil/terminal";
import { typedText } from "../../../../test-support/bombadil-screen.ts";
import { readScreen } from "./peers-screen.ts";
import type { Screen } from "./peers-screen.ts";
import { setupEdits, setupEditsDone } from "./setup-edits.ts";
import {
  compact,
  choose,
  commands,
  dialogKeys,
  ESCAPE,
  idle,
  issue,
  key,
  readResult,
  resize,
  reviewAtCompactHeight,
  towardApply,
  ui,
  wait,
  withRootAndBack,
} from "./setup-keys.ts";
import { renameKeys, renameWalkDone } from "./setup-rename.ts";

export {
  renameActionsReached,
  renameActivateDoesNotRepeatFailure,
  renameApplyHasOutcome,
  renameNamesBothIds,
  renameNeverShowsUnconfirmed,
} from "./setup-rename.ts";
export { noReplacementChars } from "@antithesishq/bombadil/terminal/defaults/properties";
export { cancelledReviewDoesNotConsent, setupEditsReached } from "./setup-edits.ts";
export {
  applyHasOutcome,
  applyReached,
  backTaken,
  consentRequiresApproval,
  escapeClosesRoot,
  escapeGoesBack,
  footerAgrees,
  menuFits,
  noUnreviewedChange,
  noUnreviewedWrite,
  oneSelected,
  outcomeReadable,
  piKeepsRunning,
  probeAppears,
  probeShown,
  rootOutcomesMatch,
  rootReached,
  submenuReached,
} from "./setup-keys.ts";

const RESET_ACTION = "Disable";
const TURNED_OFF = "✓ Peers turned off";
const SET_UP = "✓ Peers set up";
const RESET_REVIEW = "Review Turn off peers";
const REPAIR_REVIEW = "Review Repair";
const REPAIRED = /^(?:✓ |! )Installation repaired\b/u;

const sticky = {
  succeeded: false,
  statusSeen: false,
  repair: false,
  resetReached: false,
  resetCancelled: false,
  resetConsent: 0,
  turnedOff: 0,
};

function noteReset(screen: Screen): void {
  const consent = screen.consent;
  sticky.resetReached ||= sticky.succeeded && screen.dialog?.title === RESET_REVIEW;
  if (consent?.action !== RESET_ACTION) {
    return;
  }
  sticky.resetConsent = Math.max(sticky.resetConsent, consent.count);
  if (
    (screen.headline?.startsWith(TURNED_OFF) === true || screen.statusOff) &&
    screen.footer !== "peers ✓"
  ) {
    sticky.turnedOff = Math.max(sticky.turnedOff, consent.count);
  }
}

let previous: Screen | undefined;

const memory = extract((state: State) => {
  const screen = readScreen(state);
  sticky.succeeded ||= screen.outcome === "ok" && screen.headline?.startsWith(SET_UP) === true;
  sticky.statusSeen ||= sticky.succeeded && screen.connectedShown;
  sticky.repair ||= screen.consent?.action === "Repair" && REPAIRED.test(screen.headline ?? "");
  noteReset(screen);
  sticky.resetCancelled ||=
    typedText(state) === ESCAPE &&
    previous?.dialog?.title === RESET_REVIEW &&
    screen.dialog?.title === "Peers" &&
    previous.consent?.count === screen.consent?.count;
  previous = screen;
  return { ...sticky };
});

const succeeded = () => memory.current?.succeeded ?? false;
const resetDone = () => (memory.current?.turnedOff ?? 0) > 0;

function resetReview(view: Screen) {
  if (view.height !== 20) {
    return [compact];
  }
  return memory.current?.resetCancelled ? reviewAtCompactHeight(view) : [key(ESCAPE)];
}

function openNextMenu() {
  const setup = memory.current?.statusSeen && !memory.current.repair;
  return idle() ? [issue(setup ? " setup" : "")] : [wait];
}

const afterSuccess = actions((): Array<ActionTemplate> => {
  const view = ui.current;
  if (view === undefined) {
    return [wait];
  }
  if (view.result) {
    return readResult(view);
  }
  if (view.dialog === null) {
    return openNextMenu();
  }
  switch (view.dialog.title ?? "") {
    case "Peers": {
      if (!memory.current?.statusSeen) {
        return choose(view, "Status:");
      }
      return choose(view, memory.current.repair ? "Reset" : "Setup:");
    }
    case "Setup": {
      return memory.current?.repair ? [key(ESCAPE)] : choose(view, "Link a remote computer");
    }
    case RESET_REVIEW: {
      return resetReview(view);
    }
    case REPAIR_REVIEW: {
      return reviewAtCompactHeight(view);
    }
    default: {
      return [key(ESCAPE)];
    }
  }
});

export const successKeys = withRootAndBack(
  weighted([
    [1, setupEdits.when(() => !setupEditsDone())],
    [1, towardApply.when(() => setupEditsDone() && !succeeded())],
    [1, renameKeys.when(() => succeeded() && !renameWalkDone())],
    [1, afterSuccess.when(() => renameWalkDone() && !resetDone())],
    [
      1,
      weighted([
        [6, commands({ bare: 3, setup: 3, status: 2, reset: 1, doctor: 1 })],
        [30, dialogKeys(4)],
        [25, towardApply],
        [1, resize],
      ]).when(resetDone),
    ],
    [1, actions(() => [wait]).when(() => !idle() && ui.current?.dialog === null)],
  ]),
);

export const setupSucceeds: Formula = eventually(succeeded).within(150, "seconds");
export const footerConnected: Formula = eventually(
  () => succeeded() && ui.current?.footer === "peers ✓",
).within(160, "seconds");
export const statusConnected: Formula = eventually(
  () => memory.current?.statusSeen ?? false,
).within(200, "seconds");
export const repairReplacesGateway: Formula = eventually(
  () => memory.current?.repair ?? false,
).within(220, "seconds");
export const resetReached: Formula = eventually(() => memory.current?.resetReached ?? false).within(
  220,
  "seconds",
);
export const resetReviewCanBeCancelled: Formula = eventually(
  () => memory.current?.resetCancelled ?? false,
).within(220, "seconds");
export const resetDisconnects: Formula = always(() => {
  const consent = memory.current?.resetConsent ?? 0;
  return (
    consent === 0 ||
    eventually(() => (memory.current?.turnedOff ?? 0) >= consent).within(30, "seconds")
  );
});
export const resetConsented: Formula = eventually(
  () => (memory.current?.resetConsent ?? 0) > 0,
).within(225, "seconds");
