import { groupId } from "./fingerprint.ts";
import type { LedgerEvent, Report, Signal, UserReport } from "./ledger.ts";
import { compareText } from "./stamps.ts";

export type LinkedGroup = {
  readonly id: string;
  readonly owner: string;
  readonly fingerprint: string;
};

export type LinkIndex = ReadonlyMap<string, ReadonlyArray<Signal>>;

const callKey = (session: string, toolCallId: string): string => `${session}\n${toolCallId}`;

export function linkIndex(events: ReadonlyArray<LedgerEvent>): LinkIndex {
  const index = new Map<string, Array<Signal>>();

  for (const event of events) {
    if (event.type === "signal" && event.toolCallId !== undefined) {
      const key = callKey(event.session, event.toolCallId);
      const signals = index.get(key) ?? [];
      signals.push(event);
      index.set(key, signals);
    }
  }

  return index;
}

export function linkedSignals(
  report: Report | UserReport,
  index: LinkIndex,
): ReadonlyArray<Signal> {
  return (report.toolCallIds ?? [])
    .flatMap((toolCallId) => index.get(callKey(report.session, toolCallId)) ?? [])
    .filter((signal) => signal.at <= report.at);
}

export function linkedGroups(
  report: Report | UserReport,
  index: LinkIndex,
): ReadonlyArray<LinkedGroup> {
  const found = new Map<string, LinkedGroup>();

  for (const { owner, fingerprint } of linkedSignals(report, index)) {
    const id = groupId(owner, fingerprint);
    found.set(id, { id, owner, fingerprint });
  }

  return [...found.values()].toSorted((a, b) => compareText(a.id, b.id));
}
