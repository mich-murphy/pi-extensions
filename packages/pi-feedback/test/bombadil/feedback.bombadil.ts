import { always, eventually } from "@antithesishq/bombadil";
import type { Formula } from "@antithesishq/bombadil";
import { CharSet } from "@antithesishq/bombadil/actions";
import { actions, extract, weighted } from "@antithesishq/bombadil/terminal";
import type { ActionTemplate, State } from "@antithesishq/bombadil/terminal";
import { screenRows } from "../../../../test-support/bombadil-screen.ts";
import { LEDGER_COMMAND, ORACLE, PROMPT_PLANS, SEEDS } from "./feedback-prompts.ts";

export { noReplacementChars } from "@antithesishq/bombadil/terminal/defaults/properties";

const ORACLE_ROW = new RegExp(
  `^${ORACLE} (?<expected>shown|hidden) recording=(?<recording>on|off) (?<phase>pending|settled) gen=(?<generation>\\d+)(?: unread)?$`,
  "u",
);
const FOOTER_DOT = "feedback ●";
const DIVIDER = /^─{10,}$/u;

type View = {
  readonly expectedShown: boolean;
  readonly recording: boolean;
  readonly settled: boolean;
  readonly generation: number;
  readonly footerShown: boolean;
  readonly editor: string;
};

function editorText(rows: ReadonlyArray<string>): string {
  const bottom = rows.findLastIndex((row) => DIVIDER.test(row));
  const top = rows.slice(0, bottom).findLastIndex((row) => DIVIDER.test(row));

  return top < 0
    ? ""
    : rows
        .slice(top + 1, bottom)
        .join("\n")
        .trim();
}

function readView(state: State): View | null {
  const rows = screenRows(state).map((row) => row.trim());
  const at = rows.findLastIndex((row) => ORACLE_ROW.test(row));
  const groups = ORACLE_ROW.exec(rows[at] ?? "")?.groups;

  if (groups === undefined) {
    return null;
  }

  return {
    expectedShown: groups.expected === "shown",
    recording: groups.recording === "on",
    settled: groups.phase === "settled",
    generation: Number(groups.generation),
    footerShown: rows.slice(at + 1).some((row) => row.includes(FOOTER_DOT)),
    editor: editorText(rows.slice(0, at)),
  };
}

const view = extract((state: State) => readView(state));
const exitStatus = extract((state: State) => state.exitStatus);

const settled = (): boolean => view.current?.settled ?? false;
const editorEmpty = (): boolean => (view.current?.editor ?? "") === "";

const HOLD: ActionTemplate = { ScrollDown: {} };
const ENTER: ActionTemplate = { TypeText: { CharSet: CharSet.fromLiterals("\r") } };
const CLEAR: ActionTemplate = { TypeText: { CharSet: CharSet.fromLiterals("\u0015") } };

function typed(pattern: string): ActionTemplate {
  return { TypeText: { Regexp: `\\x15${pattern}` } };
}

const commands = weighted([
  [6, typed(`(${Object.keys(PROMPT_PLANS).join("|")})`)],
  [3, typed("/feedback")],
  [2, typed("/feedback (on|off)")],
  [2, typed("/feedback [a-z]{3,8} (broke|stalled)")],
  [1, typed("/compact")],
  [2, typed("/new")],
  [2, typed(`/${LEDGER_COMMAND} (${SEEDS.join("|")})`)],
  [1, { Resize: { columns: [70, 140], rows: [24, 50] } }],
]);

const submit = weighted([
  [8, ENTER],
  [1, CLEAR],
]);

export const feedbackKeys = weighted([
  [1, commands.when(() => settled() && editorEmpty())],
  [1, submit.when(() => settled() && !editorEmpty())],
  [1, actions(() => (settled() ? [] : [HOLD]))],
]);

export const footerMatchesSelection: Formula = always(() => {
  const current = view.current;

  return current === null || !current.settled || current.footerShown === current.expectedShown;
});

export const noDotWhileRecordingOff: Formula = always(() => {
  const current = view.current;

  return current === null || !current.settled || current.recording || !current.footerShown;
});

export const oracleSettles: Formula = always(eventually(settled).within(20, "seconds"));

export const piKeepsRunning: Formula = always(() => exitStatus.current === null);
