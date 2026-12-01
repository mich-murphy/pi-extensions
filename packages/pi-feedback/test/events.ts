import type { Types } from "effect";
import type { Clock, LedgerEvent, Report } from "../ledger.ts";

function eventId(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

function eventAt(n: number): string {
  return new Date(Date.UTC(2026, 10, 25, 0, 0, 0, n)).toISOString();
}

export function fakeClock(start = 1): Clock {
  let next = start;
  let tick = start;

  return {
    id: () => eventId(next++),
    now: () => new Date(eventAt(tick++)),
  };
}

export type SignalOptions = {
  readonly n: number;
  readonly session: string;
  readonly owner?: string;
  readonly fingerprint?: string;
  readonly tool?: string;
  readonly error?: string;
  readonly evidence?: "pi-path";
  readonly pathExisted?: boolean;
  readonly cause?: "parallel-batch";
};

export function signal({
  n,
  session,
  owner = "pi-claude",
  fingerprint = "read: ENOENT",
  tool = "read",
  error = "ENOENT: no such file",
  evidence,
  pathExisted,
  cause,
}: SignalOptions): LedgerEvent {
  type Signal = Extract<LedgerEvent, { type: "signal" }>;

  const event: Types.Mutable<Signal> = {
    type: "signal",
    id: eventId(n),
    at: eventAt(n),
    session,
    owner,
    fingerprint,
    tool,
    error,
  };

  if (evidence !== undefined) {
    event.evidence = evidence;
  }

  if (pathExisted !== undefined) {
    event.pathExisted = pathExisted;
  }

  if (cause !== undefined) {
    event.cause = cause;
  }

  return event;
}

export type VerdictScores = {
  readonly harnessPath: number;
  readonly outsideService: number;
};

export function verdictEvent(n: number, fingerprint: string, scores: VerdictScores): LedgerEvent {
  return {
    type: "verdict",
    id: eventId(n),
    at: eventAt(n),
    fingerprint,
    model: "typesafe/jev-1.14.0",
    ...scores,
  };
}

export type ReportOptions = SignalOptions & { readonly impact?: "blocked" | "slowed" };

export function report({
  n,
  session,
  owner = "pi-claude",
  fingerprint = "pi-claude/workaround",
  impact = "slowed",
}: ReportOptions): Report {
  return {
    type: "report",
    id: eventId(n),
    at: eventAt(n),
    session,
    owner,
    fingerprint,
    kind: "workaround",
    component: "pi-claude",
    summary: "Scratch path changed between turns",
    expected: "One scratch path per session",
    actual: "A new path each turn",
    impact,
  };
}

export function resolveEvent(n: number, group: string): LedgerEvent {
  return {
    type: "resolve",
    id: eventId(n),
    at: eventAt(n),
    group,
    commit: "abc1234",
    layer: "architecture",
  };
}

export function reopenEvent(n: number, group: string): LedgerEvent {
  return { type: "reopen", id: eventId(n), at: eventAt(n), group, reason: "Seen again" };
}

export function ownerEvent(
  n: number,
  fingerprint: string,
  owner: string,
  probability: number,
): LedgerEvent {
  return {
    type: "owner",
    id: eventId(n),
    at: eventAt(n),
    fingerprint,
    owner,
    model: "typesafe/jev-1.14.0",
    probability,
  };
}

export function sameCauseEvent(
  n: number,
  owner: string,
  pair: readonly [string, string],
  sameCause: number,
): LedgerEvent {
  return {
    type: "same_cause",
    id: eventId(n),
    at: eventAt(n),
    owner,
    a: pair[0],
    b: pair[1],
    model: "typesafe/jev-1.14.0",
    sameCause,
  };
}

const CLASSIFIER_TYPES: ReadonlySet<string> = new Set(["verdict", "owner", "same_cause"]);

export function withoutClassifierEvents(
  events: ReadonlyArray<LedgerEvent>,
): ReadonlyArray<LedgerEvent> {
  return events.filter((event) => !CLASSIFIER_TYPES.has(event.type));
}
