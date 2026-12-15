import { groupId } from "./fingerprint.ts";
import type { LedgerEvent, Report, UserReport } from "./ledger.ts";

export type LinkedGroup = {
  readonly id: string;
  readonly owner: string;
  readonly fingerprint: string;
};

export type LinkIndex = ReadonlyMap<string, ReadonlyMap<string, LinkedGroup>>;

const callKey = (session: string, toolCallId: string): string => `${session}\n${toolCallId}`;

export function linkIndex(events: ReadonlyArray<LedgerEvent>): LinkIndex {
  const index = new Map<string, Map<string, LinkedGroup>>();

  for (const event of events) {
    if (event.type === "signal" && event.toolCallId !== undefined) {
      const key = callKey(event.session, event.toolCallId);
      const groups = index.get(key) ?? new Map<string, LinkedGroup>();
      const id = groupId(event.owner, event.fingerprint);
      groups.set(id, { id, owner: event.owner, fingerprint: event.fingerprint });
      index.set(key, groups);
    }
  }

  return index;
}

export function linkedGroups(
  report: Report | UserReport,
  index: LinkIndex,
): ReadonlyArray<LinkedGroup> {
  const found = new Map<string, LinkedGroup>();

  for (const toolCallId of report.toolCallIds ?? []) {
    for (const group of index.get(callKey(report.session, toolCallId))?.values() ?? []) {
      found.set(group.id, group);
    }
  }

  return [...found.values()].toSorted((a, b) => Number(a.id > b.id) - Number(a.id < b.id));
}

export function linkedSignalIds(events: ReadonlyArray<LedgerEvent>): ReadonlySet<string> {
  const wanted = new Set<string>();

  for (const event of events) {
    if (event.type === "report" || event.type === "user") {
      for (const toolCallId of event.toolCallIds ?? []) {
        wanted.add(callKey(event.session, toolCallId));
      }
    }
  }

  return new Set(
    events.flatMap((event) =>
      event.type === "signal" &&
      event.toolCallId !== undefined &&
      wanted.has(callKey(event.session, event.toolCallId))
        ? [event.id]
        : [],
    ),
  );
}
