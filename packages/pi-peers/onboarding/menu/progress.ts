import { flow, Option, Schema } from "effect";
import type { Types } from "effect";
import { visibleText } from "../../adapter/config.js";
import type { MenuModel } from "./model.js";

const MAX_FACTS = 12;
const MAX_TEXT = 160;
const MAX_TECHNICAL = 24;

function clean(value: string, limit = 2000): string {
  const text = visibleText(value.replaceAll(/\s+/gu, " ").trim());

  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

export type Outcome = {
  readonly ok: boolean;
  readonly headline: string;
  readonly facts: ReadonlyArray<readonly [string, string]>;
  readonly notice?: string;
  readonly grant?: string;
  readonly next?: string;
  readonly technical?: ReadonlyArray<string>;
};

export type Step = (message: string) => void;

export function outcomeLines(outcome: Outcome): Array<string> {
  return [
    clean(outcome.headline),
    ...(outcome.notice === undefined ? [] : [clean(outcome.notice)]),
    ...(outcome.next === undefined ? [] : [`Next: ${clean(outcome.next)}`]),
    ...(outcome.grant === undefined ? [] : [visibleText(outcome.grant)]),
    ...outcome.facts.map(([label, value]) => `${clean(label)}: ${clean(value)}`),
    ...(outcome.technical === undefined || outcome.technical.length === 0
      ? []
      : ["Technical details:", ...outcome.technical.map((line) => `  ${clean(line)}`)]),
  ];
}

export function outcomeText(outcome: Outcome): string {
  const headline = clean(outcome.headline).replace(/^[✗!] /u, "");

  const next = [outcome.notice, outcome.next]
    .flatMap((line) => (line === undefined ? [] : [clean(line)]))
    .join(" ");
  const summary = next === "" ? headline : `${headline}. ${next}`;
  return outcome.grant === undefined ? summary : `${summary}\n${visibleText(outcome.grant)}`;
}

export function outcomeLevel(outcome: Outcome): "info" | "warning" | "error" {
  if (outcome.ok) {
    return "info";
  }

  return outcome.headline.startsWith("!") ? "warning" : "error";
}

const isFact = Schema.is(
  Schema.TupleWithRest(Schema.Tuple([Schema.String, Schema.String]), [Schema.Unknown]),
);

const decodeRows = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));

const StoredReport = Schema.Struct({
  ok: Schema.Boolean,
  headline: Schema.String,
  facts: Schema.Array(Schema.Unknown),
  notice: Schema.optional(Schema.Unknown),
  grant: Schema.optional(Schema.Unknown),
  next: Schema.optional(Schema.Unknown),
  technical: Schema.optional(Schema.Unknown),
});

function restoreOutcome({
  ok,
  headline,
  facts,
  notice,
  grant,
  next,
  technical,
}: typeof StoredReport.Type): Outcome {
  const lines = Option.getOrUndefined(decodeRows(technical));

  const rows: Outcome["facts"] = facts
    .slice(0, MAX_FACTS)
    .flatMap((row) =>
      isFact(row) ? [[clean(row[0], MAX_TEXT), clean(row[1], MAX_TEXT)] as const] : [],
    );

  const outcome: Types.Mutable<Outcome> = { ok, headline: clean(headline, MAX_TEXT), facts: rows };

  if (typeof notice === "string") {
    outcome.notice = clean(notice, MAX_TEXT);
  }

  if (typeof grant === "string") {
    outcome.grant = grant;
  }

  if (typeof next === "string") {
    outcome.next = clean(next, MAX_TEXT * 2);
  }

  if (lines !== undefined) {
    outcome.technical = lines
      .slice(0, MAX_TECHNICAL)
      .flatMap((line) => (typeof line === "string" ? [clean(line, MAX_TEXT * 4)] : []));
  }

  return outcome;
}

export const storedOutcome = flow(
  Schema.decodeUnknownOption(StoredReport),
  Option.map(restoreOutcome),
  Option.getOrUndefined,
);

type Running = { readonly text: string; readonly started: number; ended?: number };

async function settle(work: (step: Step) => Promise<Outcome>, step: Step): Promise<Outcome> {
  try {
    return await work(step);
  } catch {
    return { ok: false, headline: "✗ Failed: unexpected error", facts: [] };
  }
}

function ignoreReportFailureAfterUiIsGone(): undefined {
  return undefined;
}

export async function runWithProgress(
  model: MenuModel,
  title: string,
  planned: ReadonlyArray<string>,
  work: (step: Step) => Promise<Outcome>,
  finished: (outcome: Outcome, hidden: boolean) => void,
  result = "Result",
): Promise<void> {
  const steps: Array<Running> = [];

  const step: Step = (text) => {
    const last = steps.at(-1);

    if (last?.text === text && last.ended === undefined) {
      return;
    }

    const now = Date.now();

    if (last !== undefined && last.ended === undefined) {
      last.ended = now;
    }

    steps.push({ text, started: now });
    model.refresh();
  };

  const lines = (): Array<string> => [
    ...steps.map((item) =>
      item.ended === undefined
        ? `… ${clean(item.text)} (${Math.round((Date.now() - item.started) / 1000)}s)`
        : `✓ ${clean(item.text)}`,
    ),
    ...planned.flatMap((text) =>
      steps.some((item) => item.text === text) ? [] : [`· ${clean(text)}`],
    ),
  ];

  const timer = setInterval(() => {
    model.refresh();
  }, 1000);

  timer.unref();

  const done = (async () => {
    const outcome = await settle(work, step);
    clearInterval(timer);
    const hidden = model.closed;
    model.replace({ kind: "outcome", title: result, lines: () => outcomeLines(outcome) });

    try {
      finished(outcome, hidden);
    } finally {
      model.refresh();
    }
  })().catch(ignoreReportFailureAfterUiIsGone);

  model.push({ kind: "progress", title, lines, done });

  return done;
}
