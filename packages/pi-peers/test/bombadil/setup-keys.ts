import { always, eventually, next } from "@antithesishq/bombadil";
import type { Formula } from "@antithesishq/bombadil";
import { CharSet } from "@antithesishq/bombadil/actions";
import type { ActionGenerator } from "@antithesishq/bombadil/actions";
import { actions, extract, weighted } from "@antithesishq/bombadil/terminal";
import type { ActionTemplate, State } from "@antithesishq/bombadil/terminal";
import { CharSets, typeFromSet } from "@antithesishq/bombadil/terminal/defaults/actions";
import type { Screen } from "./peers-screen.ts";
import { settledScreen } from "./peers-screen.ts";
import { KEYS_PI_SCROLLS_WITH_BEFORE_EXTENSIONS_SEE_THEM } from "./settled-screen.ts";

export const ESCAPE = "\u001B";
export const ENTER = "\r";
const UP = "\u001B[A";
const DOWN = "\u001B[B";
const SETTING_UP = "peers ⋯ setting up";
const CONNECTED = "peers ✓";
const ROOT_OUTCOMES = new Map([
  [
    "Reconnect",
    /^(?:✓ Reconnected|✓ Connected with the saved settings|✗ Reconnect failed: |✗ Failed: )/u,
  ],
  ["Disable", /^(?:✓ Peers turned off|✗ Reset failed: |✗ Failed: )/u],
]);

export const ui = extract((state: State) => settledScreen(state).screen);
const settled = extract((state: State) => settledScreen(state).settled);
const exitStatus = extract((state: State) => state.exitStatus);
export const lastKey = extract((state: State) => settledScreen(state).pressed);
export const idle = (): boolean => {
  const view = ui.current;
  return (
    view !== undefined &&
    view.probe !== null &&
    view.dialog === null &&
    !view.loading &&
    !view.working
  );
};

export const key = (text: string): ActionTemplate => ({
  TypeText: { CharSet: CharSet.fromLiterals(text) },
});
const command = (suffix: string): ActionTemplate => ({
  TypeText: { Regexp: `${String.raw`\x15/peers`}${suffix}` },
});

export function issue(suffix = ""): ActionTemplate {
  return ui.current?.commandDraft === `/peers${suffix}` ? key(ENTER) : command(suffix);
}

export function commands(weights: {
  bare: number;
  setup: number;
  status: number;
  reset: number;
  doctor: number;
}) {
  return weighted([
    [weights.bare, command("")],
    [weights.setup, command(" setup")],
    [weights.status, command(" status")],
    [weights.reset, command(" reset")],
    [weights.doctor, command(" doctor")],
    [10, key(ENTER)],
  ]).when(idle);
}

const ANSWER = String.raw`127\.0\.0\.1:[0-9]{1,5}|\[::1\]:[0-9]{2,5}|[a-z][a-z0-9-]{0,12}|/[a-z]{1,8}(/[a-z.]{1,8}){0,2}|[0-9a-f]{64}|[A-Za-z ]{0,20}`;
const NAVIGATE = CharSet.fromLiterals(
  UP,
  DOWN,
  "j",
  "k",
  ...KEYS_PI_SCROLLS_WITH_BEFORE_EXTENSIONS_SEE_THEM,
);
const editing = () => ui.current?.dialog?.input === true;

export function dialogKeys(escape: number) {
  return weighted([
    [30, typeFromSet(NAVIGATE)],
    [20, key(ENTER)],
    [escape, key(ESCAPE)],
    [4, key(" ")],
    [14, actions(() => (editing() ? [{ TypeText: { Regexp: ANSWER } }] : []))],
    [4, typeFromSet(CharSet.fromLiterals("\u007F", "\u0015")).when(editing)],
    [3, typeFromSet(CharSets.UNICODE_SAFE).when(editing)],
  ]).when(() => (ui.current?.dialog ?? null) !== null);
}

export const compact: ActionTemplate = { Resize: { columns: 80, rows: 20 } };
export const wide: ActionTemplate = { Resize: { columns: 140, rows: 50 } };
export const resize = actions(() => [compact, wide]);
export const wait: ActionTemplate = { Wait: {} };

export function choose(view: Screen, prefix: string): Array<ActionTemplate> {
  const dialog = view.dialog;
  if (dialog === null) {
    return [];
  }
  const target = dialog.options.findIndex((option) => option.startsWith(prefix));
  const selected = dialog.options.indexOf(dialog.selected ?? "");
  if (target < 0 || selected < 0) {
    return [wide];
  }
  if (target === selected) {
    return [key(ENTER)];
  }
  return [key(target < selected ? UP : DOWN)];
}

export function approve(view: Screen): Array<ActionTemplate> {
  const action = view.dialog?.options.find((option) => option !== "Back");
  return action === undefined ? [key(ESCAPE)] : choose(view, action);
}

export function reviewAtCompactHeight(view: Screen): Array<ActionTemplate> {
  return view.height === 20 ? approve(view) : [compact];
}

export function readResult(view: Screen): Array<ActionTemplate> {
  return choose(view, view.dialog?.options.includes("Next page") === true ? "Next page" : "Close");
}

const CONSENT =
  /^(?:Apply|Link): Ready$|^(?:Repair|Update|Turn off peers|Activate|Reconnect|Remove link)$/u;
const isReview = (title: string | null | undefined) => title?.startsWith("Review ") === true;

export const towardApply = actions(() => {
  const view = ui.current;
  if (view === undefined) {
    return [];
  }
  if (view.dialog?.title === "Peers") {
    return choose(view, "Setup:");
  }
  if (view.result) {
    return readResult(view);
  }
  if (
    isReview(view.dialog?.title) ||
    (view.dialog?.options[0] === "Back" &&
      view.dialog.options.some((option) => CONSENT.test(option)))
  ) {
    return approve(view);
  }
  const target = view.dialog?.options.find((option) => CONSENT.test(option));
  return target === undefined ? [] : choose(view, target);
});

let rootReachedOnce = false;
let setupReachedOnce = false;
let backTakenOnce = false;
let outcomeSeenOnce = false;
let probeSeenOnce = false;
let previous: Screen | undefined;

const visits = extract((sample: State) => {
  const { screen: current, pressed } = settledScreen(sample);
  rootReachedOnce ||= current.dialog?.title === "Peers";
  setupReachedOnce ||=
    current.dialog?.title === "Setup" &&
    current.dialog.options.some((option) => option.startsWith("Apply:"));
  backTakenOnce ||=
    pressed === ESCAPE && previous?.dialog?.title === "Status" && current.dialog?.title === "Peers";
  outcomeSeenOnce ||= current.outcome !== null;
  probeSeenOnce ||= current.probe !== null;
  previous = current;
  return { rootReachedOnce, setupReachedOnce, backTakenOnce, outcomeSeenOnce, probeSeenOnce };
});

const openingKeys = actions(() => {
  const view = ui.current;
  if (view?.dialog?.title === "Peers") {
    return choose(view, "Status:");
  }
  if (view?.dialog?.title === "Status") {
    return [key(ESCAPE)];
  }
  return idle() ? [issue()] : [wait];
});

export function withRootAndBack(walk: ActionGenerator<ActionTemplate>) {
  return weighted([
    [1, openingKeys.when(() => settled.current && !visits.current.backTakenOnce)],
    [1, walk.when(() => settled.current && visits.current.backTakenOnce)],
    [1, actions(() => [wait]).when(() => !settled.current)],
  ]);
}

export const piKeepsRunning: Formula = always(() => exitStatus.current === null);
export const inputIsHandled: Formula = always(() =>
  eventually(() => settled.current).within(20, "seconds"),
);
export const probeAppears: Formula = eventually(
  () => visits.current?.probeSeenOnce ?? false,
).within(20, "seconds");
export const probeShown: Formula = always(
  () => !visits.current?.probeSeenOnce || (ui.current?.probe ?? null) !== null,
);
export const noUnreviewedWrite: Formula = always(
  () => !(ui.current?.probe ?? "").startsWith("probe:UNREVIEWED-WRITE"),
);
export const noUnreviewedChange: Formula = always(
  () => !(ui.current?.probe ?? "").startsWith("probe:UNREVIEWED-CHANGE"),
);

export const escapeClosesRoot: Formula = always(
  () =>
    ui.current?.dialog?.title !== "Peers" ||
    next(() => lastKey.current !== ESCAPE || ui.current?.dialog === null),
);

function escapeParent(
  title: string | null | undefined,
  direct: boolean,
): string | null | undefined {
  switch (title ?? "") {
    case "Status":
    case "Doctor":
    case "Reset": {
      return "Peers";
    }
    case "Setup": {
      return direct ? null : "Peers";
    }
    case "Permissions":
    case "Link": {
      return "Setup";
    }
    default: {
      return undefined;
    }
  }
}

let submitted = "";
let previousScreen: Screen | undefined;
let reviewParent: string | null | undefined;
const origin = extract((sample: State) => {
  const { screen, pressed } = settledScreen(sample);
  const before = previousScreen?.dialog?.title;
  const title = screen.dialog?.title;
  if (pressed === ENTER && previousScreen !== undefined && previousScreen.commandDraft !== null) {
    submitted = previousScreen.commandDraft;
  }
  if (isReview(title) && before !== title && pressed === ENTER) {
    reviewParent = before ?? null;
  }
  previousScreen = screen;
  return { directSetup: submitted === "/peers setup", reviewParent: reviewParent ?? null };
});

export const escapeGoesBack: Formula = always(() => {
  const view = ui.current;
  const title = view?.dialog?.title;
  let expected = escapeParent(title, origin.current?.directSetup ?? false);
  if (view?.dialog?.input ?? false) {
    expected = inputParent(title);
  } else if (isReview(title)) {
    expected = origin.current?.reviewParent;
  } else if (view?.result) {
    expected = null;
  }
  return (
    expected === undefined ||
    next(
      () =>
        lastKey.current !== ESCAPE ||
        (expected === null ? ui.current?.dialog === null : ui.current?.dialog?.title === expected),
    )
  );
});

function inputParent(title: string | null | undefined): string | undefined {
  if (/^(?:Machine|Scope|Label|Socket)(?::|$)/u.test(title ?? "")) {
    return "Setup";
  }
  return /^(?:Other computer|Port)(?::|$)/u.test(title ?? "") ? "Link" : undefined;
}

export const consentRequiresApproval: Formula = always(() => {
  const before = ui.current;
  const count = before?.consent?.count ?? 0;
  const approval = before?.dialog?.selected;
  const review = before?.dialog?.title;
  return next(() => {
    const consent = ui.current?.consent;
    if (consent === undefined || consent === null || consent.count <= count) {
      return true;
    }
    const label = consent.action === "Disable" ? "Turn off peers" : consent.action;
    return (
      lastKey.current === ENTER &&
      approval === label &&
      review === `Review ${label}` &&
      before?.dialog?.page === before?.dialog?.pages
    );
  });
});

export const menuFits: Formula = always(() => {
  const view = ui.current;
  return (
    view === undefined ||
    view.height < 20 ||
    !view.dialogHintShown ||
    (view.dialog !== null && view.dialog.title !== null)
  );
});

export const oneSelected: Formula = always(() => {
  const dialog = ui.current?.dialog;
  return dialog === undefined || dialog === null || dialog.input || dialog.highlights === 1;
});
export const outcomeReadable: Formula = always(
  () =>
    ui.current === undefined ||
    ui.current.headline === null ||
    (ui.current.outcome !== null && ui.current.nextFollows),
);
export const rootOutcomesMatch: Formula = always(() => {
  const view = ui.current;
  const expected = ROOT_OUTCOMES.get(view?.consent?.action ?? "");
  return (
    view === undefined ||
    view.headline === null ||
    expected === undefined ||
    expected.test(view.headline)
  );
});

export const applyHasOutcome: Formula = always(() => {
  const view = ui.current;
  if (view === undefined || (!view.working && view.footer !== SETTING_UP)) {
    return true;
  }
  const before = view.reports;
  return eventually(() => ui.current?.result || (ui.current?.reports ?? 0) > before).within(
    60,
    "seconds",
  );
});

export const footerAgrees: Formula = always(() => {
  const view = ui.current;
  if (view?.footer === SETTING_UP) {
    return eventually(() => ui.current?.footer !== SETTING_UP).within(60, "seconds");
  }
  if (view === undefined || view.headline === null) {
    return true;
  }
  const connected = view.headline.startsWith("✓ Peers set up");
  return eventually(() =>
    connected ? ui.current?.footer === CONNECTED : ui.current?.footer !== SETTING_UP,
  ).within(10, "seconds");
});

export const rootReached: Formula = eventually(
  () => visits.current?.rootReachedOnce ?? false,
).within(20, "seconds");
export const submenuReached: Formula = eventually(
  () => visits.current?.setupReachedOnce ?? false,
).within(45, "seconds");
export const backTaken: Formula = eventually(() => visits.current?.backTakenOnce ?? false).within(
  60,
  "seconds",
);
export const applyReached: Formula = eventually(
  () => (ui.current?.working || ui.current?.result) ?? false,
).within(90, "seconds");
export const outcomeSeen = (): boolean => visits.current?.outcomeSeenOnce ?? false;
export const outcomeShown: Formula = eventually(outcomeSeen).within(100, "seconds");
