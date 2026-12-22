import { readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import type { JsonValue } from "@earendil-works/pi-ai";
import { Option, Schema } from "effect";
import { errnoCode } from "../shared/errno.ts";
import { groupId } from "./fingerprint.ts";
import {
  appendRows,
  decodeLedgerEvent,
  keepEnds,
  stagedAt,
  stagedFiles,
  stagedPath,
} from "./ledger.ts";
import type { LedgerEvent, RecordEvent } from "./ledger.ts";
import { linkedSignals, linkIndex } from "./links.ts";
import { exampleOf, groupRecords } from "./queue.ts";
import { isRecord, sessionCreatedAt, sessionStarts, settles } from "./triage-select.ts";
import { isExcluded } from "./verdict.ts";

const DAY = 86_400_000;
const DROP_AFTER = 30 * DAY;
const SHORTEN_AFTER = 7 * DAY;
const SHORT_ERROR = 600;
const SHORT_ERROR_TAIL = 200;
const COMPACT_EVERY = DAY;
const ORPHAN_AGE = 10 * 60_000;
const RETIRED: ReadonlySet<string | undefined> = new Set(["verdict", "same_cause", "owner"]);

type Signal = Extract<LedgerEvent, { readonly type: "signal" }>;

const RowHead = Schema.Struct({
  type: Schema.optional(Schema.String),
  id: Schema.optional(Schema.String),
});

const decodeHead = Schema.decodeUnknownOption(RowHead);

type Row = { readonly line: string; readonly event: LedgerEvent | undefined };

type ReadRows = { readonly rows: ReadonlyArray<Row>; readonly removed: number };

type Compacted = {
  readonly rows: ReadonlyArray<string>;
  readonly removed: number;
  readonly shortened: number;
};

type Stamp = Pick<LedgerEvent, "at" | "id">;

type GroupFacts = {
  firstRecord?: Stamp;
  firstResolve?: Stamp;
  lastResolve?: Stamp;
};

export type CompactResult = {
  readonly status: "skipped" | "compacted";
  readonly kept: number;
  readonly removed: number;
  readonly shortened: number;
};

const earlier = (a: Stamp, b: Stamp): boolean => a.at < b.at || (a.at === b.at && a.id < b.id);

function reviveWith(error: string | undefined) {
  return (key: string, value: JsonValue): JsonValue => {
    if (key === "error" && error !== undefined) {
      return error;
    }

    return typeof value === "string" ? value.toWellFormed() : value;
  };
}

function rewrite(line: string, error?: string): string {
  return JSON.stringify(JSON.parse(line, reviveWith(error)));
}

type Parsed = {
  readonly head: typeof RowHead.Type;
  readonly event: LedgerEvent | undefined;
};

function parseRow(line: string): Parsed | undefined {
  let value: unknown;

  try {
    value = JSON.parse(line, reviveWith(undefined));
  } catch {
    return undefined;
  }

  const head = Option.getOrUndefined(decodeHead(value));

  return head === undefined ? undefined : { head, event: decodeLedgerEvent(value) };
}

function readRows(text: string): ReadRows {
  const rows: Array<Row> = [];
  const seen = new Set<string>();
  let removed = 0;

  for (const line of text.split("\n")) {
    if (line.trim() === "") {
      continue;
    }

    const parsed = parseRow(line);

    if (parsed === undefined || RETIRED.has(parsed.head.type)) {
      removed += 1;
      continue;
    }

    const { event, head } = parsed;
    const kept = rewrite(line);
    const key = event?.id ?? (head.id === undefined ? undefined : kept);

    if (key !== undefined) {
      if (seen.has(key)) {
        removed += 1;
        continue;
      }

      seen.add(key);
    }

    rows.push({ line: kept, event });
  }

  return { rows, removed };
}

function newest<T extends Stamp>(current: T | undefined, next: T): T {
  return current === undefined || earlier(current, next) ? next : current;
}

function oldest<T extends Stamp>(current: T | undefined, next: T): T {
  return current === undefined || earlier(next, current) ? next : current;
}

function groupFacts(
  events: ReadonlyArray<LedgerEvent>,
  records: ReadonlyArray<RecordEvent>,
): Map<string, GroupFacts> {
  const facts = new Map<string, GroupFacts>();
  const factsOf = (group: string): GroupFacts => {
    const known = facts.get(group) ?? {};
    facts.set(group, known);

    return known;
  };

  for (const record of records) {
    const known = factsOf(groupId(record.owner, record.fingerprint));
    known.firstRecord = oldest(known.firstRecord, record);
  }

  for (const event of events) {
    if (event.type === "resolve" || event.type === "dismiss") {
      const known = facts.get(event.group);

      if (known?.firstRecord !== undefined && earlier(known.firstRecord, event)) {
        known.firstResolve = oldest(known.firstResolve, event);
        known.lastResolve = newest(known.lastResolve, event);
      }
    }
  }

  return facts;
}

function liveKeys(record: RecordEvent): ReadonlyArray<string> {
  const keys = isExcluded(record) ? ["excluded"] : [];

  return record.type !== "user" && record.ownerDir !== undefined ? [...keys, "owner dir"] : keys;
}

function protectedIds(
  records: ReadonlyArray<RecordEvent>,
  facts: ReadonlyMap<string, GroupFacts>,
): ReadonlySet<string> {
  const chosen = new Map<string, RecordEvent>();
  const keep = (key: string, record: RecordEvent): void => {
    chosen.set(key, newest(chosen.get(key), record));
  };

  for (const record of records) {
    const group = groupId(record.owner, record.fingerprint);
    const { firstResolve, lastResolve } = facts.get(group) ?? {};

    if (firstResolve !== undefined && earlier(record, firstResolve)) {
      keep(`${group}\nbefore resolve`, record);
    }

    if (lastResolve === undefined || earlier(lastResolve, record)) {
      for (const key of liveKeys(record)) {
        keep(`${group}\n${key}`, record);
      }
    }
  }

  return new Set([...chosen.values()].map((record) => record.id));
}

function sessionFirstIds(events: ReadonlyArray<LedgerEvent>): ReadonlyArray<string> {
  const first = new Map<string, Stamp>();

  for (const event of events) {
    if (
      (isRecord(event) || event.type === "calls") &&
      sessionCreatedAt(event.session) === undefined
    ) {
      first.set(event.session, oldest(first.get(event.session), event));
    }
  }

  return [...first.values()].map((event) => event.id);
}

function latestStartIds(
  events: ReadonlyArray<LedgerEvent>,
  records: ReadonlyArray<RecordEvent>,
): ReadonlyArray<string> {
  const starts = sessionStarts(events);
  const chosen = new Map<string, { readonly start: string; readonly record: RecordEvent }>();

  for (const record of records.filter((event) => isExcluded(event))) {
    const group = groupId(record.owner, record.fingerprint);
    const start = starts.get(record.session) ?? record.at;
    const known = chosen.get(group);

    if (
      known === undefined ||
      known.start < start ||
      (known.start === start && earlier(known.record, record))
    ) {
      chosen.set(group, { start, record });
    }
  }

  return [...chosen.values()].map(({ record }) => record.id);
}

function settledLinkIds(events: ReadonlyArray<LedgerEvent>): ReadonlyArray<string> {
  const settled = new Set(
    events.flatMap((event) =>
      event.type === "resolve" || event.type === "dismiss" || settles(event) ? [event.group] : [],
    ),
  );
  const links = linkIndex(events);

  return events.flatMap((event) => {
    if (event.type !== "report" && event.type !== "user") {
      return [];
    }

    const signals = linkedSignals(event, links);
    const involved = [event, ...signals].some(({ owner, fingerprint }) =>
      settled.has(groupId(owner, fingerprint)),
    );

    return involved ? signals.map(({ id }) => id) : [];
  });
}

function shortError(signal: Signal): string | undefined {
  const error = keepEnds(signal.error, SHORT_ERROR, SHORT_ERROR_TAIL);

  const short = { ...signal, error };
  const same = isExcluded(short) === isExcluded(signal) && exampleOf(short) === exampleOf(signal);

  return error.length < signal.error.length && same ? error : undefined;
}

type Decision = { readonly line: string | undefined; readonly shortened: boolean };

function isOldExcluded(event: LedgerEvent, now: number): boolean {
  return event.type === "signal" && now - Date.parse(event.at) > DROP_AFTER && isExcluded(event);
}

function decide(row: Row, kept: ReadonlySet<string>, now: number): Decision {
  const { line, event } = row;

  if (event?.type !== "signal") {
    return { line, shortened: false };
  }

  if (isOldExcluded(event, now) && !kept.has(event.id)) {
    return { line: undefined, shortened: false };
  }

  const error = now - Date.parse(event.at) > SHORTEN_AFTER ? shortError(event) : undefined;

  return error === undefined
    ? { line, shortened: false }
    : { line: rewrite(line, error), shortened: true };
}

function compactText(text: string, now: number): Compacted {
  const { rows, removed: unreadable } = readRows(text);
  const events = rows.flatMap((row) => row.event ?? []);
  const records = groupRecords(events).flatMap(({ all }) => all);
  const facts = groupFacts(events, records);
  const kept = new Set([
    ...protectedIds(records, facts),
    ...latestStartIds(events, records),
    ...sessionFirstIds(events),
    ...settledLinkIds(events),
  ]);
  const out: Array<string> = [];
  let removed = unreadable;
  let shortened = 0;

  for (const row of rows) {
    const decision = decide(row, kept, now);

    if (decision.line === undefined) {
      removed += 1;
    } else {
      out.push(decision.line);
      shortened += Number(decision.shortened);
    }
  }

  return { rows: out, removed, shortened };
}

async function recentlyCompacted(stamp: string, now: Date): Promise<boolean> {
  try {
    const compacted = await stat(stamp);

    return now.getTime() - compacted.mtimeMs < COMPACT_EVERY;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return false;
    }

    throw error;
  }
}

async function claim(file: string, path: string, now: Date): Promise<string | undefined> {
  const staged = stagedPath(file, now.getTime());

  try {
    await rename(path, staged);

    return staged;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return undefined;
    }

    throw error;
  }
}

export async function compactLedger(
  file: string,
  now = new Date(),
  force = false,
): Promise<CompactResult> {
  const stamp = `${file}.compacted`;

  if (!force && (await recentlyCompacted(stamp, now))) {
    return { status: "skipped", kept: 0, removed: 0, shortened: 0 };
  }

  const own = await claim(file, file, now);
  const staged = await stagedFiles(file);
  const orphans = staged.filter(
    (path) => path !== own && stagedAt(path) < now.getTime() - ORPHAN_AGE,
  );
  const others = await Promise.all(orphans.map(async (path) => claim(file, path, now)));
  const claimed = [own, ...others].flatMap((path) => path ?? []);

  if (claimed.length === 0) {
    return { status: "compacted", kept: 0, removed: 0, shortened: 0 };
  }

  const texts = await Promise.all(claimed.map(async (path) => readFile(path, "utf8")));
  const { rows, removed, shortened } = compactText(texts.join("\n"), now.getTime());
  await appendRows(file, rows, true);
  await Promise.all(claimed.map(async (path) => unlink(path)));
  await writeFile(stamp, "", { mode: 0o600 });
  await utimes(stamp, now, now);

  return { status: "compacted", kept: rows.length, removed, shortened };
}
