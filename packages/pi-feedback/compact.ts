import { readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import type { JsonValue } from "@earendil-works/pi-ai";
import { getOrUndefined, liftThrowable } from "effect/Option";
import { String as SchemaString, Struct, decodeUnknownOption, optional } from "effect/Schema";
import { errnoCode } from "../shared/errno.ts";
import { isOneOf } from "../shared/is-one-of.ts";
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
import { exampleOf, groupRecordHistory, isClosing, isRecord } from "./queue.ts";
import { isEarlier } from "./stamps.ts";
import type { Stamp } from "./stamps.ts";
import { sessionCreatedAt, sessionStarts, settles } from "./triage-select.ts";
import { isExcluded } from "./verdict.ts";

const DAY = 86_400_000;
const DROP_AFTER = 30 * DAY;
const SHORTEN_AFTER = 7 * DAY;
const SHORT_ERROR = 600;
const SHORT_ERROR_TAIL = 200;
const COMPACT_EVERY = DAY;
const ORPHAN_AGE = 10 * 60_000;
const RETIRED = new Set(["verdict", "same_cause", "owner"] as const);

type Signal = Extract<LedgerEvent, { readonly type: "signal" }>;

const RowHead = Struct({
  type: optional(SchemaString),
  id: optional(SchemaString),
});

const decodeHead = decodeUnknownOption(RowHead);

type Row = { readonly line: string; readonly event: LedgerEvent | undefined };

type ReadRows = { readonly rows: ReadonlyArray<Row>; readonly removed: number };

type Compacted = {
  readonly rows: ReadonlyArray<string>;
  readonly removed: number;
  readonly shortened: number;
};

type GroupFacts = {
  firstRecord?: Stamp;
  firstResolve?: Stamp;
};

export type CompactResult = {
  readonly status: "skipped" | "compacted";
  readonly kept: number;
  readonly removed: number;
  readonly shortened: number;
};

const wellFormed = (_key: string, value: JsonValue): JsonValue =>
  typeof value === "string" ? value.toWellFormed() : value;

function rewrite(line: string, error: string): string {
  const row: unknown = JSON.parse(line, wellFormed);

  return JSON.stringify(typeof row === "object" ? { ...row, error } : row);
}

type Parsed = {
  readonly head: typeof RowHead.Type;
  readonly value: unknown;
  readonly event: LedgerEvent | undefined;
};

const parseWellFormed = liftThrowable<[string], unknown>((line) => JSON.parse(line, wellFormed));

function parseRow(line: string): Parsed | undefined {
  const value = getOrUndefined(parseWellFormed(line));
  const head = getOrUndefined(decodeHead(value));

  return head === undefined ? undefined : { head, value, event: decodeLedgerEvent(value) };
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

    if (parsed === undefined || isOneOf(RETIRED, parsed.head.type)) {
      removed += 1;
      continue;
    }

    const { event, head, value } = parsed;
    const kept = JSON.stringify(value);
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

function oldest<T extends Stamp>(current: T | undefined, next: T): T {
  return current === undefined || isEarlier(next, current) ? next : current;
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
    if (isClosing(event)) {
      const known = facts.get(event.group);

      if (known?.firstRecord !== undefined && isEarlier(known.firstRecord, event)) {
        known.firstResolve = oldest(known.firstResolve, event);
      }
    }
  }

  return facts;
}

function protectedIds(
  records: ReadonlyArray<RecordEvent>,
  facts: ReadonlyMap<string, GroupFacts>,
): ReadonlySet<string> {
  const first = new Map<string, RecordEvent>();
  const beforeClose = new Map<string, RecordEvent>();
  const excluded = new Map<string, RecordEvent>();
  const withOwnerDir = new Map<string, RecordEvent>();

  for (const record of records) {
    const group = groupId(record.owner, record.fingerprint);
    const { firstResolve } = facts.get(group) ?? {};

    if (record.type === "signal") {
      first.set(group, oldest(first.get(group), record));
    }

    if (firstResolve !== undefined && isEarlier(record, firstResolve)) {
      beforeClose.set(group, record);
    }

    if (isExcluded(record)) {
      excluded.set(group, record);
    }

    if (record.type !== "user" && record.ownerDir !== undefined) {
      withOwnerDir.set(group, record);
    }
  }

  return new Set(
    [first, beforeClose, excluded, withOwnerDir].flatMap((rows) =>
      [...rows.values()].map((record) => record.id),
    ),
  );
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

    if (known === undefined || known.start <= start) {
      chosen.set(group, { start, record });
    }
  }

  return [...chosen.values()].map(({ record }) => record.id);
}

function settledLinkIds(events: ReadonlyArray<LedgerEvent>): ReadonlySet<string> {
  const settled = new Set<string>();
  for (const event of events) {
    if (isClosing(event) || settles(event)) {
      settled.add(event.group);
    }
  }

  const ids = new Set<string>();
  const links = linkIndex(events);
  for (const event of events) {
    if (event.type !== "report" && event.type !== "user") {
      continue;
    }

    const signals = linkedSignals(event, links);
    const involved = [event, ...signals].some(({ owner, fingerprint }) =>
      settled.has(groupId(owner, fingerprint)),
    );
    if (involved) {
      for (const { id } of signals) {
        ids.add(id);
      }
    }
  }

  return ids;
}

function shortError(signal: Signal): string | undefined {
  const error = keepEnds(signal.error, SHORT_ERROR, SHORT_ERROR_TAIL);
  if (error === signal.error) {
    return undefined;
  }

  const short = { ...signal, error };
  const same = isExcluded(short) === isExcluded(signal) && exampleOf(short) === exampleOf(signal);

  return same ? error : undefined;
}

type KeptRow = { readonly line: string; readonly shortened: boolean };

function isOldExcluded(event: LedgerEvent, now: number): boolean {
  return event.type === "signal" && now - Date.parse(event.at) > DROP_AFTER && isExcluded(event);
}

function decide(row: Row, kept: ReadonlySet<string>, now: number): KeptRow | undefined {
  const { line, event } = row;

  if (event?.type !== "signal") {
    return { line, shortened: false };
  }

  if (isOldExcluded(event, now) && !kept.has(event.id)) {
    return undefined;
  }

  const error = now - Date.parse(event.at) > SHORTEN_AFTER ? shortError(event) : undefined;

  return error === undefined
    ? { line, shortened: false }
    : { line: rewrite(line, error), shortened: true };
}

function compactText(text: string, now: number): Compacted {
  const { rows, removed: unreadable } = readRows(text);
  const events = rows.flatMap((row) => row.event ?? []);
  const records = groupRecordHistory(events);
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

    if (decision === undefined) {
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
