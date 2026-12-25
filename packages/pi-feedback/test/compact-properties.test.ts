import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import type { Types } from "effect";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import type { Hit } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import { compactLedger } from "../compact.ts";
import type { CompactResult } from "../compact.ts";
import { groupId, signalFingerprint } from "../fingerprint.ts";
import { ledgerPath, readLedger } from "../ledger.ts";
import type { LedgerEvent, RecordEvent, Report, Signal, Triage, UserReport } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import type { Group } from "../queue.ts";
import { selectCandidate, sessionCreatedAt } from "../triage-select.ts";
import type { Candidate } from "../triage-select.ts";
import { isExcluded } from "../verdict.ts";
import { report, signal, v7Session } from "./events.ts";

const LATER = new Date("2027-01-01T00:00:00.000Z");
const DAY = 86_400_000;
const DROP_AFTER_DAYS = 30;
const SESSIONS = ["a", "b", "c", v7Session(LATER.getTime() - 60 * DAY, 4)] as const;
const OWNERS = ["pi-claude", "pi-skills", "unattributed", "outside-pkg"] as const;
const CALL_IDS = ["call-1", "call-2"] as const;
const LATE_CALL_IDS = ["late-1", "late-2"] as const;
const OWNER_DIRS = [undefined, "/X", "/Y"] as const;
const FAILURES = [
  { tool: "read", error: "ENOENT: no such file" },
  { tool: "webfetch", error: "Request failed (404 Not Found)." },
  { tool: "bash", error: "Command exited with code 1" },
  { tool: "read", error: `ENOENT ${"x".repeat(1900)}\n\nCommand exited with code 1` },
  {
    tool: "webfetch",
    error: `${"x".repeat(500)}\nRequest failed (404 Not Found).\n${"y".repeat(500)}`,
  },
  { tool: "bash", error: `${"x".repeat(500)}\nCommand exited with code 1${"0".repeat(300)}` },
  { tool: "read", error: `${" ".repeat(700)}ENOENT: no such file` },
] as const;
const REPORT_FINGERPRINT = "pi-claude/workaround";
const USER_FINGERPRINT = "user/it broke";
const GROUPS = [
  ...OWNERS.flatMap((owner) =>
    FAILURES.map((failure) => groupId(owner, signalFingerprint(failure.tool, failure.error))),
  ),
  ...OWNERS.map((owner) => groupId(owner, REPORT_FINGERPRINT)),
  groupId("unattributed", USER_FINGERPRINT),
];
const KINDS = [
  "signal",
  "signal",
  "signal",
  "report",
  "user",
  "calls",
  "resolve",
  "dismiss",
  "reopen",
  "triage",
] as const;
const OUTCOMES = ["recorded", "pr-opened", "gates-failed"] as const satisfies ReadonlyArray<
  Triage["outcome"]
>;

const choiceCases = [
  "suppressed",
  "selected",
  "old excluded row starts a session",
  "dropped old excluded row started a UUIDv7 session",
] as const;
const queueCases = [
  "rows removed",
  "rows shortened",
  "owner dir",
  "resolved",
  "guard keeps a long row",
  "resolve follows only old excluded rows",
  "report links an old excluded signal",
] as const;
const PLANTS = ["none", "suppression", "resolve", "linked"] as const;
const PLANTED_CALL = "planted-call";

type Call = { readonly session: string; readonly toolCallId: string };

type Row = {
  readonly tc: TestCase;
  readonly n: number;
  readonly at: string;
  readonly callIds: ReadonlyArray<string>;
  readonly linkable: ReadonlyArray<Call>;
  readonly seen: ReadonlyArray<string>;
  readonly spread: number;
};

function failuresFor(spread: number): ReadonlyArray<(typeof FAILURES)[number]> {
  return FAILURES.slice(0, spread * 2);
}

function idOf(n: number): string {
  return signal({ n, session: "a" }).id;
}

function drawSignal({ tc, n, at, callIds, spread }: Row): Signal {
  const owner = tc.draw(sampledFrom(OWNERS.slice(0, spread)), "owner");
  const failure = tc.draw(sampledFrom(failuresFor(spread)), "failure");
  const session = tc.draw(sampledFrom([...SESSIONS]), "session");
  const batch = tc.draw(booleans(), "parallel batch");
  const piPath = owner === "unattributed" && tc.draw(booleans(), "pi path");
  const ownerDir = tc.draw(sampledFrom([...OWNER_DIRS]), "owner dir");
  const toolCallId = tc.draw(sampledFrom([undefined, ...callIds]), "tool call id");
  const event: Types.Mutable<Signal> = {
    ...signal({
      n,
      session,
      owner,
      tool: failure.tool,
      error: failure.error,
      fingerprint: signalFingerprint(failure.tool, failure.error),
    }),
    at,
  };

  if (batch) {
    event.cause = "parallel-batch";
  }

  if (piPath) {
    event.evidence = "pi-path";
    event.pathExisted = true;
  }

  if (ownerDir !== undefined) {
    event.ownerDir = ownerDir;
  }

  if (toolCallId !== undefined) {
    event.toolCallId = toolCallId;
  }

  return event;
}

function withLinks<T extends Report | UserReport>({ tc, callIds, linkable }: Row, event: T): T {
  if (linkable.length > 0 && tc.draw(booleans(), "link an earlier signal")) {
    const call = tc.draw(sampledFrom([...linkable]), "earlier signal");

    return { ...event, session: call.session, toolCallIds: [call.toolCallId] };
  }

  const link = tc.draw(sampledFrom([undefined, ...callIds]), "linked call");

  return link === undefined ? event : { ...event, toolCallIds: [link] };
}

function drawRecordLike(row: Row, kind: "report" | "user" | "calls"): LedgerEvent {
  const { tc, n, at } = row;
  const session = tc.draw(sampledFrom([...SESSIONS]), "session");

  if (kind === "report") {
    const owner = tc.draw(sampledFrom(OWNERS.slice(0, row.spread)), "owner");
    const ownerDir = tc.draw(sampledFrom([...OWNER_DIRS]), "owner dir");

    const event: Types.Mutable<Report> = {
      ...report({ n, session, owner, fingerprint: REPORT_FINGERPRINT }),
      at,
    };

    if (ownerDir !== undefined) {
      event.ownerDir = ownerDir;
    }

    return withLinks(row, event);
  }

  if (kind === "user") {
    return withLinks(row, {
      type: "user",
      id: idOf(n),
      at,
      session,
      owner: "unattributed",
      fingerprint: USER_FINGERPRINT,
      reason: "it broke",
    });
  }

  const calls = tc.draw(integers({ minValue: 0, maxValue: 4 }), "calls");
  const failures = tc.draw(integers({ minValue: 0, maxValue: calls }), "failures");

  return { type: "calls", id: idOf(n), at, session, tools: { read: { calls, failures } } };
}

function drawGroupRow(
  { tc, n, at, seen }: Row,
  kind: "resolve" | "dismiss" | "reopen" | "triage",
): LedgerEvent {
  const group = tc.draw(
    sampledFrom(seen.length > 0 && tc.draw(booleans(), "recorded group") ? [...seen] : GROUPS),
    "group",
  );

  if (kind === "resolve") {
    return { type: "resolve", id: idOf(n), at, group, commit: "abc1234", layer: "test" };
  }

  if (kind === "dismiss") {
    return { type: "dismiss", id: idOf(n), at, group, reason: "Not a bug" };
  }

  if (kind === "reopen") {
    return { type: "reopen", id: idOf(n), at, group, reason: "Seen again" };
  }

  return {
    type: "triage",
    id: idOf(n),
    at,
    group,
    verdict: { decision: "cannot-reproduce", tried: "ran the tests", missing: "the restart" },
    promptVersion: "0123456789abcdef",
    ledgerDigest: "a".repeat(64),
    model: "claude/claude-opus",
    outcome: tc.draw(sampledFrom([...OUTCOMES]), "outcome"),
    extensions: [],
    trace: "/trace",
  };
}

function drawRow(row: Row): LedgerEvent {
  const kind = row.tc.draw(sampledFrom([...KINDS]), "kind");

  if (kind === "signal") {
    return drawSignal(row);
  }

  if (kind === "report" || kind === "user" || kind === "calls") {
    return drawRecordLike(row, kind);
  }

  return drawGroupRow(row, kind);
}

function drawRows(
  tc: TestCase,
  prior: ReadonlyArray<LedgerEvent>,
  after: Date | undefined,
  spread: number,
): Array<LedgerEvent> {
  const count = tc.draw(integers({ minValue: 0, maxValue: after === undefined ? 14 : 5 }), "rows");
  const rows: Array<LedgerEvent> = [];
  const callIds = after === undefined ? CALL_IDS : LATE_CALL_IDS;

  for (let index = 0; index < count; index += 1) {
    const n = (after === undefined ? 1 : 100) + index;
    const age =
      after === undefined ? tc.draw(integers({ minValue: 0, maxValue: 45 }), "age in days") : 0;
    const start = after?.getTime() ?? LATER.getTime() - age * DAY;
    const seen = [
      ...new Set(
        [...prior, ...rows].flatMap((event) =>
          isRecord(event) ? [groupId(event.owner, event.fingerprint)] : [],
        ),
      ),
    ];
    const linkable = (after === undefined ? [...prior, ...rows] : rows).flatMap((event) =>
      event.type === "signal" && event.toolCallId !== undefined
        ? [{ session: event.session, toolCallId: event.toolCallId }]
        : [],
    );
    const at = new Date(start + n).toISOString();
    rows.push(drawRow({ tc, n, at, callIds, linkable, seen, spread }));
  }

  return rows;
}

function dayAt(age: number, n: number): string {
  return new Date(LATER.getTime() - age * DAY + n).toISOString();
}

type PlantedAges = {
  readonly lateExcluded: boolean;
  readonly first: number;
  readonly newer: number;
  readonly verdict: number;
  readonly before: number;
  readonly after: number;
};

function drawPlantedAges(tc: TestCase): PlantedAges {
  const lateExcluded = tc.draw(booleans(), "later row is an old excluded one after a calls row");
  const first = tc.draw(integers({ minValue: DROP_AFTER_DAYS + 1, maxValue: 45 }), "first age");
  const newer = tc.draw(integers({ minValue: 0, maxValue: first - 1 }), "newer excluded age");
  const verdict = tc.draw(
    integers({ minValue: lateExcluded ? DROP_AFTER_DAYS + 2 : 1, maxValue: 44 }),
    "verdict age",
  );
  const before = tc.draw(integers({ minValue: verdict, maxValue: 45 }), "counted age");
  const after = tc.draw(
    integers({ minValue: lateExcluded ? DROP_AFTER_DAYS + 1 : 0, maxValue: verdict - 1 }),
    "later age",
  );

  return { lateExcluded, first, newer, verdict, before, after };
}

type PlantedRow = (n: number, session: string, age: number) => Signal;

function plantedVerdict(tc: TestCase, group: string, age: number): LedgerEvent {
  return {
    type: "triage",
    id: idOf(94),
    at: dayAt(age, 94),
    group,
    verdict: { decision: "cannot-reproduce", tried: "ran the tests", missing: "the restart" },
    promptVersion: "0123456789abcdef",
    ledgerDigest: "a".repeat(64),
    model: "claude/claude-opus",
    outcome: tc.draw(sampledFrom(["recorded", "pr-opened"] as const), "planted outcome"),
    extensions: [],
    trace: "/trace",
  };
}

function createdWith(later: string, v7: boolean, firstAt: string): string {
  return v7 ? v7Session(Date.parse(firstAt), 5) : later;
}

function plantedLater(
  tc: TestCase,
  ages: PlantedAges,
  later: { readonly session: string; readonly v7: boolean },
  rows: { readonly excluded: PlantedRow; readonly counted: PlantedRow },
): Array<LedgerEvent> {
  if (!ages.lateExcluded) {
    const session = createdWith(later.session, later.v7, dayAt(ages.after, 95));

    return [rows.counted(95, session, ages.after)];
  }

  const callsAge = tc.draw(
    integers({ minValue: ages.after, maxValue: ages.verdict - 1 }),
    "calls age",
  );
  const callsAt = dayAt(callsAge, 96);
  const excludedAt = dayAt(ages.after, 95);
  const session = createdWith(later.session, later.v7, callsAt < excludedAt ? callsAt : excludedAt);

  return [
    {
      type: "calls",
      id: idOf(96),
      at: callsAt,
      session,
      tools: { read: { calls: 1, failures: 1 } },
    },
    rows.excluded(95, session, ages.after),
  ];
}

type PlantedGroup = {
  readonly group: string;
  readonly excluded: PlantedRow;
  readonly counted: PlantedRow;
};

function drawPlantedGroup(tc: TestCase, spread: number): PlantedGroup {
  const owner = tc.draw(sampledFrom(OWNERS.slice(0, spread)), "planted owner");
  const failure = tc.draw(sampledFrom(failuresFor(spread)), "planted failure");
  const fields = {
    owner,
    tool: failure.tool,
    error: failure.error,
    fingerprint: signalFingerprint(failure.tool, failure.error),
  };

  return {
    group: groupId(owner, fields.fingerprint),
    excluded: (n, session, age) => ({
      ...signal({ n, session, ...fields, cause: "parallel-batch" }),
      at: dayAt(age, n),
    }),
    counted: (n, session, age) => ({ ...signal({ n, session, ...fields }), at: dayAt(age, n) }),
  };
}

function callsRow(n: number, session: string, age: number): LedgerEvent {
  return {
    type: "calls",
    id: idOf(n),
    at: dayAt(age, n),
    session,
    tools: { read: { calls: 1, failures: 1 } },
  };
}

type OldAges = { readonly calls: number; readonly old: number; readonly after: number };

function drawOldAges(tc: TestCase, label: string): OldAges {
  const calls = tc.draw(
    integers({ minValue: DROP_AFTER_DAYS + 2, maxValue: 45 }),
    `${label} calls age`,
  );
  const old = tc.draw(
    integers({ minValue: DROP_AFTER_DAYS + 1, maxValue: calls }),
    `${label} old age`,
  );
  const after = tc.draw(integers({ minValue: 0, maxValue: old }), `${label} later age`);

  return { calls, old, after };
}

function plantedSessions(tc: TestCase): readonly [string, string] {
  return [
    tc.draw(sampledFrom(["p", ...SESSIONS]), "planted old session"),
    tc.draw(sampledFrom(["q", ...SESSIONS]), "planted later session"),
  ];
}

function plantedResolve(tc: TestCase, spread: number): Array<LedgerEvent> {
  const { group, excluded } = drawPlantedGroup(tc, spread);
  const [old, later] = plantedSessions(tc);
  const ages = drawOldAges(tc, "resolve");
  const resolveAge = tc.draw(integers({ minValue: ages.after, maxValue: ages.old }), "resolve age");

  return [
    callsRow(80, old, ages.calls),
    excluded(81, old, ages.old),
    {
      type: "resolve",
      id: idOf(82),
      at: dayAt(resolveAge, 82),
      group,
      commit: "abc1234",
      layer: "test",
    },
    excluded(83, later, ages.after),
  ];
}

function plantedLinked(tc: TestCase, spread: number): Array<LedgerEvent> {
  const { excluded } = drawPlantedGroup(tc, spread);
  const [old, later] = plantedSessions(tc);
  const ages = drawOldAges(tc, "linked");
  const reportAge = tc.draw(integers({ minValue: 0, maxValue: ages.old }), "linking report age");
  const linking: Report | UserReport = tc.draw(booleans(), "linking report is a user report")
    ? {
        type: "user",
        id: idOf(87),
        at: dayAt(reportAge, 87),
        session: old,
        owner: "unattributed",
        fingerprint: USER_FINGERPRINT,
        reason: "it broke",
      }
    : {
        ...report({ n: 87, session: old, fingerprint: REPORT_FINGERPRINT }),
        at: dayAt(reportAge, 87),
      };

  return [
    callsRow(84, old, ages.calls),
    { ...excluded(85, old, ages.old), toolCallId: PLANTED_CALL },
    excluded(86, later, ages.after),
    { ...linking, toolCallIds: [PLANTED_CALL] },
  ];
}

function drawPlanted(tc: TestCase, spread: number): Array<LedgerEvent> {
  const plant = tc.draw(sampledFrom([...PLANTS]), "plant");

  if (plant === "none") {
    return [];
  }

  if (plant === "resolve") {
    return plantedResolve(tc, spread);
  }

  return plant === "linked" ? plantedLinked(tc, spread) : plantedSuppression(tc, spread);
}

function plantedSuppression(tc: TestCase, spread: number): Array<LedgerEvent> {
  const owner = tc.draw(sampledFrom(OWNERS.slice(0, spread)), "planted owner");
  const failure = tc.draw(sampledFrom(failuresFor(spread)), "planted failure");
  const [first = "a", other = "a", verdictSession = "a", laterSession = "a"] = [1, 2, 3, 4].map(
    (index) => tc.draw(sampledFrom([...SESSIONS]), `planted session ${String(index)}`),
  );
  const ages = drawPlantedAges(tc);
  const fields = {
    owner,
    tool: failure.tool,
    error: failure.error,
    fingerprint: signalFingerprint(failure.tool, failure.error),
  };
  const excluded: PlantedRow = (n, session, age) => ({
    ...signal({ n, session, ...fields, cause: "parallel-batch" }),
    at: dayAt(age, n),
  });
  const counted: PlantedRow = (n, session, age) => ({
    ...signal({ n, session, ...fields }),
    at: dayAt(age, n),
  });
  const verdict = plantedVerdict(tc, groupId(owner, fields.fingerprint), ages.verdict);
  const isNew = tc.draw(booleans(), "later session is new");
  const later = {
    session: isNew ? "e" : laterSession,
    v7: isNew && tc.draw(booleans(), "new later session has a UUIDv7 ID"),
  };

  return [
    excluded(90, first, ages.first),
    excluded(91, other, ages.newer),
    counted(92, verdictSession, ages.before),
    counted(93, other, ages.before),
    verdict,
    ...plantedLater(tc, ages, later, { excluded, counted }),
  ];
}

type Compacted = {
  readonly before: ReadonlyArray<LedgerEvent>;
  readonly unlinked: ReadonlyArray<LedgerEvent>;
  readonly after: ReadonlyArray<LedgerEvent>;
  readonly suffix: ReadonlyArray<LedgerEvent>;
  readonly result: CompactResult;
};

function withoutDroppedLinks(
  before: ReadonlyArray<LedgerEvent>,
  after: ReadonlyArray<LedgerEvent>,
): ReadonlyArray<LedgerEvent> {
  const kept = new Set(after.map((event) => event.id));

  return before.map((event) => {
    if (kept.has(event.id)) {
      return event;
    }

    assert.ok(event.type === "signal" && isOldExcluded(event), "drops only old excluded signals");
    const { toolCallId: _toolCallId, ...rest } = event;

    return rest;
  });
}

async function compactDrawn(tc: TestCase, file: string): Promise<Compacted> {
  const spread = tc.draw(integers({ minValue: 1, maxValue: OWNERS.length }), "spread");
  const rows = [...drawPlanted(tc, spread), ...drawRows(tc, [], undefined, spread)];
  const suffix = drawRows(tc, rows, new Date(LATER.getTime() + DAY), spread);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  const before = await readLedger(file);
  const result = await compactLedger(file, LATER, true);
  const after = await readLedger(file);
  assert.equal(after.skipped, 0);
  tc.note(`compacted: ${JSON.stringify(result)}`);

  return {
    before: before.events,
    unlinked: withoutDroppedLinks(before.events, after.events),
    after: after.events,
    suffix,
    result,
  };
}

function isRecord(event: LedgerEvent): event is RecordEvent {
  return event.type === "signal" || event.type === "report" || event.type === "user";
}

function oldExcludedStarts(events: ReadonlyArray<LedgerEvent>): ReadonlyArray<Signal> {
  const first = new Map<string, LedgerEvent>();

  for (const event of events) {
    if (
      (isRecord(event) || event.type === "calls") &&
      event.at < (first.get(event.session)?.at ?? "~")
    ) {
      first.set(event.session, event);
    }
  }

  return [...first.values()].flatMap((event) =>
    event.type === "signal" &&
    isExcluded(event) &&
    LATER.getTime() - Date.parse(event.at) > DROP_AFTER_DAYS * DAY
      ? [event]
      : [],
  );
}

const SHORTEN_AFTER_DAYS = 7;
const SHORT_ERROR = 600;

function ageOver(event: LedgerEvent, days: number): boolean {
  return LATER.getTime() - Date.parse(event.at) > days * DAY;
}

function isOldExcluded(event: LedgerEvent): boolean {
  return event.type === "signal" && isExcluded(event) && ageOver(event, DROP_AFTER_DAYS);
}

function keepsLongRow(after: ReadonlyArray<LedgerEvent>): boolean {
  return after.some(
    (event) =>
      event.type === "signal" &&
      event.error.length > SHORT_ERROR &&
      ageOver(event, SHORTEN_AFTER_DAYS),
  );
}

function resolveAfterOnlyOldExcluded(events: ReadonlyArray<LedgerEvent>): boolean {
  return events.some((resolve) => {
    if (resolve.type !== "resolve") {
      return false;
    }

    const earlierRecords = events.filter(
      (event) =>
        isRecord(event) &&
        groupId(event.owner, event.fingerprint) === resolve.group &&
        event.at < resolve.at,
    );

    return earlierRecords.length > 0 && earlierRecords.every((event) => isOldExcluded(event));
  });
}

function linksOldExcluded(events: ReadonlyArray<LedgerEvent>): boolean {
  const linked = new Set(
    events.flatMap((event) =>
      event.type === "report" || event.type === "user"
        ? (event.toolCallIds ?? []).map((id) => `${event.session}\n${id}`)
        : [],
    ),
  );

  return events.some(
    (event) =>
      event.type === "signal" &&
      isOldExcluded(event) &&
      event.toolCallId !== undefined &&
      linked.has(`${event.session}\n${event.toolCallId}`) &&
      events.some(
        (other) =>
          (isRecord(other) || other.type === "calls") &&
          other.session === event.session &&
          other.at < event.at,
      ),
  );
}

function hitQueue(
  hit: Hit<(typeof queueCases)[number]>,
  { before, after }: Pick<Compacted, "before" | "after">,
): void {
  if (keepsLongRow(after)) {
    hit("guard keeps a long row");
  }

  if (resolveAfterOnlyOldExcluded(before)) {
    hit("resolve follows only old excluded rows");
  }

  if (linksOldExcluded(before)) {
    hit("report links an old excluded signal");
  }
}

function pick(candidate: Candidate | undefined) {
  return candidate === undefined ? null : { id: candidate.group.id, why: candidate.why };
}

function choices(events: ReadonlyArray<LedgerEvent>, ids: ReadonlyArray<string>) {
  return {
    top: pick(selectCandidate(events)),
    each: ids.map((id) => [id, pick(selectCandidate(events, id))] as const),
  };
}

function withoutExcluded(groups: ReadonlyArray<Group>) {
  return groups.map(({ excluded: _excluded, ...rest }) => rest);
}

async function withLedger<T>(check: (file: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "feedback-compact-property-"));

  try {
    return await check(ledgerPath(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function checkChoice(tc: TestCase, hit: Hit<(typeof choiceCases)[number]>): Promise<void> {
  const { before, unlinked, after, suffix } = await withLedger(async (file) =>
    compactDrawn(tc, file),
  );
  const ids = deriveGroups([...unlinked, ...suffix]).map((group) => group.id);
  const expected = choices([...unlinked, ...suffix], ids);
  assert.deepEqual(choices([...after, ...suffix], ids), expected);

  if (expected.top !== null) {
    hit("selected");
  }

  const ready = new Set(
    deriveGroups([...unlinked, ...suffix]).flatMap((group) => (group.ready ? [group.id] : [])),
  );

  if (expected.each.some(([id, chosen]) => ready.has(id) && chosen === null)) {
    hit("suppressed");
  }

  const starts = oldExcludedStarts(before);

  if (starts.some((event) => sessionCreatedAt(event.session) === undefined)) {
    hit("old excluded row starts a session");
  }

  const kept = new Set(after.map((event) => event.id));

  if (
    starts.some((event) => sessionCreatedAt(event.session) !== undefined && !kept.has(event.id))
  ) {
    hit("dropped old excluded row started a UUIDv7 session");
  }
}

async function checkQueue(tc: TestCase, hit: Hit<(typeof queueCases)[number]>): Promise<void> {
  const { before, unlinked, after, suffix, result } = await withLedger(async (file) =>
    compactDrawn(tc, file),
  );
  const expected = withoutExcluded(deriveGroups([...unlinked, ...suffix]));
  assert.deepEqual(withoutExcluded(deriveGroups([...after, ...suffix])), expected);

  if (result.removed > 0) {
    hit("rows removed");
  }

  if (result.shortened > 0) {
    hit("rows shortened");
  }

  if (expected.some((group) => group.ownerDir !== null)) {
    hit("owner dir");
  }

  if (expected.some((group) => group.status !== "open")) {
    hit("resolved");
  }

  hitQueue(hit, { before, after });
}

describe("ledger compaction properties", () => {
  test(
    "changes the review candidate or suppression only by ending links to dropped rows, before or after later rows",
    async () => reachRun(propertySettings(500), choiceCases, checkChoice),
    propertyTimeout(60_000, 500),
  );

  test(
    "changes only excluded counts and links to dropped rows, before or after later rows",
    async () => reachRun(propertySettings(500), queueCases, checkQueue),
    propertyTimeout(60_000, 500),
  );
});
