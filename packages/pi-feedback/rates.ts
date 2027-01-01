import type { Calls, RecordEvent } from "./ledger.ts";
import { isExcluded } from "./verdict.ts";

export type Stamp = { readonly at: string; readonly id: string };

export type Rate = {
  readonly calls: number;
  readonly records: number;
  readonly rate: number | null;
};

export type Window = { readonly after: Stamp | undefined; readonly until: Stamp | undefined };

export type CountSeries = Array<Stamp & { readonly amount: number; readonly total: number }>;

export type CallHistory = {
  readonly calls: CountSeries;
  readonly failures: Map<string, CountSeries>;
};

export type CallIndex = Map<string, CallHistory>;

export const earlier = (a: Stamp, b: Stamp): boolean =>
  a.at < b.at || (a.at === b.at && a.id < b.id);

function append(rows: CountSeries | undefined, { at, id }: Stamp, amount: number): CountSeries {
  const row = { at, id, amount, total: (rows?.at(-1)?.total ?? 0) + amount };

  if (rows === undefined) {
    return [row];
  }

  rows.push(row);

  return rows;
}

export function appendCalls(index: CallIndex, event: Calls): void {
  for (const [tool, { calls, failures }] of Object.entries(event.tools)) {
    const history: CallHistory = index.get(tool) ?? { calls: [], failures: new Map() };
    append(history.calls, event, calls);

    if (failures > 0) {
      const rows = history.failures.get(event.session);
      history.failures.set(event.session, append(rows, event, failures));
    }

    index.set(tool, history);
  }
}

function through(rows: CountSeries, end: Stamp): number {
  let low = 0;
  let high = rows.length;

  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const row = rows[mid];

    if (row !== undefined && earlier(end, row)) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }

  return low;
}

function count({ after, until }: Window, rows: CountSeries = []): number {
  const end = until === undefined ? rows.length : through(rows, until);
  const total = rows[end - 1]?.total ?? 0;

  if (after === undefined) {
    return total;
  }

  const start = through(rows, after);

  return Number.isSafeInteger(total)
    ? total - (rows[start - 1]?.total ?? 0)
    : rows.slice(start, end).reduce((sum, row) => sum + row.amount, 0);
}

export function rateOf(
  index: CallIndex,
  tool: string,
  window: Window,
  records: ReadonlyArray<RecordEvent>,
): Rate {
  const history = index.get(tool);
  const calls = count(window, history?.calls);
  const signals = records.filter((record) => record.type === "signal" && !isExcluded(record));
  let matched = 0;

  for (const [session, seen] of Map.groupBy(signals, (record) => record.session)) {
    matched += Math.min(seen.length, count(window, history?.failures.get(session)));
  }

  return { calls, records: matched, rate: calls === 0 ? null : matched / calls };
}
