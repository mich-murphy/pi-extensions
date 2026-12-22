import type { LedgerEvent, RecordEvent, Triage } from "./ledger.ts";
import { groupRecords } from "./queue.ts";
import type { Group, GroupRecords } from "./queue.ts";

export type Candidate = { readonly group: Group; readonly why: "ready" | "regressed" };

const SUPPRESSING: ReadonlySet<Triage["outcome"]> = new Set(["recorded", "pr-opened"]);

export function isRecord(event: LedgerEvent): event is RecordEvent {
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

export function settles(event: LedgerEvent): event is Triage {
  return event.type === "triage" && SUPPRESSING.has(event.outcome);
}

export function suppressionCheck(events: ReadonlyArray<LedgerEvent>) {
  const verdicts = new Map<string, string>();
  for (const event of events) {
    if (settles(event) && event.at > (verdicts.get(event.group) ?? "")) {
      verdicts.set(event.group, event.at);
    }
  }

  const starts = verdicts.size > 0 ? sessionStarts(events) : undefined;

  return ({ group, all }: GroupRecords): boolean => {
    const verdictAt = verdicts.get(group.id);

    return (
      verdictAt !== undefined &&
      !all.some((event) => (starts?.get(event.session) ?? event.at) > verdictAt)
    );
  };
}

export function selectCandidate(
  events: ReadonlyArray<LedgerEvent>,
  only?: string,
): Candidate | undefined {
  const isSuppressed = suppressionCheck(events);
  const group = groupRecords(events).find(
    (known) =>
      known.group.ready && (only === undefined || known.group.id === only) && !isSuppressed(known),
  )?.group;

  return group === undefined
    ? undefined
    : { group, why: group.status === "reopened" ? "regressed" : "ready" };
}
