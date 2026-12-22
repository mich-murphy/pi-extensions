import { groupId } from "./fingerprint.ts";
import type { LedgerEvent, RecordEvent, Report, UserReport } from "./ledger.ts";
import { linkedGroups, linkIndex } from "./links.ts";
import { PI_CORE, UNATTRIBUTED } from "./owner.ts";
import { ownPackages } from "./packages.ts";
import { callIndex, rateOf } from "./rates.ts";
import type { Rate } from "./rates.ts";
import { isExcluded, isPiCore } from "./verdict.ts";

const NOT_FIXED_HERE: ReadonlySet<string> = new Set([PI_CORE, UNATTRIBUTED]);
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
};

type Stamp = { readonly at: string; readonly id: string };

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
  resolved: Stamp | undefined;
  priorResolve: Stamp | undefined;
};

type Indexes = {
  readonly links: ReturnType<typeof linkIndex>;
  readonly calls: ReturnType<typeof callIndex>;
};

const order = (a: string, b: string): number => Number(a > b) - Number(a < b);

function canonical<Event extends LedgerEvent>(events: ReadonlyArray<Event>): ReadonlyArray<Event> {
  const byId = new Map<string, Event>();

  for (const event of events) {
    const kept = byId.get(event.id);

    if (kept === undefined || JSON.stringify(event) < JSON.stringify(kept)) {
      byId.set(event.id, event);
    }
  }

  return [...byId.values()].toSorted((a, b) => order(a.at, b.at) || order(a.id, b.id));
}

function builderFor(
  builders: Map<string, Builder>,
  key: { readonly id: string; readonly owner: string; readonly fingerprint: string },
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
    resolved: undefined,
    priorResolve: undefined,
  };
  builders.set(key.id, builder);

  return builder;
}

function addRecord(builders: Map<string, Builder>, event: RecordEvent): void {
  const id = groupId(event.owner, event.fingerprint);
  const builder = builderFor(builders, { id, owner: event.owner, fingerprint: event.fingerprint });

  if (isClosed(builder.status)) {
    builder.status = "reopened";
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
  indexes: Indexes,
): void {
  const linked = linkedGroups(report, indexes.links);

  if (linked.length === 0) {
    addRecord(builders, report);

    return;
  }

  for (const key of linked) {
    const builder = builderFor(builders, key);

    if (report.type === "user") {
      builder.users.push(report);
    } else {
      builder.linked.push(report);
    }
  }
}

type ClosingEvent = Extract<LedgerEvent, { type: "resolve" | "dismiss" }>;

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

  builder.priorResolve = builder.resolved;
  builder.resolved = { at: event.at, id: event.id };
  builder.previous = builder.live;
  builder.live = [];
  builder.linked = [];
  builder.users = [];
}

function apply(builders: Map<string, Builder>, event: LedgerEvent, indexes: Indexes): void {
  if (event.type === "report" || event.type === "user") {
    addReport(builders, event, indexes);

    return;
  }

  if (event.type === "signal") {
    addRecord(builders, event);

    return;
  }

  if (event.type !== "resolve" && event.type !== "dismiss" && event.type !== "reopen") {
    return;
  }

  const builder = builders.get(event.group);

  if (builder === undefined) {
    return;
  }

  if (event.type !== "reopen") {
    closeGroup(builder, event);
  } else if (isClosed(builder.status)) {
    builder.status = "reopened";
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

function rates(builder: Builder, calls: Indexes["calls"]) {
  const { tool, resolved } = builder;

  if (tool === undefined) {
    return { tool: null, rate: null, rateBeforeResolve: null };
  }

  return {
    tool,
    rate: rateOf(calls, tool, { after: resolved, until: undefined }, builder.live),
    rateBeforeResolve:
      resolved === undefined
        ? null
        : rateOf(calls, tool, { after: builder.priorResolve, until: resolved }, builder.previous),
  };
}

function fixedIn(owner: string): Group["fixedIn"] {
  if (NOT_FIXED_HERE.has(owner)) {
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

function finish(builder: Builder, calls: Indexes["calls"]): Group {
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
    lastAt: latest?.at ?? builder.resolved?.at ?? "",
    example: latest === undefined ? "" : exampleOf(latest),
    ready: open && !NOT_FIXED_HERE.has(builder.owner) && sessions >= MIN_SESSIONS,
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

export function groupRecords(events: ReadonlyArray<LedgerEvent>): ReadonlyArray<GroupRecords> {
  const builders = new Map<string, Builder>();
  const unique = canonical(events);
  const indexes: Indexes = { links: linkIndex(unique), calls: callIndex(unique) };

  for (const event of unique) {
    apply(builders, event, indexes);
  }

  return [...builders.values()]
    .map((builder) => ({
      group: finish(builder, indexes.calls),
      live: builder.live,
      all: builder.all,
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
