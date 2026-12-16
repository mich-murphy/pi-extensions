import { groupId } from "./fingerprint.ts";
import type { LedgerEvent, RecordEvent, Triage } from "./ledger.ts";
import { deriveGroups } from "./queue.ts";
import type { Group } from "./queue.ts";

export type Candidate = { readonly group: Group; readonly why: "ready" | "regressed" };

const SUPPRESSING: ReadonlySet<Triage["outcome"]> = new Set(["recorded", "pr-opened"]);

function isRecord(event: LedgerEvent): event is RecordEvent {
  return event.type === "signal" || event.type === "report" || event.type === "user";
}

export function sessionStarts(events: ReadonlyArray<LedgerEvent>): ReadonlyMap<string, string> {
  const starts = new Map<string, string>();

  for (const event of events) {
    if (isRecord(event) || event.type === "calls") {
      const known = starts.get(event.session);

      if (known === undefined || event.at < known) {
        starts.set(event.session, event.at);
      }
    }
  }

  return starts;
}

function lastSuppressing(events: ReadonlyArray<LedgerEvent>, group: string): string | undefined {
  let last: string | undefined;

  for (const event of events) {
    if (
      event.type === "triage" &&
      event.group === group &&
      SUPPRESSING.has(event.outcome) &&
      (last === undefined || event.at > last)
    ) {
      last = event.at;
    }
  }

  return last;
}

function isSuppressed(events: ReadonlyArray<LedgerEvent>, group: string): boolean {
  const verdictAt = lastSuppressing(events, group);

  if (verdictAt === undefined) {
    return false;
  }

  const starts = sessionStarts(events);

  return !events.some(
    (event) =>
      isRecord(event) &&
      groupId(event.owner, event.fingerprint) === group &&
      (starts.get(event.session) ?? event.at) > verdictAt,
  );
}

export function selectCandidate(
  events: ReadonlyArray<LedgerEvent>,
  only?: string,
): Candidate | undefined {
  const group = deriveGroups(events).find(
    (known) =>
      known.ready && (only === undefined || known.id === only) && !isSuppressed(events, known.id),
  );

  return group === undefined
    ? undefined
    : { group, why: group.status === "reopened" ? "regressed" : "ready" };
}
