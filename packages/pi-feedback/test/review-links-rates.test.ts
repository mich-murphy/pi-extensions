import { describe, expect, test } from "vitest";
import { deriveGroups, groupRecords, listReports } from "../queue.ts";
import { callIndex, rateOf } from "../rates.ts";
import {
  G,
  calls,
  dismiss,
  excluded,
  report,
  resolve,
  rowAt,
  rowId,
  signal,
  user,
} from "./support/index.ts";

const RIVAL = "131aff05b96e";
const UNKNOWN = { calls: 0, records: 0, rate: null };

function listingTargets(item: ReturnType<typeof listReports>[number]): ReadonlyArray<string> {
  return "linkedGroups" in item ? item.linkedGroups : [];
}

describe("saved report links and call rates", () => {
  test.each([
    {
      mode: "future signal",
      at: 2,
      session: "a",
      links: [],
      groupCount: 2,
      standaloneRecords: 1,
      listingLinks: [[]],
    },
    {
      mode: "different session",
      at: 1,
      session: "b",
      links: [],
      groupCount: 2,
      standaloneRecords: 1,
      listingLinks: [[]],
    },
    {
      mode: "same millisecond",
      at: 1,
      session: "a",
      links: [rowId(1)],
      groupCount: 1,
      standaloneRecords: undefined,
      listingLinks: [[G]],
    },
  ])(
    "links only same-session evidence at or before the report: $mode",
    ({ at, session, links, groupCount, standaloneRecords, listingLinks }) => {
      const failure = signal(2, session, { at: rowAt(at), toolCallId: "call-1" });
      const saved = report(1, "a", { toolCallIds: ["missing", "call-1"] });
      const rows = [failure, saved];
      const groups = deriveGroups(rows);
      expect(groups).toHaveLength(groupCount);
      expect(groups.find(({ id }) => id === G)).toMatchObject({
        records: 1,
        sessions: 1,
        linkedReports: links,
        rate: UNKNOWN,
      });
      expect(groups.find(({ tool }) => tool === null)?.records).toBe(standaloneRecords);
      expect(listReports(rows).map((item) => listingTargets(item))).toStrictEqual(listingLinks);
    },
  );

  test.each([
    { mode: "older excluded target", excludedAt: 1, reportAt: 6, otherAt: 5 },
    { mode: "excluded target after close", excludedAt: 4, reportAt: 6, otherAt: 5 },
    { mode: "report tied with close", excludedAt: 1, reportAt: 3, otherAt: 2 },
  ])(
    "attaches model and user reports once per matching group: $mode",
    ({ excludedAt, reportAt, otherAt }) => {
      const initial = signal(1, "a");
      const outside = excluded(2, "a", { at: rowAt(excludedAt), toolCallId: "call-1" });
      const other = signal(5, "a", {
        at: rowAt(otherAt),
        owner: "pi-skills",
        fingerprint: "read: EACCES",
        toolCallId: "call-2",
      });
      const model = report(6, "a", {
        at: rowAt(reportAt),
        impact: "blocked",
        toolCallIds: ["call-2", "missing", "call-1", "call-2"],
      });
      const human = user(7, "a", { toolCallIds: ["call-2", "call-1"] });
      const base = [initial, outside, resolve(3), other];
      expect(deriveGroups(base).find(({ id }) => id === G)?.status).toBe("resolved");
      expect(groupRecords([human, model, ...base.toReversed()])).toMatchObject([
        {
          group: {
            id: RIVAL,
            status: "open",
            records: 1,
            sessions: 1,
            rank: 2,
            blocked: true,
            linkedReports: [rowId(6)],
            userReports: [rowId(7)],
            rate: UNKNOWN,
          },
          live: [other],
          all: [other],
        },
        {
          group: {
            id: G,
            status: "reopened",
            records: 0,
            sessions: 0,
            rank: 0,
            blocked: true,
            linkedReports: [rowId(6)],
            userReports: [rowId(7)],
            rate: UNKNOWN,
          },
          all: [initial, outside],
        },
      ]);
      expect(deriveGroups([...base, model, human, dismiss(8)])).toMatchObject([
        { id: RIVAL, linkedReports: [rowId(6)], userReports: [rowId(7)] },
        { id: G, status: "dismissed", blocked: false, linkedReports: [], userReports: [] },
      ]);
    },
  );

  test("lists saved reports with sorted distinct targets across reused call IDs", () => {
    const first = [
      signal(1, "a", { toolCallId: "shared" }),
      signal(3, "a", { owner: "pi-skills", fingerprint: "read: EACCES", toolCallId: "alias" }),
    ];
    const human = user(5, "a", { toolCallIds: ["shared", "alias"] });
    const model = report(4, "a", { toolCallIds: ["alias", "shared", "missing"] });
    const second = [
      signal(2, "a", { owner: "pi-skills", fingerprint: "read: EACCES", toolCallId: "shared" }),
      signal(6, "b", { fingerprint: "read: timeout", toolCallId: "shared" }),
      model,
    ];
    const expected = [
      { ...human, group: RIVAL, linkedGroups: [RIVAL, G] },
      { ...model, group: RIVAL, linkedGroups: [RIVAL, G] },
    ];
    expect(listReports([...first, human, ...second])).toStrictEqual(expected);
    expect(listReports([...second, ...first, human])).toStrictEqual(expected);
  });

  test("a report without call IDs never borrows a matching session's signal", () => {
    const failure = signal(1, "a", { toolCallId: "fallow" });
    const human = user(2, "a");
    expect(listReports([failure, human]).map((item) => listingTargets(item))).toStrictEqual([[]]);
    expect(deriveGroups([failure, human]).find(({ id }) => id === G)).toMatchObject({
      userReports: [],
    });
  });

  test("counts repeated links as separate reports but never as occurrences or tool failures", () => {
    const first = signal(1, "a", { toolCallId: "reused" });
    const second = signal(2, "a", { toolCallId: "reused" });
    const model = report(3, "a", { toolCallIds: ["reused"], impact: "blocked" });
    const human = user(4, "a", { toolCallIds: ["reused"] });
    const again = report(5, "a", { toolCallIds: ["reused"] });
    const count = calls(6, "a", { tools: { read: { calls: 4, failures: 4 } } });
    const miss = report(7, "b", { toolCallIds: ["reused"] });
    const projectedRate = { calls: 4, records: 2, rate: 0.5 };
    expect(deriveGroups([again, first, second, model, human, count, miss])).toMatchObject([
      {
        id: G,
        records: 2,
        sessions: 1,
        rate: projectedRate,
        linkedReports: [rowId(3), rowId(5)],
        userReports: [rowId(4)],
      },
      { id: "c100b8e4222f", records: 1, sessions: 1, tool: null, linkedReports: [] },
    ]);
    expect(
      deriveGroups([
        first,
        second,
        count,
        report(3, "a", { impact: "blocked" }),
        user(4, "a"),
        report(5, "a"),
        miss,
      ]),
    ).toMatchObject([
      { id: "c100b8e4222f", records: 3, sessions: 2, rate: null },
      { id: G, records: 2, sessions: 1, rate: projectedRate },
      { id: "b9d817c5f6a3", records: 1, sessions: 1, rate: null },
    ]);
  });

  test.each([
    { failures: 0, expected: { calls: 14, records: 0, rate: 0 } },
    { failures: 1, expected: { calls: 14, records: 1, rate: 1 / 14 } },
  ])(
    "saturates rate coverage per session with $failures reported failures",
    ({ failures, expected }) => {
      const rows = [
        signal(1, "a"),
        signal(2, "a"),
        excluded(3, "b", { tool: "read", cause: "parallel-batch" }),
        calls(4, "a", {
          tools: { read: { calls: 4, failures }, bash: { calls: 100, failures: 80 } },
        }),
        calls(5, "b", { tools: { read: { calls: 10, failures: 1 } } }),
      ];
      expect(deriveGroups(rows)).toMatchObject([
        { records: 2, excluded: 1, rate: expected, rateBeforeResolve: null },
      ]);
    },
  );

  test("uses distinct batches within each epoch and keeps only the immediately preceding rate", () => {
    const first = [
      signal(1, "a"),
      signal(2, "a"),
      calls(3, "a", { tools: { read: { calls: 4, failures: 2 } } }),
      resolve(4, G, { at: rowAt(3) }),
    ];
    const lateLowId = calls(0, "b", { at: rowAt(8), tools: { read: { calls: 2, failures: 0 } } });
    const batch = calls(5, "b", { at: rowAt(3), tools: { read: { calls: 10, failures: 1 } } });
    const second = [
      lateLowId,
      batch,
      signal(6, "b"),
      signal(7, "b"),
      signal(8, "b"),
      calls(9, "b", { tools: { read: { calls: 5, failures: 2 } } }),
      calls(10, "c", { tools: { read: { calls: 10, failures: 0 } } }),
    ];
    const prior = { calls: 4, records: 2, rate: 0.5 };
    const current = { calls: 27, records: 3, rate: 3 / 27 };
    expect(deriveGroups([...second, ...first])).toMatchObject([
      { status: "reopened", rateBeforeResolve: prior, rate: current },
    ]);
    expect(deriveGroups([batch, ...second, ...first])).toMatchObject([
      { status: "reopened", rateBeforeResolve: prior, rate: current },
    ]);
    expect(
      deriveGroups([
        ...second,
        ...first,
        dismiss(11, G, { at: rowAt(10) }),
        calls(12, "d", { at: rowAt(10) }),
      ]),
    ).toMatchObject([
      { status: "dismissed", rateBeforeResolve: current, rate: { calls: 1, records: 0, rate: 0 } },
    ]);
  });

  test("excludes a batch exactly at the lower stamp but includes one at the upper stamp", () => {
    const lower = calls(1, "a", { tools: { read: { calls: 2, failures: 0 } } });
    const upper = calls(2, "a", { tools: { read: { calls: 3, failures: 1 } } });
    const index = callIndex([lower, upper]);
    expect(rateOf(index, "read", { after: lower, until: upper }, [signal(3, "a")])).toStrictEqual({
      calls: 3,
      records: 1,
      rate: 1 / 3,
    });
  });

  test("includes earlier batches in the resolved rate even when their IDs sort later", () => {
    const failure = signal(1, "a");
    const close = resolve(3, G);
    const before = calls(4, "a", { at: rowAt(2), tools: { read: { calls: 5, failures: 1 } } });
    const sameTime = calls(5, "a", { at: rowAt(3), tools: { read: { calls: 3, failures: 0 } } });
    expect(deriveGroups([sameTime, close, before, failure])).toMatchObject([
      { status: "resolved", rateBeforeResolve: { calls: 5, records: 1, rate: 0.2 } },
    ]);
  });

  test("distinguishes report-only rates, missing counts, and mixed record groups", () => {
    const failure = signal(1, "a");
    const model = report(2, "a", { fingerprint: "read: ENOENT" });
    const count = calls(3, "a", { tools: { read: { calls: 4, failures: 2 } } });
    expect(deriveGroups([model, count])).toMatchObject([
      { records: 1, tool: null, rate: null, rateBeforeResolve: null },
    ]);
    expect(deriveGroups([failure])).toMatchObject([
      { records: 1, tool: "read", rate: UNKNOWN, rateBeforeResolve: null },
    ]);
    expect(deriveGroups([model, failure, count])).toMatchObject([
      {
        records: 2,
        tool: "read",
        rate: { calls: 4, records: 1, rate: 0.25 },
        rateBeforeResolve: null,
      },
    ]);
  });
});
