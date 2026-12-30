import { Schema, SchemaParser } from "effect";
import type { SchemaIssue } from "effect";
import { STRICT } from "../../contract.ts";

const time = Schema.Int;
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const alias = Schema.String.check(Schema.isPattern(/^a[1-9]\d*$/u));
const typeAlias = Schema.String.check(Schema.isPattern(/^type[1-9]\d*$/u));
const nullable = Schema.NullOr;
const optional = Schema.optionalKey;
const legacyResult = Schema.Literals([
  "background",
  "unknown",
  "error",
  "text",
  "completed",
  "running",
  "queued",
  "aborted",
  "stopped",
  "cancelled",
  "none",
  "refused",
]);
const eventBase = {
  t: time,
  ms: nullable(count),
  siblings: count,
  script: nullable(count),
  cut: Schema.Boolean,
  answer: legacyResult,
  agent: nullable(alias),
  callMs: optional(count),
};
const task = {
  ...eventBase,
  type: nullable(typeAlias),
  background: nullable(Schema.Boolean),
  model: Schema.Boolean,
  thinking: Schema.Boolean,
  maxTurns: nullable(count),
  inheritContext: nullable(Schema.Boolean),
  promptChars: nullable(count),
};
const event = Schema.Union([
  Schema.Struct({ ...task, op: Schema.Literal("spawn") }),
  Schema.Struct({ ...task, op: Schema.Literal("resume") }),
  Schema.Struct({
    ...eventBase,
    op: Schema.Literal("get"),
    wait: nullable(Schema.Boolean),
    timeout: nullable(Schema.Finite),
    verbose: nullable(Schema.Boolean),
  }),
  Schema.Struct({ ...eventBase, op: Schema.Literal("steer"), messageChars: nullable(count) }),
  Schema.Struct({
    ...eventBase,
    op: Schema.Literal("notify_parent"),
    messageChars: nullable(count),
  }),
  Schema.Struct({ ...eventBase, op: Schema.Literal("ask_parent"), messageChars: nullable(count) }),
  Schema.Struct({ ...eventBase, op: Schema.Literal("read_transcript") }),
]);
const run = Schema.Struct({
  agent: alias,
  start: time,
  ms: count,
  status: Schema.Literals(["completed", "error", "aborted", "stopped"]),
  toolUses: count,
  resultChars: count,
});
const notice = Schema.Struct({
  t: time,
  kind: Schema.Literals(["update", "notification"]),
  agent: nullable(alias),
});
const header = Schema.Struct({
  session: count,
  events: Schema.Array(Schema.Unknown),
  runs: Schema.Array(Schema.Unknown),
  notices: Schema.Array(Schema.Unknown),
  compactions: Schema.Array(Schema.Unknown),
  users: Schema.Array(Schema.Unknown),
});

export type HistoryEvent = typeof event.Type;
export type HistoryRun = typeof run.Type;

type Records = { malformed: number; incomplete: number };
const emptyRecords = (): Records => ({ malformed: 0, incomplete: 0 });
const decodeHeader = SchemaParser.decodeUnknownResult(Schema.fromJsonString(header), STRICT);
const decodeEvent = SchemaParser.decodeUnknownResult(event, STRICT);
const decodeRun = SchemaParser.decodeUnknownResult(run, STRICT);
const decodeNotice = SchemaParser.decodeUnknownResult(notice, STRICT);
const decodeTime = SchemaParser.decodeUnknownResult(time);

type Decode<A> = (
  value: unknown,
) => { _tag: "Success"; success: A } | { _tag: "Failure"; failure: SchemaIssue.Issue };

function missing(issue: SchemaIssue.Issue): boolean {
  if (issue._tag === "MissingKey") {
    return true;
  }
  if (issue._tag === "Pointer") {
    return missing(issue.issue);
  }
  return "issues" in issue && issue.issues.some(missing);
}

function countIssue(issue: SchemaIssue.Issue, stats: Records) {
  if (missing(issue)) {
    stats.incomplete += 1;
  } else {
    stats.malformed += 1;
  }
}

function pick<A>(values: ReadonlyArray<unknown>, decode: Decode<A>, stats: Records): Array<A> {
  const result: Array<A> = [];
  for (const value of values) {
    const decoded = decode(value);
    if (decoded._tag === "Success") {
      result.push(decoded.success);
    } else {
      countIssue(decoded.failure, stats);
    }
  }
  return result;
}

function session(value: typeof header.Type, events: Records, runs: Records, markers: Records) {
  const parsed = pick(value.events, decodeEvent, events);
  for (const item of parsed) {
    if (item.cut || item.agent === null || item.ms === null) {
      events.incomplete += 1;
    }
  }
  return {
    session: value.session,
    events: parsed,
    runs: pick(value.runs, decodeRun, runs),
    notices: pick(value.notices, decodeNotice, markers),
    compactions: pick(value.compactions, decodeTime, markers),
    users: pick(value.users, decodeTime, markers),
  };
}

export type History = ReturnType<typeof session>;

export function readHistory(jsonl: string) {
  const records = {
    sessions: emptyRecords(),
    events: emptyRecords(),
    runs: emptyRecords(),
    markers: emptyRecords(),
  };
  const sessions: Array<History> = [];
  const ids = new Set<number>();
  const lines = jsonl.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  for (const line of lines) {
    const decoded = decodeHeader(line);
    if (decoded._tag === "Failure") {
      countIssue(decoded.failure, records.sessions);
      continue;
    }
    if (ids.has(decoded.success.session)) {
      records.sessions.malformed += 1;
      continue;
    }
    ids.add(decoded.success.session);
    sessions.push(session(decoded.success, records.events, records.runs, records.markers));
  }
  return { sessions, records };
}
