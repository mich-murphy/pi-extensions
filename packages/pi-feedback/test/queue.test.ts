import { describe, expect, test } from "vitest";
import { groupId } from "../fingerprint.ts";
import type { LedgerEvent } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { report, resolveEvent, signal } from "./events.ts";

const claudeGroup = groupId("pi-claude", "read: ENOENT");

function calls(n: number, session: string, count: number, failures: number): LedgerEvent {
  return {
    type: "calls",
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    at: new Date(Date.UTC(2026, 10, 25, 0, 0, 0, n)).toISOString(),
    session,
    tools: { read: { calls: count, failures } },
  };
}

describe("deriveGroups", () => {
  test("clears a resolved group and reopens it on a new record", () => {
    const resolved = deriveGroups([
      signal({ n: 1, session: "a" }),
      signal({ n: 2, session: "b" }),
      resolveEvent(3, claudeGroup),
    ]);

    expect(resolved[0]).toMatchObject({ status: "resolved", records: 0, ready: false, rank: 0 });
    expect(resolved[0]?.resolution).toStrictEqual({
      commit: "abc1234",
      layer: "architecture",
      at: resolved[0]?.lastAt,
    });

    const reopened = deriveGroups([
      signal({ n: 1, session: "a" }),
      resolveEvent(2, claudeGroup),
      signal({ n: 3, session: "c" }),
    ]);

    expect(reopened[0]).toMatchObject({ status: "reopened", records: 1, sessions: 1 });
  });

  test.each([
    { name: "a failure from before the close", failedAt: 1 },
    { name: "an excluded failure from after the close", failedAt: 4 },
  ])("a report about $name reopens the group", ({ failedAt }) => {
    const failure = {
      ...signal({ n: 2, session: "a", cause: "parallel-batch" }),
      at: signal({ n: failedAt, session: "a" }).at,
      toolCallId: "call-1",
    };
    const other = {
      ...signal({ n: 5, session: "a", fingerprint: "bash: timeout" }),
      toolCallId: "call-2",
    };
    const linked = { ...report({ n: 6, session: "a" }), toolCallIds: ["call-1", "call-2"] };
    const groups = deriveGroups([
      signal({ n: 1, session: "a" }),
      resolveEvent(3, claudeGroup),
      failure,
      other,
      linked,
    ]);

    expect(groups.find(({ id }) => id === claudeGroup)).toMatchObject({
      status: "reopened",
      linkedReports: [linked.id],
    });
  });

  test.each([
    { name: "after", ids: { failure: 1, close: 2 } },
    { name: "before", ids: { failure: 2, close: 1 } },
  ])("keeps a resolve from the first failure's millisecond with an ID $name it", ({ ids }) => {
    const { at } = signal({ n: 1, session: "a" });
    const groups = deriveGroups([
      { ...signal({ n: ids.failure, session: "a" }), at },
      { ...resolveEvent(ids.close, claudeGroup), at },
      signal({ n: 3, session: "b" }),
    ]);

    expect(groups).toMatchObject([{ status: "reopened", records: 2, resolution: { at } }]);
  });

  test("shows the latest record as a short example", () => {
    const groups = deriveGroups([
      signal({ n: 1, session: "a", error: "first" }),
      signal({ n: 2, session: "b", error: `latest\n${"y".repeat(200)}` }),
    ]);

    expect(groups[0]?.example.startsWith("latest y")).toBe(true);
    expect(groups[0]?.example).toHaveLength(80);
  });

  test("compares the failure rate before and after the last resolve", () => {
    const [group] = deriveGroups([
      signal({ n: 1, session: "a" }),
      signal({ n: 2, session: "a" }),
      calls(3, "a", 4, 2),
      resolveEvent(4, claudeGroup),
      signal({ n: 5, session: "b" }),
      calls(6, "b", 10, 1),
      calls(7, "c", 10, 0),
    ]);

    expect(group).toMatchObject({
      status: "reopened",
      records: 1,
      tool: "read",
      rateBeforeResolve: { calls: 4, records: 2, rate: 0.5 },
      rate: { calls: 20, records: 1, rate: 0.05 },
    });
  });

  test("shows an unknown rate without call counts and for report groups", () => {
    const groups = deriveGroups([signal({ n: 1, session: "a" }), report({ n: 2, session: "a" })]);

    expect(
      groups
        .map(({ tool, rate }) => ({ tool, rate }))
        .toSorted((a, b) => Number(a.tool === null) - Number(b.tool === null)),
    ).toStrictEqual([
      { tool: "read", rate: { calls: 0, records: 0, rate: null } },
      { tool: null, rate: null },
    ]);
  });

  test("ignores a report's links to calls of another session", () => {
    const failure = { ...signal({ n: 1, session: "a" }), toolCallId: "call-1" };
    const elsewhere = { ...report({ n: 2, session: "b" }), toolCallIds: ["call-1"] };

    expect(deriveGroups([failure, elsewhere])).toHaveLength(2);
  });

  test("excludes non-signal reports in the same group from the failure rate", () => {
    const [group] = deriveGroups([
      signal({ n: 1, session: "a" }),
      report({ n: 2, session: "a", fingerprint: "read: ENOENT" }),
      calls(3, "a", 4, 2),
    ]);

    expect(group).toMatchObject({
      tool: "read",
      records: 2,
      rate: { calls: 4, records: 1, rate: 0.25 },
    });
  });
});
