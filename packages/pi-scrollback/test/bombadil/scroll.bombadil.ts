import { always, eventually } from "@antithesishq/bombadil";
import type { Formula } from "@antithesishq/bombadil";
import { CharSet } from "@antithesishq/bombadil/actions";
import { actions, extract, weighted } from "@antithesishq/bombadil/terminal";
import type { ActionTemplate, State } from "@antithesishq/bombadil/terminal";
import { typeFromSet } from "@antithesishq/bombadil/terminal/defaults/actions";
import { screenRows } from "../../../../test-support/bombadil-screen.ts";
import { LATEST_PROMPT_LAST_ROW, PROMPTS, replyText } from "./scroll-prompts.ts";

export { noReplacementChars } from "@antithesishq/bombadil/terminal/defaults/properties";

const LINE = CharSet.fromLiterals("\u001B[17~", "\u001B[18~");
const PAGE = CharSet.fromLiterals("\u001B[5~", "\u001B[6~", "\u001B[21~", "\u001B[23~");
const ENDS = CharSet.fromLiterals("\u001B[19~", "\u001B[20~");

const randomScrollActions = weighted([
  [25, typeFromSet(LINE)],
  [15, typeFromSet(PAGE)],
  [5, typeFromSet(ENDS)],
  [4, actions(() => [{ TypeText: { Regexp: "[a-z]{1,6}( [a-z]{1,6}){0,2}" } }])],
  [2, typeFromSet(CharSet.fromLiterals("\u0015"))],
  [3, actions(() => [{ Resize: { columns: [40, 160], rows: [15, 50] } }])],
]);

const JUMP_HINT = "↓ Jump to latest message · F9";
const LAST_WORD = "models.md";
const CONTEXT = /^❯ P(?<turn>\d\d):/u;
const PROMPT_ROW = /^\s*P(?<turn>\d\d):/u;
const REPLY_ROW = /^\s*T(?<turn>\d\d)L\d{3}/u;

type Marker = { readonly kind: "prompt" | "reply"; readonly turn: number };

type View = {
  readonly columns: number;
  readonly context: string | null;
  readonly contextTurn: number;
  readonly contextRows: number;
  readonly transcript: Array<string>;
  readonly behind: boolean;
};

function marker(row: string): Marker | null {
  const prompt = PROMPT_ROW.exec(row)?.groups?.turn;

  if (prompt !== undefined) {
    return { kind: "prompt", turn: Number(prompt) };
  }

  const reply = REPLY_ROW.exec(row)?.groups?.turn;

  return reply === undefined ? null : { kind: "reply", turn: Number(reply) };
}

function readView(state: State): View | null {
  if (state.scrollOffset !== 0) {
    return null;
  }

  const rows = screenRows(state);
  const first = rows[0] ?? "";
  const context = CONTEXT.test(first) ? first : null;
  const editorTop = rows.findIndex((row) => row.startsWith("─"));

  return {
    columns: state.grid.size.columns,
    context,
    contextTurn: Number(CONTEXT.exec(first)?.groups?.turn ?? "0"),
    contextRows: rows.filter((row) => row.includes("❯ P") && /❯ P\d\d:/u.test(row)).length,
    transcript: rows.slice(context === null ? 0 : 1, editorTop < 0 ? rows.length : editorTop),
    behind: rows.some((row) => row.includes(JUMP_HINT)),
  };
}

const view = extract((state: State) => readView(state));
const exitStatus = extract((state: State) => state.exitStatus);

const squash = (text: string): string => text.replaceAll(/\s+/gu, "");

function firstMarker(transcript: ReadonlyArray<string>): Marker | null {
  for (const row of transcript) {
    const found = marker(row);

    if (found !== null) {
      return found;
    }
  }

  return null;
}

function replyMarkers(rows: ReadonlyArray<string>): Array<string> {
  return rows.flatMap((row) => REPLY_ROW.exec(row)?.[0].trim() ?? []);
}

const replyOrder = PROMPTS.flatMap((_, index) => replyMarkers(replyText(index + 1).split("\n")));

export const repliesStayContiguous: Formula = always(() => {
  const visible = replyMarkers(view.current?.transcript ?? []);
  const start = replyOrder.indexOf(visible[0] ?? "");

  return visible.every((id, index) => id === replyOrder[start + index]);
}).and(
  eventually(() => {
    const visible = replyMarkers(view.current?.transcript ?? []);

    return visible.some((id) => id.startsWith("T11")) && visible.some((id) => id.startsWith("T12"));
  }).within(30, "seconds"),
);

export const piKeepsRunning: Formula = always(() => exitStatus.current === null);

export const contextRowOnlyAtTop: Formula = always(() => {
  const current = view.current;

  return current === null || current.contextRows === (current.context === null ? 0 : 1);
});

export const contextRowTruncatesToWidth: Formula = always(() => {
  const current = view.current;

  if (current === null || current.context === null) {
    return true;
  }

  const full = squash(`❯ ${PROMPTS[current.contextTurn - 1] ?? ""}`);
  const shown = current.context;

  if (!shown.endsWith("…")) {
    return squash(shown) === full;
  }

  const kept = squash(shown.slice(0, -1));

  return kept.length < full.length && full.startsWith(kept);
});

export const contextIsNearestPromptAbove: Formula = always(() => {
  const current = view.current;

  if (current === null || current.context === null) {
    return true;
  }

  const found = firstMarker(current.transcript);

  if (found === null) {
    return true;
  }

  return current.contextTurn === (found.kind === "reply" ? found.turn : found.turn - 1);
});

export const scrolledBackReached: Formula = eventually(() => view.current?.behind ?? false).within(
  30,
  "seconds",
);

export const hiddenAtLiveEnd: Formula = always(() => {
  const current = view.current;

  return current === null || current.behind || current.context === null;
});

function heldAtEnd(transcript: ReadonlyArray<string>): boolean {
  const bottom = transcript.findIndex((row) => row.includes(JUMP_HINT));
  const above = squash(transcript.slice(0, Math.max(0, bottom)).join(""));
  const [before = "", after = ""] = (transcript[bottom] ?? "").split(JUMP_HINT);
  const rest = after.trim();

  return (
    above.includes("docs/providers.md") &&
    before.trim() !== "" &&
    (LAST_WORD.endsWith(rest) || rest.endsWith(LAST_WORD))
  );
}

export const shownOverReply: Formula = always(() => {
  const current = view.current;

  if (current === null || !current.behind || heldAtEnd(current.transcript)) {
    return true;
  }

  const top = marker(current.transcript[0] ?? "");

  return top?.kind !== "reply" || current.contextTurn === top.turn;
});

const NARROW = { Resize: { columns: 76, rows: 20 } } satisfies ActionTemplate;
const WIDE = { Resize: { columns: 100, rows: 48 } } satisfies ActionTemplate;
const scrollKey = (key: string): ActionTemplate => ({
  TypeText: { CharSet: CharSet.fromLiterals(key) },
});
const UP = scrollKey("\u001B[17~");
const DOWN = scrollKey("\u001B[18~");
const LIVE = scrollKey("\u001B[20~");

type Phase =
  | "start"
  | "narrow"
  | "upReply"
  | "upOwner"
  | "upReflow"
  | "upEarlier"
  | "downOwner"
  | "downReply"
  | "live"
  | "restore"
  | "done";

const GUIDE_ACTIONS: Record<Phase, ActionTemplate> = {
  start: WIDE,
  narrow: NARROW,
  upReply: UP,
  upOwner: UP,
  upReflow: UP,
  upEarlier: UP,
  downOwner: DOWN,
  downReply: DOWN,
  live: LIVE,
  restore: WIDE,
  done: WIDE,
};

function latestPromptHeight(current: View): number {
  const start = current.transcript.findIndex((row) => /^\s*P12:/u.test(row));
  const last = current.transcript.findIndex((row) => row.trim() === LATEST_PROMPT_LAST_ROW);

  return start < 0 || last < start ? 0 : last - start + 1;
}

function stickyMatchesOwner(current: View): boolean {
  if (!current.behind) {
    return current.contextRows === 0;
  }

  const first = current.transcript[0] ?? "";
  if (first.trim() === LATEST_PROMPT_LAST_ROW || PROMPT_ROW.test(first)) {
    return current.contextRows === 0;
  }

  const turn = REPLY_ROW.exec(first)?.groups?.turn;

  return turn === undefined || (current.contextRows === 1 && current.contextTurn === Number(turn));
}

type TravelPhase = Exclude<Phase, "start" | "done">;

const PHASE_AFTER: Record<TravelPhase, Phase> = {
  narrow: "upReply",
  upReply: "upOwner",
  upOwner: "upReflow",
  upReflow: "upEarlier",
  upEarlier: "downOwner",
  downOwner: "downReply",
  downReply: "live",
  live: "restore",
  restore: "done",
};

function advanceAcrossOwner(phase: TravelPhase, current: View, wideHeight: number): Phase {
  const first = current.transcript[0] ?? "";
  const turn = REPLY_ROW.exec(first)?.groups?.turn;
  const ownerVisible = first.trim() === LATEST_PROMPT_LAST_ROW;
  const reached = {
    narrow: current.columns === NARROW.Resize.columns,
    upReply: turn === "12" && current.behind,
    upOwner: ownerVisible,
    upReflow: latestPromptHeight(current) > wideHeight,
    upEarlier: turn === "11",
    downOwner: ownerVisible,
    downReply: turn === "12",
    live: !current.behind && current.transcript.some((row) => row.includes("T12L025")),
    restore: current.columns === WIDE.Resize.columns && !current.behind,
  };

  return reached[phase] ? PHASE_AFTER[phase] : phase;
}

function ownerCrossing() {
  let phase: Phase = "start";
  let live: Array<string> = [];
  let wideHeight = 0;

  return extract((state: State) => {
    const current = readView(state);

    if (current === null || phase === "done") {
      return { phase, matched: true };
    }

    let matched = stickyMatchesOwner(current);

    if (phase === "start") {
      const height = latestPromptHeight(current);
      if (state.grid.size.rows === WIDE.Resize.rows && height > 0 && !current.behind) {
        live = current.transcript;
        wideHeight = height;
        phase = "narrow";
      }
    } else {
      phase = advanceAcrossOwner(phase, current, wideHeight);
    }

    if (phase === "done") {
      matched &&= JSON.stringify(current.transcript) === JSON.stringify(live);
    }

    return { phase, matched };
  });
}

const crossing = ownerCrossing();
const crossingDone = (): boolean => crossing.current.phase === "done";

export const scrollActions = weighted([
  [1, randomScrollActions.when(crossingDone)],
  [1, actions(() => [GUIDE_ACTIONS[crossing.current.phase]]).when(() => !crossingDone())],
]);

export const stickyContextFollowsOwnerVisibility: Formula = always(
  () => crossing.current.matched,
).and(eventually(crossingDone).within(30, "seconds"));
