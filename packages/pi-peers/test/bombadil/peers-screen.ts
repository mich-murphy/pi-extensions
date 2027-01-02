import type { State } from "@antithesishq/bombadil/terminal";
import { screenRows } from "../../../../test-support/bombadil-screen.ts";
import { settledScreens } from "./settled-screen.ts";

const SELECT_HINT = /^↑↓ navigate\s+\S+ select\s+\S+ cancel$/u;
const INPUT_HINT = /^\S+ submit\s+\S+ cancel$/u;
const BORDER = /^─+$/u;
const NATIVE_HEADING =
  /^(?:Peers|Setup|Linked identity|Retired link|Permissions|Status|Doctor|Reset|Link|Result)(?: |$)|^Review |^(?:Machine|Scope|Label|Socket|Other computer|Port)(?::|$)/u;
const PAGE = / \((?<page>\d+)\/(?<total>\d+)\)$/u;
const LIST_SCROLL = /^\(\d+\/\d+\)$/u;
const FOOTER =
  /(?:^| )(?<footer>peers (?:✓(?: waiting…)?|● \d+|⋯ setting up|! activation pending|✕ (?:offline|setup failed))(?: ! (?:\S+|\d+ links) down)?)(?= peers | {2,}|$)/u;
const ACTIVE_STEP = / peers ⋯ (?!(?:setting up|checking setup)(?: |$))/u;
const CONSENT = /\bconsent:(?<action>\S+)#(?<count>\d+)/u;
const REPORTS = /\breports:(?<count>\d+)/u;
const COMMAND = /^\/peers(?: (?:setup|status|reset|doctor))?$/u;
const FACT = /^[A-Z][A-Za-z ]{0,30}: /u;

function dialogHint(rows: ReadonlyArray<string>): number {
  return rows.findLastIndex((row) => SELECT_HINT.test(row.trim()) || INPUT_HINT.test(row.trim()));
}

function bottomOfEditor(rows: ReadonlyArray<string>, bottom: number): boolean {
  return (
    BORDER.test(rows[bottom] ?? "") ||
    (rows[bottom]?.startsWith("/") === true && rows[bottom + 2]?.startsWith("probe:") === true)
  );
}

function readDialog(rows: ReadonlyArray<string>) {
  const hint = dialogHint(rows);
  const bottom = hint + 2;
  if (hint < 0 || !bottomOfEditor(rows, bottom)) {
    return null;
  }

  const top = rows.findLastIndex((row, index) => index < hint && BORDER.test(row));
  const body = rows.slice(top < 0 ? 0 : top + 2, hint - 1);
  const divider = body.lastIndexOf("");
  const input = INPUT_HINT.test(rows[hint]?.trim() ?? "");
  const controls = body.slice(divider + 1);
  const titleLines = (divider < 0 ? [] : body.slice(0, divider)).map((row) => row.trim());
  if (top < 0 && titleLines[0] === "") {
    titleLines.shift();
  }
  return {
    ...readHeading(titleLines, top),
    ...readChoices(input ? [] : controls),
    input,
    inputText: input ? (controls[0]?.slice(2) ?? "") : null,
  };
}

function readHeading(titleLines: ReadonlyArray<string>, top: number) {
  const firstLine = titleLines[0] ?? "";
  const heading = top >= 0 || NATIVE_HEADING.test(firstLine) ? firstLine || null : null;
  const page = PAGE.exec(heading ?? "")?.groups;
  const title = heading?.replace(PAGE, "") ?? null;
  return {
    title,
    lines: titleLines.slice(1),
    page: Number(page?.page ?? 1),
    pages: Number(page?.total ?? 1),
  };
}

function readChoices(controls: ReadonlyArray<string>) {
  const options: Array<string> = [];
  const highlights: Array<string> = [];

  for (const row of controls) {
    const text = row.trim();
    if (LIST_SCROLL.test(text)) {
      continue;
    }
    if (text.startsWith("→ ")) {
      const option = text.slice(2);
      options.push(option);
      highlights.push(option);
    } else if (row.startsWith("   ") || row === text) {
      options.push(text);
    }
  }
  return {
    options,
    selected: highlights[0] ?? null,
    highlights: highlights.length,
  };
}

function outcomeOf(headline: string): "ok" | "pending" | "fail" | null {
  if (
    /^✓ (?:Peers set up — connected as |Settings changed — connected as |Peers turned off|Reconnected|Connected with the saved settings|Installation repaired|Gateway \S+ installed|Gateway updated to |Saved configuration activated|This computer's key is ready|Linked with |Linked over Tailscale|Remote link removed)/u.test(
      headline,
    )
  ) {
    return "ok";
  }
  if (
    /^! (?:(?:Settings saved|Installation repaired|Gateway .+ installed) but not active yet|Gateway update saved)/u.test(
      headline,
    )
  ) {
    return "pending";
  }
  return /^✗ (?:Setup failed|Changing settings failed|Failed|Reconnect failed|Reset failed|Creating the key failed|Linking failed|Removing the link failed|Repair failed|Update failed|Not available here|Activation failed): /u.test(
    headline,
  )
    ? "fail"
    : null;
}

function readOutcome(dialog: ReturnType<typeof readDialog>) {
  const result =
    dialog?.title === "Result" || (dialog?.title === null && dialog.options.includes("Close"));
  const resultLines = result ? (dialog?.lines ?? []) : [];
  const headline =
    result && dialog?.title === "Result" && dialog.page === 1 ? (resultLines[0] ?? null) : null;
  const next = resultLines.findIndex((line) => line.startsWith("Next:"));
  return {
    result,
    headline,
    outcome: headline === null ? null : outcomeOf(headline),
    nextFollows: next < 0 || !resultLines.slice(1, next).some((line) => FACT.test(line)),
  };
}

function readProbe(rows: ReadonlyArray<string>) {
  const probe = rows.find((row) => row.startsWith("probe:")) ?? null;
  const consent = CONSENT.exec(probe ?? "")?.groups;
  const reports = REPORTS.exec(probe ?? "")?.groups?.count;
  return {
    footer: FOOTER.exec(probe ?? "")?.groups?.footer ?? null,
    loading: probe?.includes(" peers ⋯ checking setup") ?? false,
    working: ACTIVE_STEP.test(probe ?? ""),
    probe,
    consent:
      consent?.action === undefined
        ? null
        : { action: consent.action, count: Number(consent.count) },
    reports: reports === undefined ? 0 : Number(reports),
  };
}

export function readPeers(screen: ReadonlyArray<string>) {
  const rows = screen.map((row) => row.trimEnd());
  const dialog = readDialog(rows);
  const visible = rows.map((row) => row.trim());

  return {
    dialog,
    ...readOutcome(dialog),
    connectedShown: visible.some((row) => row.startsWith("Connected as ")),
    statusOff: visible.some((row) => /^(?:Peers is turned off|Peers is not set up)\b/u.test(row)),
    ...readProbe(rows),
    commandDraft: dialog === null ? (rows.findLast((row) => COMMAND.test(row)) ?? null) : null,
    text: visible.filter(Boolean).join(" "),
  };
}

export function readScreen(state: Pick<State, "grid">) {
  const rows = screenRows(state);
  return {
    ...readPeers(rows),
    height: state.grid.size.rows,
    dialogHintShown: dialogHint(rows) >= 0,
  };
}

export type Screen = ReturnType<typeof readScreen>;

export const settledScreen = settledScreens(readScreen);
