import { actions, weighted } from "@antithesishq/bombadil/terminal";
import { setupEdits, setupEditsDone } from "./setup-edits.ts";
import {
  commands,
  dialogKeys,
  idle,
  outcomeSeen,
  resize,
  towardApply,
  ui,
  wait,
  withRootAndBack,
} from "./setup-keys.ts";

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
  inputIsHandled,
  menuFits,
  noUnreviewedChange,
  noUnreviewedWrite,
  oneSelected,
  outcomeReadable,
  outcomeShown,
  piKeepsRunning,
  probeAppears,
  probeShown,
  rootOutcomesMatch,
  rootReached,
  submenuReached,
} from "./setup-keys.ts";

export const setupKeys = withRootAndBack(
  weighted([
    [1, setupEdits.when(() => !setupEditsDone())],
    [1, towardApply.when(() => setupEditsDone() && !outcomeSeen())],
    [
      1,
      weighted([
        [10, commands({ bare: 6, setup: 3, status: 2, reset: 1, doctor: 1 })],
        [30, dialogKeys(12)],
        [12, towardApply],
        [1, resize],
      ]).when(outcomeSeen),
    ],
    [1, actions(() => [wait]).when(() => !idle() && ui.current?.dialog === null)],
  ]),
);
