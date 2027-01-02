import type { Clock, LedgerEvent } from "../../ledger.ts";

export type Row<T extends LedgerEvent["type"]> = Extract<LedgerEvent, { type: T }>;
export type Overrides<T extends LedgerEvent["type"]> = Partial<Omit<Row<T>, "type">>;

export const BASE_TIME = Date.parse("2026-11-25T00:00:00.000Z");
export const COMPACT_TIME = "2027-01-01T00:00:00.000Z";
export const G = "fc0ed2e59d4b";

export function rowId(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

export function rowAt(n: number): string {
  return new Date(BASE_TIME + n).toISOString();
}

export function sessionId(n: number, start = BASE_TIME + n): string {
  const prefix = start.toString(16).padStart(12, "0");
  return `${prefix.slice(0, 8)}-${prefix.slice(8)}-7000-8000-${String(n).padStart(12, "0")}`;
}

function stamp(n: number) {
  return { id: rowId(n), at: rowAt(n) };
}

export function createClock(firstId = 1, start = BASE_TIME + firstId) {
  let nextId = firstId;
  let time = start;
  const clock = {
    now: () => new Date(time),
    id: () => rowId(nextId++),
  } satisfies Clock;
  return {
    ...clock,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

export function signal(n: number, session: string, overrides?: Overrides<"signal">): Row<"signal"> {
  return {
    type: "signal",
    ...stamp(n),
    session,
    owner: "pi-claude",
    fingerprint: "read: ENOENT",
    tool: "read",
    error: "ENOENT: no such file",
    ...overrides,
  };
}

export function excluded(
  n: number,
  session: string,
  overrides?: Overrides<"signal">,
): Row<"signal"> {
  return signal(n, session, {
    tool: "webfetch",
    error: "Request failed (404 Not Found).",
    ...overrides,
  });
}

export function report(n: number, session: string, overrides?: Overrides<"report">): Row<"report"> {
  return {
    type: "report",
    ...stamp(n),
    session,
    owner: "pi-claude",
    fingerprint: "pi-claude/workaround",
    kind: "workaround",
    component: "pi-claude",
    summary: "Scratch path changed between turns",
    expected: "One scratch path per session",
    actual: "A new path each turn",
    impact: "slowed",
    ...overrides,
  };
}

export function user(n: number, session: string, overrides?: Overrides<"user">): Row<"user"> {
  return {
    type: "user",
    ...stamp(n),
    session,
    owner: "unattributed",
    fingerprint: "user/example",
    reason: "example",
    ...overrides,
  };
}

export function calls(n: number, session: string, overrides?: Overrides<"calls">): Row<"calls"> {
  return {
    type: "calls",
    ...stamp(n),
    session,
    tools: { read: { calls: 1, failures: 0 } },
    ...overrides,
  };
}

export function resolve(n: number, group = G, overrides?: Overrides<"resolve">): Row<"resolve"> {
  return {
    type: "resolve",
    ...stamp(n),
    group,
    commit: "abc1234",
    layer: "architecture",
    ...overrides,
  };
}

export function dismiss(n: number, group = G, overrides?: Overrides<"dismiss">): Row<"dismiss"> {
  return { type: "dismiss", ...stamp(n), group, reason: "Not a bug", ...overrides };
}

export function reopen(n: number, group = G, overrides?: Overrides<"reopen">): Row<"reopen"> {
  return { type: "reopen", ...stamp(n), group, reason: "Still broken", ...overrides };
}

export function triage(n: number, group = G, overrides?: Overrides<"triage">): Row<"triage"> {
  return {
    type: "triage",
    ...stamp(n),
    group,
    promptVersion: "0123456789abcdef",
    ledgerDigest: "a".repeat(64),
    model: "claude/claude-opus",
    extensions: [],
    trace: "/trace",
    outcome: "recorded",
    ...overrides,
  };
}

export function legacySearchOutcome(
  n: number,
  overrides?: Overrides<"search-outcome">,
): Row<"search-outcome"> {
  return {
    type: "search-outcome",
    ...stamp(n),
    build: "a".repeat(64),
    piVersion: "1.10.0",
    failures: 1,
    successes: 0,
    unknown: 0,
    withOtherMaterial: 0,
    ...overrides,
  };
}
