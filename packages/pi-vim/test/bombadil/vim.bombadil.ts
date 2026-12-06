import { always, eventually, next } from "@antithesishq/bombadil";
import type { Formula } from "@antithesishq/bombadil";
import { CharSet } from "@antithesishq/bombadil/actions";
import { actions, extract, weighted } from "@antithesishq/bombadil/terminal";
import type { ActionTemplate, State } from "@antithesishq/bombadil/terminal";
import { CharSets, typeFromSet } from "@antithesishq/bombadil/terminal/defaults/actions";
import { screenRows, typedText } from "../../../../test-support/bombadil-screen.ts";
import { ACCEPTED, SENTINEL } from "./vim-submit.ts";

export { noReplacementChars } from "@antithesishq/bombadil/terminal/defaults/properties";

type Mode = "INSERT" | "NORMAL";

type Screen = {
  mode: Mode;
  pending: string;
  width: number;
  rows: Array<Array<string>>;
  cursor: { row: number; col: number };
  clipped: boolean;
  labelAtEnd: boolean;
};

const LABEL = /^─.* (?<mode>INSERT|NORMAL)(?: (?<pending>\S+))?$/u;

function labelRow(rows: ReadonlyArray<string>): number {
  let index = rows.length - 1;

  while (index >= 0 && !LABEL.test(rows[index] ?? "")) {
    index--;
  }

  return index;
}

function topBorder(rows: ReadonlyArray<string>, bottom: number): number {
  let index = bottom - 1;

  while (index >= 0 && !(rows[index] ?? "").startsWith("─")) {
    index--;
  }

  return index;
}

function rowCells(state: State, index: number): Array<string> {
  const cells = state.grid.row(index).map((cell) => cell.contents);

  while (cells.length > 0 && cells.at(-1) === " ") {
    cells.pop();
  }

  return cells;
}

type Label = { mode: Mode; pending: string };

function labelParts(row: string): Label {
  const groups = LABEL.exec(row)?.groups;

  return { mode: groups?.mode === "INSERT" ? "INSERT" : "NORMAL", pending: groups?.pending ?? "" };
}

function textRows(state: State, top: number, bottom: number): Array<Array<string>> {
  const text: Array<Array<string>> = [];

  for (let index = top + 1; index < bottom; index++) {
    text.push(rowCells(state, index));
  }

  return text;
}

function isClipped(top: string, bottom: string): boolean {
  return !/^─+$/u.test(top) || bottom.includes(" more ");
}

function readEditor(state: State): Screen | null {
  const rows = screenRows(state);
  const bottom = labelRow(rows);

  if (bottom < 0) {
    return null;
  }

  const top = topBorder(rows, bottom);
  const { mode, pending } = labelParts(rows[bottom] ?? "");
  const label = pending === "" ? ` ${mode} ` : ` ${mode} ${pending} `;

  return {
    mode,
    pending,
    width: state.grid.size.columns,
    rows: textRows(state, top, bottom),
    cursor: { row: state.cursor.position.row - top - 1, col: state.cursor.position.column },
    clipped: isClipped(rows[top] ?? "", rows[bottom] ?? ""),
    labelAtEnd: state.grid.rowText(bottom).endsWith(label),
  };
}

const editor = extract((state: State) => readEditor(state));
const exitStatus = extract((state: State) => state.exitStatus);
const lastKey = extract((state: State) => typedText(state));

const resized = extract((state: State) => {
  return state.lastAction !== null && "Resize" in state.lastAction;
});

const PRINTABLE = CharSet.union(
  CharSet.fromRange(0x20, 0x20),
  CharSet.fromRange(0x22, 0x2e),
  CharSet.fromRange(0x30, 0x3f),
  CharSet.fromRange(0x41, 0x7e),
  CharSets.UNICODE_LATIN_EXTENDED,
  CharSets.UNICODE_CJK,
  CharSets.UNICODE_EMOTICONS,
);

const VIM_KEYS = CharSet.fromLiterals(..."iaAIoOhjklwb0$xDCudc".split(""));
const ESCAPE = CharSet.fromLiterals("\u001B");

const EDITING_KEYS = {
  enter: "\r",
  backspace: "\u007F",
  ctrlA: "\u0001",
  ctrlE: "\u0005",
  ctrlK: "\u000B",
  ctrlU: "\u0015",
  ctrlW: "\u0017",
  ctrlY: "\u0019",
  ctrlUnderscoreUndo: "\u001F",
  home: "\u001B[H",
  end: "\u001B[F",
  delete: "\u001B[3~",
};

const EDITING = CharSet.union(
  CharSet.fromLiterals(...Object.values(EDITING_KEYS)),
  CharSets.CONTROL_ARROWS,
  CharSets.CONTROL_ARROWS_MODIFIED,
  CharSets.CONTROL_EDITING_ALT,
);

const INERT_WHOLE_CHARACTERS_NEVER_SPLIT_INTO_SURROGATES = [
  ..."zqZQXYgGmMnNpPrRsStTvVeEfFyY~#%^&*()_+=-;:'\",.<>?|`".split(""),
  "漢",
  "字",
  "é",
  "😀",
];

const RESIZE = {
  Resize: { columns: [60, 140], rows: [20, 50] },
} satisfies ActionTemplate;

const labelShown = (): boolean => editor.current !== null;

const keys = weighted([
  [30, typeFromSet(VIM_KEYS)],
  [20, typeFromSet(ESCAPE)],
  [10, typeFromSet(PRINTABLE)],
  [10, typeFromSet(CharSet.fromLiterals(...INERT_WHOLE_CHARACTERS_NEVER_SPLIT_INTO_SURROGATES))],
  [8, actions(() => [{ TypeText: { Regexp: "(dd){0,2}cc([a-z]{1,5}|漢|字|😀|é| ){1,8}" } }])],
  [4, actions(() => [{ TypeText: { Regexp: "(dd){0,2}cc(漢|字|😀|[a-z]){2,6}" } }])],
  [2, actions(() => [{ TypeText: { Regexp: "[a-z]{4,9}( [a-z]{4,9}){14,24}" } }])],
  [8, typeFromSet(EDITING)],
  [2, actions(() => [RESIZE])],
  [10, actions(() => [RESIZE]).when(() => (editor.current?.pending ?? "") !== "")],
  [6, typeFromSet(CharSet.fromLiterals("d", "c")).when(() => normalIdle())],
  [10, typeFromSet(CharSet.fromLiterals("d", "c", "w", "i")).when(() => pendingShown())],
  [10, typeFromSet(CharSet.fromLiterals("0", "b", "h")).when(() => normalIdle())],
  [20, actions(towardWide).when(() => wideColumns().length > 0 && !onWide())],
  [60, typeFromSet(CharSet.fromLiterals("x")).when(() => onWide())],
]).when(labelShown);

const UNCHANGED_SIZE_WAITS_UNTIL_SESSION_START_INSTALLS_THE_VIM_EDITOR = {
  Resize: { columns: 100, rows: 40 },
} satisfies ActionTemplate;

export const vimKeys = weighted([
  [100, keys.when(() => submitFinished())],
  [100, actions(guidedAction).when(() => labelShown() && !submitFinished())],
  [
    1,
    actions(() => [UNCHANGED_SIZE_WAITS_UNTIL_SESSION_START_INSTALLS_THE_VIM_EDITOR]).when(
      () => !labelShown(),
    ),
  ],
]);

const graphemes = (cells: ReadonlyArray<string>): Array<string> =>
  cells.filter((cell) => cell !== "");

const textOf = (screen: Screen): string =>
  screen.rows
    .map((row) => graphemes(row).join(""))
    .join("\n")
    .trim();

const compact = (screen: Screen): string => screen.rows.flat().join("").replaceAll(/\s/gu, "");

const normalIdle = (): boolean =>
  editor.current?.mode === "NORMAL" && editor.current.pending === "";

const pendingShown = (): boolean => (editor.current?.pending ?? "") !== "";

function oneIdleLine(screen: Screen | null): screen is Screen {
  return normalIdle() && screen !== null && screen.rows.length === 1 && !screen.clipped;
}

function onDrawnCharacter(screen: Screen | null): screen is Screen {
  if (!oneIdleLine(screen) || screen.cursor.row !== 0) {
    return false;
  }

  const cells = screen.rows[0] ?? [];

  return screen.cursor.col < cells.length && cells[screen.cursor.col] !== "";
}

function wideColumns(): Array<number> {
  const screen = editor.current;

  if (!onDrawnCharacter(screen)) {
    return [];
  }

  const cells = screen.rows[0] ?? [];

  return cells.flatMap((cell, index) => (cell !== "" && cells[index + 1] === "" ? [index] : []));
}

function onWide(): boolean {
  return wideColumns().includes(editor.current?.cursor.col ?? -1);
}

function towardWide() {
  const col = editor.current?.cursor.col ?? 0;
  const key = wideColumns().some((wide) => wide > col) ? "l" : "h";

  return [{ TypeText: { CharSet: CharSet.fromLiterals(key) } }];
}

export const piKeepsRunning: Formula = always(() => exitStatus.current === null);

export const modeLabelShown: Formula = eventually(labelShown).within(5, "seconds");

export const modeLabelStaysShown: Formula = always(() =>
  labelShown() ? always(labelShown) : true,
);

export const escapeEntersNormal: Formula = always(
  () => lastKey.current !== "\u001B" || normalIdle(),
);

export const xDeletesOneCharacter: Formula = always(() => {
  const before = editor.current;

  if (!onDrawnCharacter(before)) {
    return true;
  }

  const cells = before.rows[0] ?? [];
  const index = graphemes(cells.slice(0, before.cursor.col)).length;
  const expected = graphemes(cells).toSpliced(index, 1).join("").trimEnd();

  return next(() => {
    const after = editor.current;

    return (
      lastKey.current !== "x" ||
      after === null ||
      graphemes(after.rows.flat()).join("").trimEnd() === expected
    );
  });
});

export const editorFitsWidth: Formula = always(() => {
  const screen = editor.current;

  return (
    screen === null ||
    (screen.labelAtEnd && screen.rows.every((row) => row.length <= screen.width - 1))
  );
});

export const pendingSurvivesResize: Formula = always(() => {
  const before = editor.current;

  if (before === null || before.pending === "" || before.clipped) {
    return true;
  }

  return next(() => {
    const after = editor.current;

    if (!resized.current || after === null || after.clipped) {
      return true;
    }

    return (
      after.mode === "NORMAL" &&
      after.pending === before.pending &&
      compact(after) === compact(before)
    );
  });
});

export const submitReturnsToInsert: Formula = always(() => {
  const before = editor.current;

  if (before === null || !normalIdle() || textOf(before) === "") {
    return true;
  }

  return next(() => {
    const after = editor.current;

    return (
      lastKey.current !== "\r" || after === null || textOf(after) !== "" || after.mode === "INSERT"
    );
  });
});

const ESC = "\u001B";
const DRAFT = "alpha  omega";
const NARROW = { Resize: { columns: 62, rows: 24 } } satisfies ActionTemplate;
const WIDE = UNCHANGED_SIZE_WAITS_UNTIL_SESSION_START_INSTALLS_THE_VIM_EDITOR;

type ResizeTrialStep = {
  action: ActionTemplate;
  prefix?: string;
  outcome?: "baseline" | "compare";
  cancelled?: boolean;
};

const typeKey = (key: string): ActionTemplate => ({
  TypeText: { CharSet: CharSet.fromLiterals(key) },
});
const press = (key: string): ResizeTrialStep => ({ action: typeKey(key) });
function resizeTrial(prefix: string, suffix: string, resize: boolean): Array<ResizeTrialStep> {
  const leading = prefix.length === 2 ? [press(prefix.slice(0, 1))] : [];

  return [
    press(ESC),
    press("i"),
    press("\u0001"),
    press("\u000B"),
    press(DRAFT),
    press(ESC),
    press("0"),
    ...leading,
    { ...press(prefix.slice(-1)), prefix },
    ...(resize ? [{ action: NARROW, prefix }] : []),
    { ...press(suffix), outcome: resize ? "compare" : "baseline", cancelled: suffix === ESC },
  ];
}

const resizeTrials = ["c", "d", "ci", "di"].flatMap((prefix) =>
  ["w", ESC].flatMap((suffix) => [
    { action: WIDE },
    ...resizeTrial(prefix, suffix, false),
    ...resizeTrial(prefix, suffix, true),
  ]),
);

function draftSnapshot(screen: Screen | null) {
  if (screen === null || screen.clipped) {
    return null;
  }

  return {
    mode: screen.mode,
    pending: screen.pending,
    text: screen.rows.map((row) => row.join("")).join("\n"),
  };
}

type DraftSnapshot = ReturnType<typeof draftSnapshot>;

function prefixMatches(step: ResizeTrialStep, state: State, snapshot: DraftSnapshot): boolean {
  const { columns, rows } = state.grid.size;
  const sized =
    !("Resize" in step.action) ||
    (columns === step.action.Resize.columns && rows === step.action.Resize.rows);

  return (
    sized &&
    snapshot?.mode === "NORMAL" &&
    snapshot.pending === step.prefix &&
    snapshot.text === DRAFT
  );
}

function baselineResolved(snapshot: DraftSnapshot, cancelled: boolean | undefined): boolean {
  return snapshot !== null && snapshot.pending === "" && (snapshot.text === DRAFT) === cancelled;
}

function resizeOracle() {
  let baseline: DraftSnapshot = null;

  return (step: ResizeTrialStep | undefined, state: State, snapshot: DraftSnapshot): boolean => {
    if (step?.prefix !== undefined) {
      return prefixMatches(step, state, snapshot);
    }

    if (step?.outcome === "baseline") {
      baseline = snapshot;
      return baselineResolved(snapshot, step.cancelled);
    }

    return (
      step?.outcome !== "compare" ||
      (snapshot !== null && JSON.stringify(snapshot) === JSON.stringify(baseline))
    );
  };
}

const NEXT_DRAFT = "fresh vim draft";
const SUBMIT_SETUP = ["i", "\u0001", "\u000B", SENTINEL, ESC, "\r"].map((key) => typeKey(key));
const WAIT_FOR_ACK = resizeTrials.length + SUBMIT_SETUP.length;
const CHECK_NEXT_DRAFT = WAIT_FOR_ACK + 1;
const FINISHED = CHECK_NEXT_DRAFT + 1;
const guideActions = [
  ...resizeTrials.map(({ action }) => action),
  ...SUBMIT_SETUP,
  NARROW,
  typeKey(NEXT_DRAFT),
];

function insertDraftMatches(snapshot: DraftSnapshot, text: string): boolean {
  return snapshot?.mode === "INSERT" && snapshot.pending === "" && snapshot.text === text;
}

function submitCheck(index: number, state: State, snapshot: DraftSnapshot) {
  if (index === WAIT_FOR_ACK) {
    const acknowledged = screenRows(state).some((row) => row.trim() === ACCEPTED);

    return { advance: acknowledged, matched: !acknowledged || insertDraftMatches(snapshot, "") };
  }

  return {
    advance: true,
    matched: index !== CHECK_NEXT_DRAFT || insertDraftMatches(snapshot, NEXT_DRAFT),
  };
}

function guideProgress() {
  let index = -1;
  const resizeMatches = resizeOracle();

  return extract((state: State) => {
    const screen = index < FINISHED ? readEditor(state) : null;
    const snapshot = draftSnapshot(screen);
    const resizedMatchesBaseline = resizeMatches(resizeTrials[index], state, snapshot);
    const submit = submitCheck(index, state, snapshot);

    if (submit.advance && screen !== null) {
      index++;
    }

    return { index, resizedMatchesBaseline, acceptedDraftMatches: submit.matched };
  });
}

const progress = guideProgress();
const resizeTrialsFinished = (): boolean => progress.current.index >= resizeTrials.length;
const submitFinished = (): boolean => progress.current.index === FINISHED;

function guidedAction(): Array<ActionTemplate> {
  const action = guideActions[progress.current.index];

  return action === undefined ? [] : [action];
}

export const pendingResizeMatchesNoResize: Formula = always(
  () => progress.current.resizedMatchesBaseline,
).and(eventually(resizeTrialsFinished).within(35, "seconds"));

export const acceptedPromptStartsNextDraft: Formula = always(
  () => progress.current.acceptedDraftMatches,
).and(eventually(submitFinished).within(45, "seconds"));
