import type { Types } from "effect";
import type { Clock, LedgerEvent, Report, Triage } from "../ledger.ts";

function eventId(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

function eventAt(n: number): string {
  return new Date(Date.UTC(2026, 10, 25, 0, 0, 0, n)).toISOString();
}

export function v7Session(ms: number, n = 0): string {
  const time = ms.toString(16).padStart(12, "0");

  return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-${String(n).padStart(12, "0")}`;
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
}: SignalOptions): Extract<LedgerEvent, { type: "signal" }> {
  const event: Types.Mutable<ReturnType<typeof signal>> = {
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

export function legacyTriage(n: number, group: string): Triage {
  return {
    type: "triage",
    id: eventId(n),
    at: eventAt(n),
    group,
    promptVersion: "0123456789abcdef",
    ledgerDigest: "a".repeat(64),
    model: "claude/claude-opus",
    outcome: "recorded",
    extensions: [],
    trace: "/trace",
  };
}
