import type { Calls, LedgerEvent, RecordEvent } from "./ledger.ts";
import { isExcluded } from "./verdict.ts";

export type Stamp = { readonly at: string; readonly id: string };

export type Rate = {
  readonly calls: number;
  readonly records: number;
  readonly rate: number | null;
};

export type Window = { readonly after: Stamp | undefined; readonly until: Stamp | undefined };

export type CallRow = Stamp & {
  readonly session: string;
  readonly calls: number;
  readonly failures: number;
};

export type CallIndex = ReadonlyMap<string, ReadonlyArray<CallRow>>;

export const compareText = (a: string, b: string): number => Number(a > b) - Number(a < b);

export const byTime = (a: Stamp, b: Stamp): number =>
  compareText(a.at, b.at) || compareText(a.id, b.id);

export const isEarlier = (a: Stamp, b: Stamp): boolean => byTime(a, b) < 0;

function addRows(index: Map<string, Array<CallRow>>, event: Calls): void {
  for (const [tool, counts] of Object.entries(event.tools)) {
    const rows = index.get(tool) ?? [];
    rows.push({ at: event.at, id: event.id, session: event.session, ...counts });
    index.set(tool, rows);
  }
}

export function callIndex(events: ReadonlyArray<LedgerEvent>): CallIndex {
  const index = new Map<string, Array<CallRow>>();

  for (const event of events) {
    if (event.type === "calls") {
      addRows(index, event);
    }
  }

  return index;
}

function inside(row: Stamp, window: Window): boolean {
  return (
    (window.after === undefined || isEarlier(window.after, row)) &&
    (window.until === undefined || !isEarlier(window.until, row))
  );
}

function perSession(entries: ReadonlyArray<readonly [string, number]>): Map<string, number> {
  const totals = new Map<string, number>();

  for (const [session, amount] of entries) {
    totals.set(session, (totals.get(session) ?? 0) + amount);
  }

  return totals;
}

export function rateOf(
  index: CallIndex,
  tool: string,
  window: Window,
  records: ReadonlyArray<RecordEvent>,
): Rate {
  const rows = (index.get(tool) ?? []).filter((row) => inside(row, window));
  const calls = rows.reduce((total, row) => total + row.calls, 0);
  const counted = records.filter((record) => record.type === "signal" && !isExcluded(record));
  const seen = perSession(counted.map((record) => [record.session, 1] as const));
  const covered = perSession(rows.map((row) => [row.session, row.failures] as const));
  let matched = 0;

  for (const [session, found] of seen) {
    matched += Math.min(found, covered.get(session) ?? 0);
  }

  return { calls, records: matched, rate: calls === 0 ? null : matched / calls };
}
