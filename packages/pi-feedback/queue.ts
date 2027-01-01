import { isOneOf } from "../shared/is-one-of.ts";
import { groupId } from "./fingerprint.ts";
import type { LedgerEvent, RecordEvent, Report, UserReport } from "./ledger.ts";
import { linkedGroups, linkIndex } from "./links.ts";
import { PI_CORE, UNATTRIBUTED } from "./owner.ts";
import { ownPackages } from "./packages.ts";
import { appendCalls, rateOf } from "./rates.ts";
import type { CallIndex, Rate, Stamp } from "./rates.ts";
import { isExcluded, isPiCore } from "./verdict.ts";

const NOT_FIXED_HERE = new Set([PI_CORE, UNATTRIBUTED] as const);
const MIN_SESSIONS = 2;
const EXAMPLE_LIMIT = 80;

export type GroupStatus = "open" | "resolved" | "dismissed" | "reopened";

export function isClosed(status: GroupStatus): boolean {
  return status === "resolved" || status === "dismissed";
}

export type Resolution = { readonly commit: string; readonly layer: string; readonly at: string };

export type Dismissal = { readonly reason: string; readonly at: string };

export type Group = {
  readonly id: string;
  readonly owner: string;
  readonly fixedIn: "repo" | "upstream" | null;
  readonly ownerDir: string | null;
  readonly fingerprint: string;
  readonly fingerprints: ReadonlyArray<string>;
  readonly status: GroupStatus;
  readonly records: number;
  readonly excluded: number;
  readonly sessions: number;
  readonly parentOrSelfSessions: number | null;
  readonly parentOrSelfRecords: number;
  readonly piCore: boolean;
  readonly blocked: boolean;
  readonly lastAt: string;
  readonly example: string;
  readonly ready: boolean;
  readonly rank: number;
  readonly resolution: Resolution | undefined;
  readonly dismissal: Dismissal | undefined;
  readonly linkedReports: ReadonlyArray<string>;
  readonly userReports: ReadonlyArray<string>;
  readonly tool: string | null;
  readonly rate: Rate | null;
  readonly rateBeforeResolve: Rate | null;
};

export type GroupRecords = {
  readonly group: Group;
  readonly live: ReadonlyArray<RecordEvent>;
  readonly all: ReadonlyArray<RecordEvent>;
  readonly linked: ReadonlyArray<Report>;
  readonly reopenedAt: string | undefined;
};

export type ClosingEvent = Extract<LedgerEvent, { type: "resolve" | "dismiss" }>;

type Builder = {
  readonly id: string;
  readonly owner: string;
  readonly fingerprint: string;
  readonly fingerprints: Set<string>;
  tool: string | undefined;
  status: GroupStatus;
  readonly all: Array<RecordEvent>;
  live: Array<RecordEvent>;
  linked: Array<Report>;
  users: Array<UserReport>;
  previous: ReadonlyArray<RecordEvent>;
  resolution: Resolution | undefined;
  dismissal: Dismissal | undefined;
  closed: Stamp | undefined;
  priorClosed: Stamp | undefined;
  reopenedAt: string | undefined;
};

const order = (a: string, b: string): number => Number(a > b) - Number(a < b);

export const byTime = (a: Stamp, b: Stamp): number => order(a.at, b.at) || order(a.id, b.id);

export function isClosing(event: LedgerEvent): event is ClosingEvent {
  return event.type === "resolve" || event.type === "dismiss";
}

export function isRecord(event: LedgerEvent): event is RecordEvent {
  return event.type === "signal" || event.type === "report" || event.type === "user";
}

function canonical<Event extends LedgerEvent>(events: ReadonlyArray<Event>): ReadonlyArray<Event> {
  const byId = new Map<string, Event>();

  for (const event of events) {
    const kept = byId.get(event.id);

    if (kept === undefined || JSON.stringify(event) < JSON.stringify(kept)) {
      byId.set(event.id, event);
    }
  }

  return [...byId.values()].toSorted(
    (a, b) => order(a.at, b.at) || Number(isRecord(a)) - Number(isRecord(b)) || order(a.id, b.id),
  );
}

function builderFor(
  builders: Map<string, Builder>,
  key: Pick<Builder, "id" | "owner" | "fingerprint">,
): Builder {
  const known = builders.get(key.id);

  if (known !== undefined) {
    return known;
  }

  const builder: Builder = {
    ...key,
    fingerprints: new Set<string>(),
    tool: undefined,
    status: "open",
    all: [],
    live: [],
    linked: [],
    users: [],
    previous: [],
    resolution: undefined,
    dismissal: undefined,
    closed: undefined,
    priorClosed: undefined,
    reopenedAt: undefined,
  };
  builders.set(key.id, builder);

  return builder;
}

const groupOf = ({ owner, fingerprint }: RecordEvent): string => groupId(owner, fingerprint);

function replayable(events: ReadonlyArray<LedgerEvent>) {
  const unique = canonical(events);
  const links = linkIndex(unique);
  const first = new Map<string, RecordEvent>();

  for (const event of unique) {
    if (isRecord(event) && (event.type === "signal" || linkedGroups(event, links).length === 0)) {
      const id = groupOf(event);
      first.set(id, first.get(id) ?? event);
    }
  }

  const effective = unique.filter(
    (event) =>
      !(isClosing(event) || event.type === "reopen") ||
      event.at >= (first.get(event.group)?.at ?? "~"),
  );

  return { effective, links, first };
}

function reopen(builder: Builder, by: RecordEvent): void {
  if (isClosed(builder.status)) {
    builder.status = "reopened";
    builder.reopenedAt = by.type === "signal" ? builder.reopenedAt : by.at;
  }
}

function addRecord(builders: Map<string, Builder>, event: RecordEvent): void {
  const id = groupOf(event);
  const { owner, fingerprint } = event;
  const builder = builderFor(builders, { id, owner, fingerprint });

  if (!isExcluded(event)) {
    reopen(builder, event);
  }

  if (event.type === "signal") {
    builder.tool ??= event.tool;
  }

  builder.fingerprints.add(event.fingerprint);
  builder.all.push(event);
  builder.live.push(event);
}

function addReport(
  builders: Map<string, Builder>,
  report: Report | UserReport,
  links: ReturnType<typeof linkIndex>,
): void {
  const linked = linkedGroups(report, links);

  if (linked.length === 0) {
    addRecord(builders, report);

    return;
  }

  for (const key of linked) {
    const builder = builderFor(builders, key);

    reopen(builder, report);

    if (report.type === "user") {
      builder.users.push(report);
    } else {
      builder.linked.push(report);
    }
  }
}

function closeGroup(builder: Builder, event: ClosingEvent): void {
  if (event.type === "resolve") {
    builder.status = "resolved";
    builder.resolution = { commit: event.commit, layer: event.layer, at: event.at };
    builder.dismissal = undefined;
  } else {
    builder.status = "dismissed";
    builder.resolution = undefined;
    builder.dismissal = { reason: event.reason, at: event.at };
  }

  builder.priorClosed = builder.closed;
  builder.closed = { at: event.at, id: event.id };
  builder.previous = builder.live;
  builder.live = [];
  builder.linked = [];
  builder.users = [];
}

function apply(
  builders: Map<string, Builder>,
  event: LedgerEvent,
  links: ReturnType<typeof linkIndex>,
): void {
  if (event.type === "report" || event.type === "user") {
    addReport(builders, event, links);

    return;
  }

  if (event.type === "signal") {
    addRecord(builders, event);

    return;
  }

  if (!isClosing(event) && event.type !== "reopen") {
    return;
  }

  const builder = builders.get(event.group);

  if (builder === undefined) {
    return;
  }

  if (event.type === "reopen") {
    builder.status = isClosed(builder.status) ? "reopened" : builder.status;
    builder.reopenedAt = event.at;
  } else {
    closeGroup(builder, event);
  }
}

function textOf(event: RecordEvent): string {
  if (event.type === "report") {
    return event.summary;
  }

  return event.type === "user" ? event.reason : event.error;
}

export function exampleOf(event: RecordEvent): string {
  const text = textOf(event).replaceAll(/\s+/gu, " ").trim().toWellFormed();
  if (text.length <= EXAMPLE_LIMIT) {
    return text;
  }

  const end = EXAMPLE_LIMIT - 1;
  const splitsPair = (text.codePointAt(end - 1) ?? 0) > 0xff_ff;

  return `${text.slice(0, end - Number(splitsPair))}…`;
}

function rates(builder: Builder, calls: CallIndex | undefined) {
  const { tool, closed } = builder;

  if (tool === undefined || calls === undefined) {
    return { tool: tool ?? null, rate: null, rateBeforeResolve: null };
  }

  return {
    tool,
    rate: rateOf(calls, tool, { after: closed, until: undefined }, builder.live),
    rateBeforeResolve:
      closed === undefined
        ? null
        : rateOf(calls, tool, { after: builder.priorClosed, until: closed }, builder.previous),
  };
}

function fixedIn(owner: string): Group["fixedIn"] {
  if (isOneOf(NOT_FIXED_HERE, owner)) {
    return null;
  }

  return ownPackages().has(owner) ? "repo" : "upstream";
}

function ownerDirOf(live: ReadonlyArray<RecordEvent>): string | null {
  const dirs = live.flatMap((event) =>
    event.type === "user" || event.ownerDir === undefined ? [] : [event.ownerDir],
  );

  return dirs.at(-1) ?? null;
}

function finish(builder: Builder, calls: CallIndex | undefined): Group {
  const { status } = builder;
  const live = builder.live.filter((event) => !isExcluded(event));
  const excluded = builder.live.filter((event) => isExcluded(event));
  const sessions = new Set(live.map((event) => event.session)).size;
  const lineage = live.flatMap((event) => event.parentOrSelf ?? []);
  const blocked = [...live, ...builder.linked].some(
    (event) => event.type === "report" && event.impact === "blocked",
  );
  const latest = live.at(-1);
  const open = !isClosed(status);
  const fingerprints = [...builder.fingerprints].toSorted(order).map((text) => text.toWellFormed());

  const piCore = isPiCore({ owner: builder.owner, live, excluded, sessions });

  return {
    id: builder.id,
    owner: builder.owner,
    fixedIn: fixedIn(builder.owner),
    ownerDir: ownerDirOf(builder.live),
    fingerprint: builder.fingerprint.toWellFormed(),
    fingerprints,
    status,
    records: live.length,
    excluded: excluded.length,
    sessions,
    parentOrSelfSessions: lineage.length === 0 && live.length > 0 ? null : new Set(lineage).size,
    parentOrSelfRecords: lineage.length,
    piCore,
    blocked,
    lastAt: latest?.at ?? builder.closed?.at ?? "",
    example: latest === undefined ? "" : exampleOf(latest),
    ready: open && !isOneOf(NOT_FIXED_HERE, builder.owner) && sessions >= MIN_SESSIONS,
    rank: open ? sessions * live.length * (blocked ? 2 : 1) : 0,
    resolution: builder.resolution,
    dismissal: builder.dismissal,
    linkedReports: builder.linked.map((report) => report.id),
    userReports: [...live.filter((event) => event.type === "user"), ...builder.users].map(
      (report) => report.id,
    ),
    ...rates(builder, calls),
  };
}

function byPriority(a: Group, b: Group): number {
  return (
    Number(b.ready) - Number(a.ready) ||
    b.rank - a.rank ||
    order(b.lastAt, a.lastAt) ||
    order(a.id, b.id)
  );
}

export function groupRecords(
  events: ReadonlyArray<LedgerEvent>,
  { includeRates = true }: { readonly includeRates?: boolean } = {},
): ReadonlyArray<GroupRecords> {
  const builders = new Map<string, Builder>();
  const { effective, links, first } = replayable(events);
  const calls: CallIndex | undefined = includeRates ? new Map() : undefined;

  for (const [id, { owner, fingerprint }] of first) {
    builderFor(builders, { id, owner, fingerprint });
  }

  for (const event of effective) {
    if (event.type === "calls" && calls !== undefined) {
      appendCalls(calls, event);
    } else {
      apply(builders, event, links);
    }
  }

  return [...builders.values()]
    .map((builder) => ({
      group: finish(builder, calls),
      live: builder.live,
      all: builder.all,
      linked: builder.linked,
      reopenedAt: builder.reopenedAt,
    }))
    .toSorted((a, b) => byPriority(a.group, b.group));
}

export function deriveGroups(events: ReadonlyArray<LedgerEvent>): ReadonlyArray<Group> {
  return groupRecords(events).map(({ group }) => group);
}

export function listReports(events: ReadonlyArray<LedgerEvent>) {
  const unique = canonical(events);
  const links = linkIndex(unique);

  return unique
    .filter(
      (event): event is Report | UserReport => event.type === "report" || event.type === "user",
    )
    .toReversed()
    .map((event) => {
      const linked = linkedGroups(event, links).map((group) => group.id);
      const [first] = linked;

      return first === undefined
        ? { ...event, group: groupId(event.owner, event.fingerprint) }
        : { ...event, group: first, linkedGroups: linked };
    });
}
