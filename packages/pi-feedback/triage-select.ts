import { groupId } from "./fingerprint.ts";
import type { LedgerEvent, RecordEvent, Triage } from "./ledger.ts";
import { deriveGroups } from "./queue.ts";
import type { Group } from "./queue.ts";

export type Candidate = { readonly group: Group; readonly why: "ready" | "regressed" };

const SUPPRESSING: ReadonlySet<Triage["outcome"]> = new Set(["recorded", "pr-opened"]);

function isRecord(event: LedgerEvent): event is RecordEvent {
  return event.type === "signal" || event.type === "report" || event.type === "user";
}

const UUID_V7 =
  /^(?<high>[0-9a-f]{8})-(?<low>[0-9a-f]{4})-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

const LAST_FOUR_DIGIT_YEAR = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

export function sessionCreatedAt(session: string): string | undefined {
  const groups = UUID_V7.exec(session)?.groups;

  if (groups?.high === undefined || groups.low === undefined) {
    return undefined;
  }

  const ms = Number.parseInt(`${groups.high}${groups.low}`, 16);

  return ms <= LAST_FOUR_DIGIT_YEAR ? new Date(ms).toISOString() : undefined;
}

export function sessionStarts(events: ReadonlyArray<LedgerEvent>): ReadonlyMap<string, string> {
  const starts = new Map<string, string>();

  for (const event of events) {
    if (isRecord(event) || event.type === "calls") {
      const known = starts.get(event.session);

      if (known === undefined) {
        starts.set(event.session, sessionCreatedAt(event.session) ?? event.at);
      } else if (event.at < known && sessionCreatedAt(event.session) === undefined) {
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
