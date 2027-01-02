import { displayValue, readPages, showReport } from "./dialogs.ts";
import type { Dialogs } from "./dialogs.ts";
import type { Outcome, Step } from "./progress.ts";

export type ActionKind = "setup" | "reset" | "reconnect";

export type Progress = (
  action: string,
  title: string,
  work: (step: Step) => Promise<Outcome>,
  kind?: ActionKind,
) => Promise<boolean>;

export type Flow = (dialog: Dialogs, run: Progress) => Promise<boolean>;

export type Gate<T> =
  | { readonly kind: "ready"; readonly value: T }
  | { readonly kind: "missing" | "invalid" | "blocked"; readonly reason: string }
  | { readonly kind: "unchanged" };

export const BLOCKED_HELP =
  "No verified gateway download for this platform. See the pi-peers README for manual setup.";

const PREFIX = { missing: "Missing", invalid: "Invalid", blocked: "Blocked" } as const;

export function gateText<T>(gate: Gate<T>): string {
  if (gate.kind === "ready") {
    return "Ready";
  }

  return gate.kind === "unchanged" ? "No changes" : `${PREFIX[gate.kind]}: ${gate.reason}`;
}

export async function review(
  dialog: Dialogs,
  action: string,
  lines: ReadonlyArray<string>,
  blocked?: string,
): Promise<boolean> {
  if (blocked !== undefined) {
    await showReport(dialog, `Review ${action}`, [blocked, ...lines]);
    return false;
  }

  return readPages(dialog, `Review ${action}`, lines, "Back", action);
}

export async function editText(
  dialog: Dialogs,
  field: {
    readonly label: string;
    readonly current: string;
    readonly description: string;
    readonly validate: (value: string) => string | undefined;
  },
): Promise<string | undefined> {
  const { label, current, description, validate } = field;
  const instruction =
    current === "" ? label : `${label}: ${displayValue(current)} (blank keeps current)`;
  const prompt = async (error?: string): Promise<string | undefined> => {
    const value = await dialog.input(
      [instruction, description, error].filter((line) => line !== undefined).join("\n"),
    );
    if (value === undefined || (value === "" && current !== "")) {
      return undefined;
    }
    const invalid = validate(value);
    return invalid === undefined ? value : prompt(invalid);
  };
  return prompt();
}

export function withTechnical(
  lines: ReadonlyArray<string>,
  technical: ReadonlyArray<string>,
): Array<string> {
  return technical.length === 0
    ? [...lines]
    : [...lines, "Technical details:", ...technical.map((line) => `  ${line}`)];
}

export function reviewedAction(
  action: string,
  title: string,
  lines: ReadonlyArray<string>,
  work: (step: Step) => Promise<Outcome>,
  { blocked, kind }: { readonly blocked?: string; readonly kind?: ActionKind } = {},
): Flow {
  return async (dialog, run) =>
    (await review(dialog, action, lines, blocked)) && run(action, title, work, kind);
}
