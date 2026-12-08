import { randomUUID } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Option, Schema } from "effect";
import { errnoCode } from "../shared/errno.ts";
import { redact } from "./redact.ts";

export const FIELD_LIMIT = 2000;

const LOCK_WAIT_MS = 250;
const LOCK_RETRY_MS = 5;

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

const Score = Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 1 })));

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

const VerdictEvent = Schema.Struct({
  type: Schema.Literal("verdict"),
  ...stamp,
  fingerprint: Line,
  model: Line,
  harnessPath: Score,
  outsideService: Score,
});

const SameCauseEvent = Schema.Struct({
  type: Schema.Literal("same_cause"),
  ...stamp,
  owner: Owner,
  a: Line,
  b: Line,
  model: Line,
  sameCause: Score,
});

const OwnerEvent = Schema.Struct({
  type: Schema.Literal("owner"),
  ...stamp,
  fingerprint: Line,
  owner: Owner,
  model: Line,
  probability: Score,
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

const LedgerEvent = Schema.Union([
  ReportEvent,
  SignalEvent,
  VerdictEvent,
  SameCauseEvent,
  OwnerEvent,
  ResolveEvent,
  ReopenEvent,
]);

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

export function cleanLedgerText(text: string): string {
  const redacted = redact(text);

  return redacted.length > FIELD_LIMIT ? `${redacted.slice(0, FIELD_LIMIT - 1)}…` : redacted;
}

type FieldValue<Event extends LedgerEvent> = Event extends LedgerEvent ? Event[keyof Event] : never;

type LedgerField = FieldValue<LedgerEvent>;

function clean(value: LedgerField): LedgerField {
  return typeof value === "string" ? cleanLedgerText(value) : value;
}

async function lineSeparator(handle: FileHandle): Promise<string> {
  const { size } = await handle.stat();

  if (size === 0) {
    return "";
  }

  const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(1), position: size - 1 });

  return bytesRead > 0 && buffer[0] !== 0x0a ? "\n" : "";
}

async function loadLedgerLock() {
  try {
    const { tryLock } = await import("fs-native-extensions");
    return tryLock;
  } catch (error) {
    throw new Error("Could not load the feedback ledger lock; nothing was written.", {
      cause: error,
    });
  }
}

async function acquireLedgerLock(
  fd: number,
  tryLock: (fd: number) => boolean,
  deadline = performance.now() + LOCK_WAIT_MS,
): Promise<void> {
  if (performance.now() < deadline && tryLock(fd) && performance.now() < deadline) {
    return;
  }

  const remaining = deadline - performance.now();
  if (remaining <= 0) {
    throw new Error("The feedback ledger is busy; nothing was written.");
  }

  await delay(Math.min(LOCK_RETRY_MS, remaining));
  await acquireLedgerLock(fd, tryLock, deadline);
}

async function appendRow(file: string, event: LedgerEvent): Promise<void> {
  const tryLock = await loadLedgerLock();
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const handle = await open(file, "a+", 0o600);

  try {
    await acquireLedgerLock(handle.fd, tryLock);
    const separator = await lineSeparator(handle);
    await handle.appendFile(`${separator}${JSON.stringify(event)}\n`);
    await handle.chmod(0o600);
  } finally {
    await handle.close();
  }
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

  await appendRow(file, event);

  return event;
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

export async function readLedger(file: string): Promise<LedgerRead> {
  try {
    return parseLedger(await readFile(file, "utf8"));
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return { events: [], skipped: 0 };
    }

    throw error;
  }
}
