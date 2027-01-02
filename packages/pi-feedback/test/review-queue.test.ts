import { describe, expect, test } from "vitest";
import { groupId } from "../fingerprint.ts";
import { deriveGroups, groupRecords } from "../queue.ts";
import {
  G,
  calls,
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

const RIVAL = "8108d5694a89";

const orders = (rows: Parameters<typeof deriveGroups>[0]) =>
  deriveGroups(rows).map(({ id, owner, lastAt }) => [id, owner, lastAt]);

function sessionFor(names: ReadonlyMap<number, string>, index: number): string {
  const session = names.get(index);
  if (session === undefined) {
    throw new Error(`Unexpected lineage fixture index: ${index}`);
  }
  return session;
}

describe("queue replay and ranking", () => {
  test("omits both rates when requested without changing the group selection fields", () => {
    const rows = [signal(1, "a"), calls(2, "a"), resolve(3), signal(4, "b"), calls(5, "b")];
    const [full] = groupRecords(rows);
    expect(full?.group).toMatchObject({ rate: { calls: 1 }, rateBeforeResolve: { calls: 1 } });
    expect(groupRecords(rows, { includeRates: false })).toMatchObject([
      {
        group: {
          id: G,
          status: "reopened",
          ready: false,
          rank: 1,
          rate: null,
          rateBeforeResolve: null,
        },
      },
    ]);
  });
  test.each([
    [1, 2],
    [2, 1],
  ])(
    "applies a same-millisecond close regardless of record ID (%i, %i)",
    (failureId, resolveId) => {
      const first = signal(failureId, "a", { at: rowAt(1) });
      const second = signal(3, "b");
      const close = resolve(resolveId, G, { at: rowAt(1) });
      expect(groupRecords([second, first, close, first])).toMatchObject([
        {
          group: {
            id: G,
            status: "reopened",
            records: 2,
            sessions: 2,
            rank: 4,
            ready: true,
            resolution: { commit: "abc1234", layer: "architecture", at: rowAt(1) },
          },
          live: [first, second],
          all: [first, second],
        },
      ]);
    },
  );

  test.each([report(1, "a"), user(1, "a")])(
    "replays a same-time close before standalone $type evidence",
    (record) => {
      const id = groupId(record.owner, record.fingerprint);
      const close = resolve(2, id, { at: record.at });
      expect(deriveGroups([record, close])).toMatchObject([
        { id, status: "reopened", records: 1, resolution: { at: record.at, commit: "abc1234" } },
      ]);
    },
  );

  test("chooses the same canonical signal when ledger copies disagree about its contents", () => {
    const first = signal(1, "copied", { error: "Access refused" });
    const conflicting = { ...first, error: "Write failed" };
    const unchanged = signal(2, "other");
    const queue = groupRecords([conflicting, first, unchanged, conflicting]);
    expect(queue).toStrictEqual(groupRecords([first, conflicting, unchanged]));
    expect(queue).toMatchObject([{ live: [first, unchanged], all: [first, unchanged] }]);
  });

  test("ignores controls without earlier or simultaneous group evidence", () => {
    const outside = excluded(3, "a");
    expect(deriveGroups([resolve(2), reopen(1), dismiss(4, RIVAL), outside])).toMatchObject([
      {
        id: G,
        status: "open",
        records: 0,
        excluded: 1,
        resolution: undefined,
        dismissal: undefined,
      },
    ]);
    expect(deriveGroups([outside, resolve(2, G, { at: rowAt(3) })])).toMatchObject([
      { id: G, status: "resolved", records: 0, excluded: 1, lastAt: rowAt(3) },
    ]);
  });

  test("closes reset the epoch and only counted failures or explicit reopens open it again", () => {
    const first = signal(1, "a");
    const second = signal(2, "b");
    const closed = [resolve(3), second, first];
    expect(deriveGroups(closed)).toMatchObject([
      {
        id: G,
        status: "resolved",
        records: 0,
        sessions: 0,
        rank: 0,
        ready: false,
        resolution: { commit: "abc1234", layer: "architecture", at: rowAt(3) },
        lastAt: rowAt(3),
      },
    ]);
    const live = signal(4, "a");
    expect(groupRecords([...closed, live])).toMatchObject([
      {
        group: { status: "reopened", records: 1, sessions: 1, rank: 1, ready: false },
        live: [live],
        all: [first, second, live],
      },
    ]);
    const withExcluded = [...closed, excluded(5, "c")];
    expect(deriveGroups(withExcluded)).toMatchObject([
      { status: "resolved", records: 0, excluded: 1 },
    ]);
    expect(deriveGroups([...withExcluded, reopen(6)])).toMatchObject([
      { status: "reopened", records: 0, excluded: 1 },
    ]);
  });

  test("orders tied controls by ID and clears the opposite decision and memberships", () => {
    const evidence = signal(1, "a", { toolCallId: "read-1" });
    const linked = report(2, "a", { toolCallIds: ["read-1"], impact: "blocked" });
    const dismissed = [dismiss(4), resolve(3, G, { at: rowAt(4) }), linked, evidence];
    expect(deriveGroups(dismissed)).toMatchObject([
      {
        status: "dismissed",
        records: 0,
        linkedReports: [],
        blocked: false,
        resolution: undefined,
        dismissal: { reason: "Not a bug", at: rowAt(4) },
        lastAt: rowAt(4),
      },
    ]);
    expect(
      deriveGroups([resolve(5, G, { at: rowAt(4), commit: "987abcd" }), ...dismissed]),
    ).toMatchObject([
      {
        status: "resolved",
        records: 0,
        dismissal: undefined,
        resolution: { commit: "987abcd", layer: "architecture", at: rowAt(4) },
      },
    ]);
  });

  test.each([
    {
      mode: "excluded only",
      owner: "pi-claude",
      sessions: [],
      impact: "slowed",
      records: 0,
      distinct: 0,
      ready: false,
      rank: 0,
    },
    {
      mode: "repeated session",
      owner: "pi-claude",
      sessions: ["a", "a", "a"],
      impact: "slowed",
      records: 3,
      distinct: 1,
      ready: false,
      rank: 3,
    },
    {
      mode: "two sessions",
      owner: "pi-claude",
      sessions: ["a", "b", "a"],
      impact: "slowed",
      records: 3,
      distinct: 2,
      ready: true,
      rank: 6,
    },
    {
      mode: "blocked link",
      owner: "pi-claude",
      sessions: ["a", "b", "a"],
      impact: "blocked",
      records: 3,
      distinct: 2,
      ready: true,
      rank: 12,
    },
    {
      mode: "Pi core",
      owner: "pi-core",
      sessions: ["a", "b"],
      impact: "slowed",
      records: 2,
      distinct: 2,
      ready: false,
      rank: 4,
    },
    {
      mode: "unattributed",
      owner: "unattributed",
      sessions: ["a", "b"],
      impact: "blocked",
      records: 2,
      distinct: 2,
      ready: false,
      rank: 8,
    },
  ] as const)(
    "counts readiness and rank for $mode",
    ({ owner, sessions, impact, records, distinct, ready, rank }) => {
      const rows = sessions.map((session, i) => signal(i + 1, session, { owner }));
      const outside = excluded(10, "a", { owner, toolCallId: "excluded" });
      expect(
        deriveGroups([report(11, "a", { toolCallIds: ["excluded"], impact }), outside, ...rows]),
      ).toMatchObject([
        {
          owner,
          records,
          sessions: distinct,
          excluded: 1,
          ready,
          rank,
          blocked: impact === "blocked",
          linkedReports: [rowId(11)],
        },
      ]);
    },
  );

  test("sorts by readiness, rank, counted recency, then ascending group ID", () => {
    const rival = signal(4, "d", { fingerprint: "read: EACCES" });
    const main = signal(3, "a", { at: rowAt(4) });
    const outside = excluded(8, "outside", { fingerprint: "read: EACCES" });
    const unowned = [11, 12, 13].map((n) => signal(n, `outside-${n}`, { owner: "unattributed" }));
    expect(orders([main, outside, rival])).toStrictEqual([
      [RIVAL, "pi-claude", rowAt(4)],
      [G, "pi-claude", rowAt(4)],
    ]);
    expect(orders([outside, rival, { ...main, at: rowAt(5) }])).toStrictEqual([
      [G, "pi-claude", rowAt(5)],
      [RIVAL, "pi-claude", rowAt(4)],
    ]);
    const ready = [
      outside,
      rival,
      signal(6, "e", { fingerprint: "read: EACCES" }),
      main,
      signal(7, "b"),
      ...unowned,
    ];
    expect(
      deriveGroups(ready.toReversed())
        .map(({ id, ready: eligible, rank }) => [id, eligible, rank])
        .slice(0, 2),
    ).toStrictEqual([
      [G, true, 4],
      [RIVAL, true, 4],
    ]);
    expect(
      deriveGroups([...ready, signal(9, "d", { fingerprint: "read: EACCES", at: rowAt(3) })]).map(
        ({ owner, fingerprint, ready: eligible, rank }) => [owner, fingerprint, eligible, rank],
      ),
    ).toStrictEqual([
      ["pi-claude", "read: EACCES", true, 6],
      ["pi-claude", "read: ENOENT", true, 4],
      ["unattributed", "read: ENOENT", false, 9],
    ]);
  });

  test.each([
    { mode: "empty", labels: [], known: 0, distinct: 0, records: 0, rank: 0, ready: false },
    {
      mode: "unknown",
      labels: [{}, {}, {}],
      known: 0,
      distinct: null,
      records: 3,
      rank: 9,
      ready: true,
    },
    {
      mode: "partial",
      labels: [{ parentOrSelf: "parent" }, { parentOrSelf: "parent" }, {}],
      known: 2,
      distinct: 1,
      records: 3,
      rank: 9,
      ready: true,
    },
    {
      mode: "direct grandchild",
      labels: [{ parentOrSelf: "parent" }, { parentOrSelf: "parent" }, { parentOrSelf: "child-a" }],
      known: 3,
      distinct: 2,
      records: 3,
      rank: 9,
      ready: true,
    },
  ])(
    "counts $mode lineage using only direct labels from live records",
    ({ labels, known, distinct, records, rank, ready }) => {
      const sessions = new Map([
        [0, "child-a"],
        [1, "child-b"],
        [2, "grandchild"],
      ]);
      expect(
        deriveGroups([
          signal(1, "old", { parentOrSelf: "old-parent" }),
          resolve(2),
          ...labels.map((label, i) => signal(i + 3, sessionFor(sessions, i), label)),
          excluded(8, "outside", { parentOrSelf: "outside-parent" }),
        ]),
      ).toMatchObject([
        {
          records,
          sessions: records,
          rank,
          ready,
          parentOrSelfRecords: known,
          parentOrSelfSessions: distinct,
        },
      ]);
    },
  );

  test.each([
    ["whitespace and truncation", ` latest\n${"y".repeat(200)} `, `latest ${"y".repeat(72)}…`],
    ["a split pair", `${"x".repeat(78)}🌱end`, `${"x".repeat(78)}…`],
    ["a pair beyond the cut", `${"x".repeat(79)}𐍈end`, `${"x".repeat(79)}…`],
    ["a full prefix before a pair", `${"x".repeat(80)}🛠end`, `${"x".repeat(79)}…`],
    ["an intact 80-unit example", `${"x".repeat(78)}🌱`, `${"x".repeat(78)}🌱`],
    ["invalid UTF-16", "  bad \ud800\t text  ", "bad � text"],
  ])("chooses the latest counted example and handles %s", (_label, error, example) => {
    expect(
      deriveGroups([
        excluded(4, "outside"),
        signal(3, "b", { at: rowAt(2), error }),
        signal(2, "a"),
      ]),
    ).toMatchObject([{ example, lastAt: rowAt(2), records: 2, excluded: 1 }]);
  });

  test("uses the latest counted report summary or user reason as the example", () => {
    const model = report(2, "a", {
      fingerprint: "read: ENOENT",
      summary: "  model\t summary ",
      impact: "blocked",
    });
    const human = user(3, "b", {
      owner: "pi-claude",
      fingerprint: "read: ENOENT",
      reason: "  user\n reason ",
    });
    expect(deriveGroups([model, signal(1, "a")])).toMatchObject([
      { example: "model summary", records: 2, sessions: 1, blocked: true, rank: 4 },
    ]);
    expect(deriveGroups([human, model, signal(1, "a")])).toMatchObject([
      { example: "user reason", records: 3, sessions: 2, blocked: true, rank: 12 },
    ]);
  });
});
