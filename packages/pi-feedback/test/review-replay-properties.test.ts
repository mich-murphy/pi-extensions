import { arrays, booleans, integers, record, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import { propertySettings } from "../../../test-support/hegel-settings.ts";
import type { LedgerEvent } from "../ledger.ts";
import { groupRecords } from "../queue.ts";
import {
  G,
  dismiss,
  excluded,
  reopen,
  report,
  resolve,
  rowAt,
  rowId,
  signal,
  user,
} from "./support/index.ts";

const RIVAL = "131aff05b96e";
const MODEL = "c100b8e4222f";
const HUMAN = "b9d817c5f6a3";
const recurrence = ["counted", "excluded", "reopen"] as const;
const controls = ["resolve", "dismiss"] as const;
type Action = (typeof recurrence)[number] | (typeof controls)[number];
type Entry = { action: Action; session: string; tick: number; index: number };

const replayRows = {
  counted: (id: number, at: string, session: string) => signal(id, session, { at }),
  excluded: (id: number, at: string, session: string) =>
    excluded(id, session, { at, tool: "read", cause: "parallel-batch" }),
  reopen: (id: number, at: string) => reopen(id, G, { at }),
  resolve: (id: number, at: string) => resolve(id, G, { at }),
  dismiss: (id: number, at: string) => dismiss(id, G, { at }),
};

function replayStatus(close: Action | "model" | "user" | undefined, reopened: boolean) {
  if (close === undefined) {
    return "open";
  }
  if (reopened) {
    return "reopened";
  }
  return close === "resolve" ? "resolved" : "dismissed";
}

function assertPrefix(entries: ReadonlyArray<Entry>) {
  const evidence = entries.filter(({ action }) => action === "counted" || action === "excluded");
  const first = evidence[0]?.tick ?? Infinity;
  const lastClose = entries.findLast(
    ({ action, tick }) => tick >= first && (action === "resolve" || action === "dismiss"),
  );
  const boundary = lastClose?.tick ?? first;
  const live = evidence.filter(({ tick }) => tick >= boundary);
  const counted = live.filter(({ action }) => action === "counted");
  const manual = entries.some(
    ({ index, action, tick }) =>
      action === "reopen" && tick >= first && index > (lastClose?.index ?? Infinity),
  );
  const status = replayStatus(lastClose?.action, manual || counted.length > 0);
  const sessions = new Set(counted.map(({ session }) => session)).size;
  const time = rowAt(boundary === Infinity ? 0 : boundary);
  const last = counted.at(-1)?.tick ?? lastClose?.tick;
  const expected =
    evidence.length === 0
      ? []
      : [
          {
            group: {
              id: G,
              status,
              records: counted.length,
              sessions,
              excluded: live.length - counted.length,
              ready: sessions >= 2,
              rank: sessions * counted.length,
              lastAt: last === undefined ? "" : rowAt(last),
              resolution:
                lastClose?.action === "resolve"
                  ? { at: time, commit: "abc1234", layer: "architecture" }
                  : undefined,
              dismissal:
                lastClose?.action === "dismiss" ? { at: time, reason: "Not a bug" } : undefined,
            },
            live: live.map(({ index }) => ({ id: rowId(index) })),
            all: evidence.map(({ index }) => ({ id: rowId(index) })),
          },
        ];
  const spectator = signal(100, "spectator", { owner: "pi-skills", fingerprint: "read: EACCES" });
  const rows = entries.map(({ action, index, tick, session }) =>
    replayRows[action](index, rowAt(tick), session),
  );
  for (const order of [rows, rows.toReversed()]) {
    const groups = groupRecords([spectator, ...order, spectator, ...order]);
    expect(groups.filter(({ group }) => group.id !== RIVAL)).toMatchObject(expected);
    expect(groups.find(({ group }) => group.id === RIVAL)).toMatchObject({
      group: {
        status: "open",
        records: 1,
        excluded: 0,
        sessions: 1,
        rank: 1,
        ready: false,
        lastAt: rowAt(100),
      },
      live: [spectator],
      all: [spectator],
    });
  }
}

const actionKind = sampledFrom([...recurrence, ...controls, "model", "user"] as const);
const generatedRow = record({
  kind: actionKind,
  target: booleans(),
  session: sampledFrom(["a", "b"]),
  requested: arrays(integers({ minValue: 1, maxValue: 4 }), { maxSize: 3 }),
  blocked: booleans(),
});

type Generated = {
  kind: Action | "model" | "user";
  target: boolean;
  session: string;
  requested: ReadonlyArray<number>;
  blocked: boolean;
};
type LinkedEntry = Generated & { index: number; tick: number; group: string; call: number };

const isSignal = ({ kind }: LinkedEntry) => kind === "counted" || kind === "excluded";
const isReport = ({ kind }: LinkedEntry) => kind === "model" || kind === "user";
const isClose = ({ kind }: LinkedEntry) => kind === "resolve" || kind === "dismiss";

function entriesFor(drawn: ReadonlyArray<Generated>, span: number): ReadonlyArray<LinkedEntry> {
  return drawn.map((row, offset) => ({
    ...row,
    index: offset + 1,
    tick: Math.floor(offset / span),
    group: row.target ? RIVAL : G,
    call: (offset % 3) + 1,
  }));
}

function toRow(entry: LinkedEntry): LedgerEvent {
  const { index, tick, group, session, kind, call, requested, blocked, target } = entry;
  const at = rowAt(tick);
  if (kind === "model" || kind === "user") {
    const toolCallIds = requested.map((n) => `call-${n}`);
    return kind === "model"
      ? report(index, session, { at, toolCallIds, impact: blocked ? "blocked" : "slowed" })
      : user(index, session, { at, toolCallIds });
  }
  if (kind === "resolve" || kind === "dismiss" || kind === "reopen") {
    return { ...replayRows[kind](index, at), group };
  }
  const owner = target ? "pi-skills" : "pi-claude";
  const fingerprint = target ? "read: EACCES" : "read: ENOENT";
  const emitted = replayRows[kind](index, at, session);
  return { ...emitted, owner, fingerprint, toolCallId: `call-${call}` };
}

function matchingEvidence(source: LinkedEntry, rows: ReadonlyArray<LinkedEntry>) {
  return rows.filter(
    (row) =>
      isSignal(row) &&
      row.session === source.session &&
      row.tick <= source.tick &&
      source.requested.includes(row.call),
  );
}

function lastGroupClose(
  evidence: ReadonlyArray<LinkedEntry>,
  rows: ReadonlyArray<LinkedEntry>,
  id: string,
) {
  return rows.findLast(
    (row) => isClose(row) && row.group === id && row.tick >= (evidence[0]?.tick ?? Infinity),
  );
}

const ids = (rows: ReadonlyArray<LinkedEntry>) => rows.map(({ index }) => rowId(index));
const prefixTick = (timing: "tied" | "distinct", index: number) =>
  timing === "tied" ? 1 : index + 1;

function expectations(entries: ReadonlyArray<LinkedEntry>) {
  const saved = entries.filter((row) => isReport(row));
  const attachments = saved.map((row) => ({
    row,
    targets: new Set(matchingEvidence(row, entries).map(({ group }) => group)),
  }));
  const expected = [G, RIVAL, MODEL, HUMAN].flatMap((id) => {
    const all =
      id === G || id === RIVAL
        ? entries.filter((row) => isSignal(row) && row.group === id)
        : attachments.flatMap(({ row, targets }) =>
            targets.size === 0 && (row.kind === "model" ? MODEL : HUMAN) === id ? [row] : [],
          );
    if (all.length === 0) {
      return [];
    }
    const last = lastGroupClose(all, entries, id);
    const boundary = last?.tick ?? -1;
    const live = all.filter(({ tick }) => tick >= boundary);
    const included = live.filter(({ kind }) => kind !== "excluded");
    const linked = attachments.flatMap(({ row, targets }) =>
      targets.has(id) && row.tick >= boundary ? [row] : [],
    );
    const open =
      last === undefined ||
      included.length > 0 ||
      linked.length > 0 ||
      entries.some(
        ({ kind, index, group }) => kind === "reopen" && group === id && index > last.index,
      );
    const status = replayStatus(last?.kind, open);
    const blocked = [...linked, ...included].some(
      ({ kind, blocked: impact }) => kind === "model" && impact,
    );
    const sessions = new Set(included.map(({ session }) => session)).size;
    return [
      {
        id,
        status,
        blocked,
        sessions,
        records: included.length,
        excluded: live.length - included.length,
        rank: included.length * sessions * (blocked ? 2 : 1),
        ready: id !== HUMAN && sessions >= 2,
        linkedReports: ids(linked.filter(({ kind }) => kind === "model")),
        userReports: ids([...included, ...linked].filter(({ kind }) => kind === "user")),
        all: ids(all),
        live: ids(live),
      },
    ];
  });
  return { attachments, expected };
}

const LINK_REACH = [
  "two groups",
  "model link",
  "user link",
  "reopens",
  "same time as close",
  "cleared later",
  "no attachment",
] as const;
type LinkReach = (typeof LINK_REACH)[number];

type Attachments = ReturnType<typeof expectations>["attachments"];

const reachedLabels = (checks: ReadonlyArray<readonly [LinkReach, boolean]>) =>
  checks.flatMap(([label, reached]) => (reached ? [label] : []));

function targetCoverage(
  row: LinkedEntry,
  group: string,
  entries: ReadonlyArray<LinkedEntry>,
  attachments: Attachments,
) {
  const members = entries.filter((entry) => entry.group === group);
  const close = lastGroupClose(
    members.filter((entry) => isSignal(entry)),
    entries.filter(({ tick }) => tick <= row.tick),
    group,
  );
  const closedAt = close?.tick ?? Infinity;
  const openedOtherwise =
    members.some(
      ({ tick, kind }) =>
        tick >= closedAt && tick <= row.tick && (kind === "counted" || kind === "reopen"),
    ) ||
    attachments.some(
      (earlier) =>
        earlier.row.index < row.index && earlier.row.tick >= closedAt && earlier.targets.has(group),
    );
  return reachedLabels([
    ["model link", row.kind === "model"],
    ["user link", row.kind === "user"],
    ["same time as close", closedAt === row.tick],
    ["reopens", closedAt < row.tick && !openedOtherwise],
    ["cleared later", members.some((entry) => isClose(entry) && entry.tick > row.tick)],
  ]);
}

function linkCoverage(entries: ReadonlyArray<LinkedEntry>, attachments: Attachments) {
  return new Set(
    attachments.flatMap(({ row, targets }) => [
      ...reachedLabels([
        ["no attachment", targets.size === 0],
        ["two groups", targets.size > 1],
      ]),
      ...[...targets].flatMap((group) => targetCoverage(row, group, entries, attachments)),
    ]),
  );
}

function actualGroups(rows: ReadonlyArray<LedgerEvent>) {
  return groupRecords(rows)
    .map(({ all, live, group }) => {
      const {
        id,
        status,
        blocked,
        sessions,
        records,
        excluded: excludedCount,
        rank,
        ready,
        linkedReports,
        userReports,
      } = group;
      return {
        id,
        status,
        blocked,
        sessions,
        records,
        excluded: excludedCount,
        rank,
        ready,
        linkedReports,
        userReports,
        all: all.map((row) => row.id),
        live: live.map((row) => row.id),
      };
    })
    .toSorted((a, b) => a.id.localeCompare(b.id));
}

function richLinks(
  session: string,
  target: boolean,
  blocked: boolean,
  gap: number,
  extra: ReadonlyArray<Generated>,
) {
  const key = { session, target, blocked, requested: [] };
  const rows: ReadonlyArray<Generated> = [
    { ...key, kind: "excluded" },
    { ...key, kind: "counted", target: !target },
    { ...key, kind: "resolve" },
    { ...key, kind: "model", requested: [2, 1, 2] },
    { ...key, kind: "dismiss" },
    { ...key, kind: "user", requested: [1, 2] },
    { ...key, kind: "model", requested: [4] },
    ...extra,
  ];
  return entriesFor(rows, 1).map((row) => ({
    ...row,
    tick: (row.tick - Number(row.index >= 6)) * gap,
  }));
}

function assertLinks(entries: ReadonlyArray<LinkedEntry>) {
  const { attachments, expected } = expectations(entries);
  const rows = entries.map((entry) => toRow(entry));
  expect(actualGroups(rows.toReversed())).toStrictEqual(
    expected.toSorted((a, b) => a.id.localeCompare(b.id)),
  );
  return linkCoverage(entries, attachments);
}

describe("queue replay properties", () => {
  test("replays every prefix as the suffix after the last effective close", async () => {
    await reachRun(propertySettings(90), [...recurrence, "tied", "distinct"], (tc, hit) => {
      const timing = tc.draw(sampledFrom(["tied", "distinct"] as const));
      const first = tc.draw(sampledFrom(recurrence));
      const second = tc.draw(sampledFrom(recurrence));
      const more = tc.draw(arrays(sampledFrom([...recurrence, ...controls]), { maxSize: 6 }));
      const actions: ReadonlyArray<Action> = [
        "resolve",
        "counted",
        "reopen",
        "resolve",
        first,
        "counted",
        "reopen",
        "resolve",
        "resolve",
        "dismiss",
        second,
        ...more,
      ];
      const entries = actions.map((action, i) => ({
        action,
        session: tc.draw(sampledFrom(["a", "b", "c"])),
        tick: prefixTick(timing, i),
        index: i + 1,
      }));
      hit(timing);
      hit(first);
      hit(second);
      for (const { index } of entries) {
        assertPrefix(entries.slice(0, index));
      }
    });
  });

  test("attaches each saved report to every matching group's current epoch without inventing members", async () => {
    await reachRun(propertySettings(170), LINK_REACH, (tc, hit) => {
      const span = tc.draw(integers({ minValue: 1, maxValue: 4 }));
      const generated = tc.draw(arrays(generatedRow, { maxSize: 14 }));
      const session = tc.draw(sampledFrom(["a", "b"]));
      const target = tc.draw(booleans());
      const blocked = tc.draw(booleans());
      const gap = tc.draw(integers({ minValue: 1, maxValue: 5 }));
      const cases = [
        entriesFor(generated, span),
        richLinks(session, target, blocked, gap, generated.slice(0, 7)),
      ];
      for (const entries of cases) {
        for (const label of assertLinks(entries)) {
          hit(label);
        }
      }
    });
  });
});
