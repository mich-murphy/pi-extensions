import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Option, Schema } from "effect";
import { errnoCode } from "../shared/errno.ts";
import { redact } from "./redact.ts";

const FIELD_LIMIT = 2000;
const FIELD_TAIL_LIMIT = 320;
const APPEND_ATTEMPTS = 10;
const READ_ATTEMPTS = 5;
const STAGED = ".compact-";
const STAGED_TIME_DIGITS = 15;
const WRITE_CHUNK = 65_536;

export const KINDS = [
  "tool_error",
  "confusing_instruction",
  "missing_capability",
  "unexpected_behavior",
  "workaround",
] as const;

export const LAYERS = ["architecture", "types", "lint", "test", "docs"] as const;

export const IMPACTS = ["blocked", "slowed"] as const;

const matching = (pattern: RegExp) => Schema.String.pipe(Schema.check(Schema.isPattern(pattern)));
const Text = Schema.String.pipe(Schema.check(Schema.isMaxLength(FIELD_LIMIT)));
const Line = Schema.String.pipe(Schema.check(Schema.isNonEmpty(), Schema.isMaxLength(FIELD_LIMIT)));

const stamp = {
  id: matching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u),
  at: matching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u),
};

const Owner = matching(/^[a-z0-9][a-z0-9-]{0,63}$/u);

const SessionId = Line.pipe(
  Schema.check(Schema.isPattern(/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/u)),
);
const isSessionId = Schema.is(SessionId);

export function canRecordSessionId(id: string): boolean {
  return isSessionId(id) && redact(id) === id;
}

const recorded = {
  ...stamp,
  session: Line,
  parentOrSelf: Schema.optionalKey(SessionId),
  owner: Owner,
  fingerprint: Line,
  model: Schema.optionalKey(Line),
  piVersion: Schema.optionalKey(Line),
  evidence: Schema.optionalKey(Schema.Literal("pi-path")),
  pathExisted: Schema.optionalKey(Schema.Boolean),
};

const GroupId = matching(/^[0-9a-f]{12}$/u);

const ReportEvent = Schema.Struct({
  type: Schema.Literal("report"),
  ...recorded,
  kind: Schema.Literals(KINDS),
  component: Line,
  summary: Line,
  expected: Text,
  actual: Line,
  workaround: Schema.optionalKey(Text),
  impact: Schema.Literals(IMPACTS),
});

const SignalEvent = Schema.Struct({
  type: Schema.Literal("signal"),
  ...recorded,
  tool: matching(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u),
  error: Text,
  cause: Schema.optionalKey(Schema.Literal("parallel-batch")),
});

const ResolveEvent = Schema.Struct({
  type: Schema.Literal("resolve"),
  ...stamp,
  group: GroupId,
  commit: matching(/^[0-9a-f]{7,40}$/u),
  layer: Schema.Literals(LAYERS),
});

const ReopenEvent = Schema.Struct({
  type: Schema.Literal("reopen"),
  ...stamp,
  group: GroupId,
  reason: Line,
});

const LedgerEvent = Schema.Union([ReportEvent, SignalEvent, ResolveEvent, ReopenEvent]);

export type LedgerEvent = typeof LedgerEvent.Type;

export type Report = typeof ReportEvent.Type;

export type RecordEvent = Report | typeof SignalEvent.Type;

export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type EventDraft = DistributiveOmit<LedgerEvent, "id" | "at">;

export type LedgerRead = { readonly events: ReadonlyArray<LedgerEvent>; readonly skipped: number };

export type Clock = { readonly now: () => Date; readonly id: () => string };

const systemClock: Clock = { now: () => new Date(), id: randomUUID };
const decodeEvent = Schema.decodeUnknownOption(LedgerEvent);

export function ledgerPath(agentDir: string): string {
  return join(agentDir, "harness-feedback", "ledger.jsonl");
}

export function keepEnds(text: string, limit: number, tail: number): string {
  if (text.length <= limit) {
    return text;
  }

  const headEnd = limit - tail - 1;
  const tailStart = text.length - tail;
  const headSplitsPair = (text.codePointAt(headEnd - 1) ?? 0) > 0xff_ff;
  const tailSplitsPair = (text.codePointAt(tailStart - 1) ?? 0) > 0xff_ff;

  return `${text.slice(0, headEnd - Number(headSplitsPair))}…${text.slice(tailStart + Number(tailSplitsPair))}`;
}

export function cleanLedgerText(text: string): string {
  return keepEnds(redact(text).toWellFormed(), FIELD_LIMIT, FIELD_TAIL_LIMIT);
}

type FieldValue<Event extends LedgerEvent> = Event extends LedgerEvent ? Event[keyof Event] : never;

type LedgerField = FieldValue<LedgerEvent>;

function clean(value: LedgerField): LedgerField {
  return typeof value === "string" ? cleanLedgerText(value) : value;
}

export async function appendEvent(
  file: string,
  draft: EventDraft,
  clock: Clock = systemClock,
): Promise<LedgerEvent> {
  const stamped = { ...draft, id: clock.id(), at: clock.now().toISOString() };

  const cleaned = Object.fromEntries(
    Object.entries<LedgerField>(stamped).map(([key, value]) => [key, clean(value)]),
  );

  const event = Option.getOrUndefined(decodeEvent(cleaned));

  if (event === undefined) {
    throw new TypeError(`Not a valid ${draft.type} event for the feedback ledger.`);
  }

  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await appendRows(file, [JSON.stringify(event)]);

  return event;
}

function chunks(rows: ReadonlyArray<string>): Array<string> {
  const out: Array<string> = [];
  let current = "";

  for (const row of rows) {
    if (current !== "" && current.length + row.length >= WRITE_CHUNK) {
      out.push(current);
      current = "";
    }

    current += `${row}\n`;
  }

  return current === "" ? out : [...out, current];
}

async function writeChunks(handle: FileHandle, pending: ReadonlyArray<string>): Promise<void> {
  const [chunk, ...rest] = pending;

  if (chunk === undefined) {
    return;
  }

  const bytes = Buffer.from(chunk);
  const { bytesWritten } = await handle.write(bytes);

  if (bytesWritten !== bytes.length) {
    throw new Error("The feedback ledger took only part of a write.");
  }

  await writeChunks(handle, rest);
}

async function isLive(file: string, handle: FileHandle): Promise<boolean> {
  const [written, current] = await Promise.all([
    handle.stat(),
    stat(file).catch((error: unknown) => {
      if (errnoCode(error) === "ENOENT") {
        return undefined;
      }

      throw error;
    }),
  ]);

  return current !== undefined && current.ino === written.ino && current.dev === written.dev;
}

async function appendOnce(
  file: string,
  pending: ReadonlyArray<string>,
  durable: boolean,
): Promise<boolean> {
  const handle = await open(file, "a", 0o600);

  try {
    await handle.chmod(0o600);
    await writeChunks(handle, pending);

    if (durable) {
      await handle.sync();
    }

    return await isLive(file, handle);
  } finally {
    await handle.close();
  }
}

export async function appendRows(
  file: string,
  rows: ReadonlyArray<string>,
  durable = false,
  attempt = 1,
): Promise<void> {
  const pending = chunks(rows);

  if (pending.length === 0 || (await appendOnce(file, pending, durable))) {
    return;
  }

  if (attempt >= APPEND_ATTEMPTS) {
    throw new Error("The feedback ledger kept moving while rows were written to it.");
  }

  await appendRows(file, rows, durable, attempt + 1);
}

export function decodeLedgerEvent(value: unknown): LedgerEvent | undefined {
  return Option.getOrUndefined(decodeEvent(value));
}

function parseJson(line: string): Option.Option<unknown> {
  try {
    const value: unknown = JSON.parse(line);

    return Option.some(value);
  } catch {
    return Option.none();
  }
}

export function parseLedger(text: string): LedgerRead {
  const events: Array<LedgerEvent> = [];
  let skipped = 0;

  for (const line of text.split("\n")) {
    if (line.trim() === "") {
      continue;
    }

    const event = Option.getOrUndefined(Option.flatMap(parseJson(line), decodeEvent));

    if (event === undefined) {
      skipped += 1;
    } else {
      events.push(event);
    }
  }

  return { events, skipped };
}

export function stagedPath(file: string, at: number): string {
  const time = String(at).padStart(STAGED_TIME_DIGITS, "0");

  return `${file}${STAGED}${time}-${randomBytes(6).toString("hex")}`;
}

export function stagedAt(path: string): number {
  const name = basename(path);

  return Number(name.slice(name.indexOf(STAGED) + STAGED.length).slice(0, STAGED_TIME_DIGITS));
}

export async function stagedFiles(file: string): Promise<Array<string>> {
  const prefix = `${basename(file)}${STAGED}`;

  try {
    const names = await readdir(dirname(file));

    return names
      .filter((name) => name.startsWith(prefix))
      .toSorted()
      .map((name) => join(dirname(file), name));
  } catch (error) {
    if (errnoCode(error) === "ENOENT" || errnoCode(error) === "ENOTDIR") {
      return [];
    }

    throw error;
  }
}

async function readIfPresent(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return "";
    }

    throw error;
  }
}

async function readAll(files: ReadonlyArray<string>): Promise<Array<string>> {
  return Promise.all(files.map(async (path) => readIfPresent(path)));
}

async function liveIdentity(file: string): Promise<string> {
  try {
    const live = await stat(file);

    return `${live.dev}:${live.ino}`;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return "";
    }

    throw error;
  }
}

export async function readLedger(file: string, attempt = 1): Promise<LedgerRead> {
  const identity = await liveIdentity(file);
  const before = await stagedFiles(file);
  const staged = await readAll(before);
  const live = await readIfPresent(file);
  const after = await stagedFiles(file);
  const late = await readAll(after.filter((path) => !before.includes(path)));

  if (attempt < READ_ATTEMPTS && (await liveIdentity(file)) !== identity) {
    return readLedger(file, attempt + 1);
  }

  const { events, skipped } = parseLedger([...staged, live, ...late].join("\n"));
  const seen = new Set<string>();

  return {
    events: events.filter((event) => !seen.has(event.id) && Boolean(seen.add(event.id))),
    skipped,
  };
}
