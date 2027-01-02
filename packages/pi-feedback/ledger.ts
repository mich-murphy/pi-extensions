import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Option, Schema } from "effect";
import { errnoCode } from "../shared/errno.ts";
import { redact } from "../shared/redact.ts";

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

const OWNER_LIMIT = 214;

const Owner = matching(/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u).pipe(
  Schema.check(Schema.isMaxLength(OWNER_LIMIT)),
);

export const isOwnerName = Schema.is(Owner);

const SessionId = Line.pipe(
  Schema.check(Schema.isPattern(/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/u)),
);
const isSessionId = Schema.is(SessionId);

export function canRecordSessionId(id: string): boolean {
  return isSessionId(id) && redact(id) === id;
}

const MAX_TOOL_CALL_LINKS = 64;

const ToolCallId = matching(/^[!-~]{1,256}$/u);
const isToolCallId = Schema.is(ToolCallId);

function canRecordToolCallId(id: string): boolean {
  return isToolCallId(id) && redact(id) === id;
}

const ToolName = matching(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u);

const recorded = {
  ...stamp,
  session: Line,
  parentOrSelf: Schema.optionalKey(SessionId),
  owner: Owner,
  ownerDir: Schema.optionalKey(Line),
  fingerprint: Line,
  model: Schema.optionalKey(Line),
  piVersion: Schema.optionalKey(Line),
  evidence: Schema.optionalKey(Schema.Literal("pi-path")),
  pathExisted: Schema.optionalKey(Schema.Boolean),
};

const GroupId = matching(/^[0-9a-f]{12}$/u);

const ToolCallLinks = Schema.optionalKey(
  Schema.Array(ToolCallId).pipe(
    Schema.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_TOOL_CALL_LINKS)),
  ),
);

const ReportEvent = Schema.Struct({
  type: Schema.Literal("report"),
  ...recorded,
  kind: Schema.Literals(KINDS),
  area: Schema.optionalKey(Line),
  component: Line,
  summary: Line,
  expected: Text,
  actual: Line,
  workaround: Schema.optionalKey(Text),
  impact: Schema.Literals(IMPACTS),
  toolCallIds: ToolCallLinks,
});

const UserEvent = Schema.Struct({
  type: Schema.Literal("user"),
  ...stamp,
  session: Line,
  parentOrSelf: Schema.optionalKey(SessionId),
  owner: Owner,
  fingerprint: Line,
  model: Schema.optionalKey(Line),
  piVersion: Schema.optionalKey(Line),
  reason: Line,
  toolCallIds: ToolCallLinks,
});

const SignalEvent = Schema.Struct({
  type: Schema.Literal("signal"),
  ...recorded,
  tool: ToolName,
  error: Text,
  cause: Schema.optionalKey(Schema.Literal("parallel-batch")),
  toolCallId: Schema.optionalKey(ToolCallId),
});

const Count = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));

const ToolCounts = Schema.Struct({ calls: Count, failures: Count }).pipe(
  Schema.check(
    Schema.makeFilter(
      (counts: { calls: number; failures: number }) => counts.failures <= counts.calls,
    ),
  ),
);

const CallsEvent = Schema.Struct({
  type: Schema.Literal("calls"),
  ...stamp,
  session: Line,
  parentOrSelf: Schema.optionalKey(SessionId),
  model: Schema.optionalKey(Line),
  piVersion: Schema.optionalKey(Line),
  tools: Schema.Record(Schema.String, ToolCounts),
});

const SearchOutcomeEvent = Schema.Struct({
  type: Schema.Literal("search-outcome"),
  ...stamp,
  build: matching(/^[a-f0-9]{64}$/u),
  piVersion: matching(/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/u),
  failures: Count,
  successes: Count,
  unknown: Count,
  withOtherMaterial: Count,
}).pipe(
  Schema.check(Schema.makeFilter((row) => row.withOtherMaterial <= row.failures + row.successes)),
);

const ResolveEvent = Schema.Struct({
  type: Schema.Literal("resolve"),
  ...stamp,
  group: GroupId,
  commit: matching(/^[0-9a-f]{7,40}$/u),
  layer: Schema.Literals(LAYERS),
});

const DismissEvent = Schema.Struct({
  type: Schema.Literal("dismiss"),
  ...stamp,
  group: GroupId,
  reason: Line,
});

const ReopenEvent = Schema.Struct({
  type: Schema.Literal("reopen"),
  ...stamp,
  group: GroupId,
  reason: Line,
});

const BELONGS_TO = ["pi-core", "user-project", "outside-service"] as const;

const TRIAGE_OUTCOMES = [
  "pr-opened",
  "gates-failed",
  "recorded",
  "invalid-verdict",
  "dry-run",
] as const;

const MAX_FIX_FILES = 50;

const FixVerdict = Schema.Struct({
  decision: Schema.Literal("fix"),
  layer: Schema.Literals(LAYERS),
  summary: Line,
  files: Schema.Array(Line).pipe(
    Schema.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_FIX_FILES)),
  ),
});

const NotOursVerdict = Schema.Struct({
  decision: Schema.Literal("not-ours"),
  belongsTo: Schema.Literals(BELONGS_TO),
  reason: Line,
});

const DuplicateVerdict = Schema.Struct({ decision: Schema.Literal("duplicate"), of: GroupId });

const CannotReproduceVerdict = Schema.Struct({
  decision: Schema.Literal("cannot-reproduce"),
  tried: Line,
  missing: Line,
});

const UpstreamVerdict = Schema.Struct({
  decision: Schema.Literal("upstream"),
  package: Owner,
  title: Line,
  body: Line,
});

const RetiredNeedsHumanVerdict = Schema.Struct({
  decision: Schema.Literal("needs-human"),
  question: Line,
});

const VerdictOrRetired = Schema.Union([
  FixVerdict,
  NotOursVerdict,
  DuplicateVerdict,
  CannotReproduceVerdict,
  UpstreamVerdict,
  RetiredNeedsHumanVerdict,
]);

const Cost = Schema.Number.pipe(Schema.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)));

const TriageUsage = Schema.Struct({
  input: Count,
  output: Count,
  cacheRead: Count,
  cacheWrite: Count,
  totalTokens: Count,
  cost: Cost,
});

const TriageEvent = Schema.Struct({
  type: Schema.Literal("triage"),
  ...stamp,
  group: GroupId,
  verdict: Schema.optionalKey(VerdictOrRetired),
  promptVersion: matching(/^[0-9a-f]{16}$/u),
  ledgerDigest: matching(/^[0-9a-f]{64}$/u),
  model: Line,
  outcome: Schema.Literals(TRIAGE_OUTCOMES),
  extensions: Schema.Array(Line),
  trace: Line,
  pr: Schema.optionalKey(Line),
  usage: Schema.optionalKey(TriageUsage),
});

const LedgerEvent = Schema.Union([
  ReportEvent,
  UserEvent,
  SignalEvent,
  CallsEvent,
  SearchOutcomeEvent,
  ResolveEvent,
  DismissEvent,
  ReopenEvent,
  TriageEvent,
]);

export type LedgerEvent = typeof LedgerEvent.Type;

export type Report = typeof ReportEvent.Type;

export type UserReport = typeof UserEvent.Type;

export type Signal = typeof SignalEvent.Type;

export type Calls = typeof CallsEvent.Type;

export type Triage = typeof TriageEvent.Type;

export type RecordEvent = Report | UserReport | Signal;

export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type EventDraft = DistributiveOmit<Exclude<LedgerEvent, Triage>, "id" | "at">;

export type LedgerRead = { readonly events: ReadonlyArray<LedgerEvent>; readonly skipped: number };

export type Clock = { readonly now: () => Date; readonly id: () => string };

const systemClock: Clock = { now: () => new Date(), id: randomUUID };
const decodeEvent = Schema.decodeUnknownOption(LedgerEvent);

type DraftType = EventDraft["type"];
type Saved<Type extends DraftType> = Extract<LedgerEvent, { type: Type }>;

const decodeDraft: { [Type in DraftType]: (value: unknown) => Option.Option<Saved<Type>> } = {
  report: Schema.decodeUnknownOption(ReportEvent),
  user: Schema.decodeUnknownOption(UserEvent),
  signal: Schema.decodeUnknownOption(SignalEvent),
  calls: Schema.decodeUnknownOption(CallsEvent),
  "search-outcome": Schema.decodeUnknownOption(SearchOutcomeEvent),
  resolve: Schema.decodeUnknownOption(ResolveEvent),
  dismiss: Schema.decodeUnknownOption(DismissEvent),
  reopen: Schema.decodeUnknownOption(ReopenEvent),
};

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

export function recordableCallIds(ids: ReadonlyArray<string>): ReadonlyArray<string> {
  return [...new Set(ids.filter((id) => canRecordToolCallId(id)))].slice(-MAX_TOOL_CALL_LINKS);
}

function withRecordableLinks(draft: EventDraft): EventDraft {
  if (draft.type === "signal" && draft.toolCallId !== undefined) {
    const { toolCallId, ...rest } = draft;

    return canRecordToolCallId(toolCallId) ? draft : rest;
  }

  if ((draft.type === "report" || draft.type === "user") && draft.toolCallIds !== undefined) {
    const { toolCallIds, ...rest } = draft;
    const kept = recordableCallIds(toolCallIds);

    return kept.length === 0 ? rest : { ...rest, toolCallIds: kept };
  }

  return draft;
}

export function stampEvent<Type extends EventDraft["type"]>(
  draft: EventDraft & { readonly type: Type },
  clock: Clock = systemClock,
): Extract<LedgerEvent, { type: Type }> {
  const stamped = { ...withRecordableLinks(draft), id: clock.id(), at: clock.now().toISOString() };

  const cleaned = Object.fromEntries(
    Object.entries<LedgerField>(stamped).map(([key, value]) => [key, clean(value)]),
  );

  const event = Option.getOrUndefined(decodeDraft[draft.type](cleaned));

  if (event === undefined) {
    throw new TypeError(`Not a valid ${draft.type} event for the feedback ledger.`);
  }

  return event;
}

export async function writeEvent(file: string, event: LedgerEvent): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await appendRows(file, [JSON.stringify(event)]);
}

export async function appendEvent<Type extends EventDraft["type"]>(
  file: string,
  draft: EventDraft & { readonly type: Type },
  clock: Clock = systemClock,
): Promise<Extract<LedgerEvent, { type: Type }>> {
  const event = stampEvent<Type>(draft, clock);
  await writeEvent(file, event);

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

async function needsSeparator(handle: FileHandle, last: Buffer): Promise<boolean> {
  const { size } = await handle.stat();
  return needsSeparatorAt(handle, last, size);
}

async function needsSeparatorAt(
  handle: FileHandle,
  last: Buffer,
  size: number,
  attempt = 1,
): Promise<boolean> {
  await handle.chmod(0o600);

  if (size === 0) {
    return false;
  }

  const { bytesRead } = await handle.read(last, 0, 1, size - 1);

  if (bytesRead !== 1) {
    throw new Error("Could not read the last byte of the feedback ledger.");
  }

  if (last[0] === 0x0a) {
    return false;
  }

  if (attempt === READ_ATTEMPTS) {
    return true;
  }

  const { size: currentSize } = await handle.stat();
  return currentSize === size || needsSeparatorAt(handle, last, currentSize, attempt + 1);
}

async function writeChunks(
  handle: FileHandle,
  pending: ReadonlyArray<string>,
  last = Buffer.alloc(1),
  index = 0,
): Promise<void> {
  const chunk = pending[index];

  if (chunk === undefined) {
    return;
  }

  const bytes = Buffer.from((await needsSeparator(handle, last)) ? `\n${chunk}` : chunk);
  const { bytesWritten } = await handle.write(bytes);

  if (bytesWritten !== bytes.length) {
    throw new Error("The feedback ledger took only part of a write.");
  }

  await writeChunks(handle, pending, last, index + 1);
}

async function isLive(file: string, handle: FileHandle): Promise<boolean> {
  const [written, current] = await Promise.all([handle.stat(), pathIdentity(file)]);

  return current === identity(written);
}

async function appendOnce(
  file: string,
  pending: ReadonlyArray<string>,
  durable: boolean,
): Promise<boolean> {
  const handle = await open(file, "a+", 0o600);

  try {
    await writeChunks(handle, pending);

    if (durable) {
      await handle.sync();
    }

    return await isLive(file, handle);
  } finally {
    await handle.close();
  }
}

async function appendPending(
  file: string,
  pending: ReadonlyArray<string>,
  durable: boolean,
  attempt: number,
): Promise<void> {
  if (pending.length === 0 || (await appendOnce(file, pending, durable))) {
    return;
  }

  if (attempt === APPEND_ATTEMPTS) {
    throw new Error("The feedback ledger kept moving while rows were written to it.");
  }

  await appendPending(file, pending, durable, attempt + 1);
}

export async function appendRows(
  file: string,
  rows: ReadonlyArray<string>,
  durable = false,
): Promise<void> {
  await appendPending(file, chunks(rows), durable, 1);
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

function parseLedger(text: string): LedgerRead {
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

async function openLive(file: string): Promise<FileHandle | undefined> {
  try {
    return await open(file, "r");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return undefined;
    }

    throw error;
  }
}

function identity({ dev, ino }: { readonly dev: number; readonly ino: number }): string {
  return `${dev}:${ino}`;
}

async function pathIdentity(file: string): Promise<string | undefined> {
  try {
    return identity(await stat(file));
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return undefined;
    }

    throw error;
  }
}

async function stillLive(file: string, handle: FileHandle | undefined): Promise<boolean> {
  const held = handle === undefined ? undefined : await handle.stat();
  const expected = held === undefined ? undefined : identity(held);

  return (await pathIdentity(file)) === expected;
}

async function readHeld(file: string, handle: FileHandle | undefined, attempt: number) {
  const before = await stagedFiles(file);
  const staged = await readAll(before);
  const live = handle === undefined ? "" : await handle.readFile("utf8");
  const after = await stagedFiles(file);
  const late = await readAll(after.filter((path) => !before.includes(path)));
  const settled = attempt === READ_ATTEMPTS || (await stillLive(file, handle));

  return { texts: [...staged, live, ...late], settled };
}

async function readOnce(file: string, attempt: number) {
  const handle = await openLive(file);

  try {
    return await readHeld(file, handle, attempt);
  } finally {
    await handle?.close();
  }
}

async function readLedgerAt(file: string, attempt: number): Promise<LedgerRead> {
  const read = await readOnce(file, attempt);

  if (!read.settled) {
    return readLedgerAt(file, attempt + 1);
  }

  const { events, skipped } = parseLedger(read.texts.join("\n"));
  const seen = new Set<string>();

  return {
    events: events.filter((event) => !seen.has(event.id) && Boolean(seen.add(event.id))),
    skipped,
  };
}

export async function readLedger(file: string): Promise<LedgerRead> {
  return readLedgerAt(file, 1);
}
