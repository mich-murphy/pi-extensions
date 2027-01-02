import { String as stringOrder, max, min } from "effect/Order";
import type { LedgerEvent, Triage } from "./ledger.ts";
import { groupRecords, isRecord } from "./queue.ts";
import type { Group, GroupRecords } from "./queue.ts";

export type Candidate = { readonly group: Group; readonly why: "ready" | "regressed" };

const earlier = min(stringOrder);
const later = max(stringOrder);

const SUPPRESSING: ReadonlySet<Triage["outcome"]> = new Set(["recorded", "pr-opened"]);

const UUID_V7 =
  /^(?<high>[0-9a-f]{8})-(?<low>[0-9a-f]{4})-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

const LAST_FOUR_DIGIT_YEAR = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

export function sessionCreatedAt(session: string): string | undefined {
  const groups = UUID_V7.exec(session)?.groups;

  if (groups === undefined) {
    return undefined;
  }

  const ms = Number.parseInt(`${groups.high}${groups.low}`, 16);

  return ms <= LAST_FOUR_DIGIT_YEAR ? new Date(ms).toISOString() : undefined;
}

export function sessionStarts(events: ReadonlyArray<LedgerEvent>): ReadonlyMap<string, string> {
  const firstSeen = new Map<string, string>();

  for (const event of events) {
    if (isRecord(event) || event.type === "calls") {
      firstSeen.set(event.session, earlier(firstSeen.get(event.session) ?? event.at, event.at));
    }
  }

  return new Map([...firstSeen].map(([session, at]) => [session, sessionCreatedAt(session) ?? at]));
}

export function settles(event: LedgerEvent): event is Triage {
  return event.type === "triage" && SUPPRESSING.has(event.outcome);
}

export function suppressionCheck(events: ReadonlyArray<LedgerEvent>) {
  const verdicts = new Map<string, string>();
  for (const event of events) {
    if (settles(event)) {
      verdicts.set(event.group, later(verdicts.get(event.group) ?? event.at, event.at));
    }
  }

  let starts: ReadonlyMap<string, string> | undefined;

  return ({ group, all, reopenedAt = "" }: GroupRecords): boolean => {
    const verdictAt = verdicts.get(group.id);

    if (verdictAt === undefined || reopenedAt > verdictAt) {
      return false;
    }

    starts ??= sessionStarts(events);
    const knownStarts = starts;

    return !all.some((event) => (knownStarts.get(event.session) ?? event.at) > verdictAt);
  };
}

export function selectCandidate(
  events: ReadonlyArray<LedgerEvent>,
  only?: string,
): Candidate | undefined {
  const isSuppressed = suppressionCheck(events);
  const group = groupRecords(events, { includeRates: false }).find(
    (known) =>
      known.group.ready && (only === undefined || known.group.id === only) && !isSuppressed(known),
  )?.group;

  return group === undefined
    ? undefined
    : { group, why: group.status === "reopened" ? "regressed" : "ready" };
}
