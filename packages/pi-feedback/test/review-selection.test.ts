import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import { groupId } from "../fingerprint.ts";
import { parseLedger } from "../ledger.ts";
import type { LedgerEvent, Triage } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { selectCandidate } from "../triage-select.ts";
import { reopenEvent, report, resolveEvent, signal, v7Session } from "./events.ts";

const GROUP = groupId("pi-claude", "read: ENOENT");
const DIGEST = "a".repeat(64);

function triageRow(n: number, outcome: Triage["outcome"], group = GROUP): Triage {
  return {
    type: "triage",
    id: `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`,
    at: new Date(Date.UTC(2026, 10, 25, 0, 0, 0, n)).toISOString(),
    group,
    verdict: {
      decision: "cannot-reproduce",
      tried: "ran the pi-peers tests",
      missing: "whether the recipient restarted",
    },
    promptVersion: "0123456789abcdef",
    ledgerDigest: DIGEST,
    model: "claude/claude-opus",
    outcome,
    extensions: [],
    trace: "/trace",
  };
}

const ready = [signal({ n: 1, session: "a" }), signal({ n: 2, session: "b" })];

const OWNERS = ["pi-claude", "pi-skills", "unattributed"] as const;
const SESSIONS = ["a", "b", "c"] as const;

function drawEvents(tc: TestCase): Array<LedgerEvent> {
  const count = tc.draw(integers({ minValue: 0, maxValue: 10 }), "count");
  const events: Array<LedgerEvent> = [];

  for (let n = 1; n <= count; n += 1) {
    const owner = tc.draw(sampledFrom([...OWNERS]), "owner");
    const session = tc.draw(sampledFrom([...SESSIONS]), "session");
    const kind = tc.draw(integers({ minValue: 0, maxValue: 2 }), "kind");
    const group = groupId(owner, "read: ENOENT");
    events.push(kind === 0 ? triageRow(n, "recorded", group) : signal({ n, session, owner }));
  }

  return events;
}

function recordedSince(events: ReadonlyArray<LedgerEvent>, group: string, since: string): boolean {
  const firstSeen = new Map<string, string>();

  for (const event of events) {
    if (event.type === "signal" && !firstSeen.has(event.session)) {
      firstSeen.set(event.session, event.at);
    }
  }

  return events.some(
    (event) =>
      event.type === "signal" &&
      groupId(event.owner, event.fingerprint) === group &&
      (firstSeen.get(event.session) ?? "") > since,
  );
}

function assertSelectable(events: ReadonlyArray<LedgerEvent>): void {
  const picked = selectCandidate(events);

  if (picked === undefined) {
    return;
  }

  assert.equal(picked.group.ready, true);
  const verdictAt = events.findLast(
    (event) => event.type === "triage" && event.group === picked.group.id,
  )?.at;
  assert.ok(verdictAt === undefined || recordedSince(events, picked.group.id, verdictAt));
}

describe("selectCandidate", () => {
  test("picks the top ready group and skips groups that aren't ready", () => {
    const other = signal({ n: 3, session: "a", owner: "unattributed", fingerprint: "x" });
    expect(selectCandidate([other, ...ready])).toMatchObject({
      group: { id: GROUP, ready: true },
      why: "ready",
    });
    expect(selectCandidate([other])).toBeUndefined();
    expect(selectCandidate(ready, "000000000000")).toBeUndefined();
  });

  test("prioritises a blocked link without treating it as another occurrence", () => {
    const own = [
      { ...signal({ n: 1, session: "a" }), toolCallId: "read-1" },
      signal({ n: 2, session: "b" }),
    ];
    const fingerprint = "read: EACCES";
    const rival = [
      signal({ n: 3, session: "a", fingerprint }),
      signal({ n: 4, session: "b", fingerprint }),
    ];
    const blocked = {
      ...report({ n: 5, session: "a", impact: "blocked" }),
      toolCallIds: ["missing", "read-1"],
    };
    const absent = { ...blocked, session: "elsewhere" };
    const rivalGroup = groupId("pi-claude", fingerprint);

    expect(selectCandidate([...own, ...rival, absent])?.group.id).toBe(rivalGroup);
    expect(selectCandidate([...rival, blocked, ...own])).toMatchObject({
      group: { id: GROUP, records: 2, sessions: 2, blocked: true, linkedReports: [blocked.id] },
      why: "ready",
    });
  });

  test.each<[string, LedgerEvent]>([
    ["a resolve", resolveEvent(3, GROUP)],
    [
      "a dismissal",
      {
        type: "dismiss",
        id: "00000000-0000-4000-8000-000000000003",
        at: "2026-11-25T00:00:00.003Z",
        group: GROUP,
        reason: "Not a bug",
      },
    ],
  ])("names a group that recurs after %s regressed", (_name, closed) => {
    const events = [...ready, closed, signal({ n: 4, session: "c" })];
    expect(selectCandidate([...events, signal({ n: 5, session: "d" })])?.why).toBe("regressed");
  });

  test("a manual reopen lifts an earlier verdict, not a later one", () => {
    const verdict = triageRow(3, "recorded");
    expect(selectCandidate([...ready, verdict, reopenEvent(4, GROUP)])?.group.id).toBe(GROUP);
    expect(
      selectCandidate([...ready, reopenEvent(3, GROUP), triageRow(4, "recorded")]),
    ).toBeUndefined();
  });

  test("a reopen from before the group's first record doesn't lift a verdict", () => {
    const verdict = triageRow(1, "recorded");
    const early = (n: number) => signal({ n, session: v7Session(Date.parse(verdict.at) - 1, n) });
    const records = [early(3), early(4)];
    expect(selectCandidate([verdict, reopenEvent(2, GROUP), ...records])).toBeUndefined();
    expect(selectCandidate([verdict, ...records, reopenEvent(5, GROUP)])?.group.id).toBe(GROUP);
  });

  test("a linked report that reopens the group lifts an earlier verdict", () => {
    const failure = {
      ...signal({ n: 5, session: "a", cause: "parallel-batch" }),
      toolCallId: "call-1",
    };
    const linked = { ...report({ n: 6, session: "a" }), toolCallIds: ["call-1"] };
    const before = [...ready, triageRow(3, "recorded"), resolveEvent(4, GROUP), failure];
    const after = [signal({ n: 7, session: "a" }), signal({ n: 8, session: "b" })];
    expect(selectCandidate([...before, ...after], GROUP)).toBeUndefined();
    expect(selectCandidate([...before, linked, ...after], GROUP)?.why).toBe("regressed");
  });

  test("a standalone report that reopens the group lifts an earlier verdict", () => {
    const before = [...ready, triageRow(3, "recorded"), resolveEvent(4, GROUP)];
    const written = report({ n: 5, session: "a", fingerprint: "read: ENOENT" });
    const again = signal({ n: 6, session: "b" });
    expect(
      selectCandidate([...before, signal({ n: 5, session: "a" }), again], GROUP),
    ).toBeUndefined();
    expect(selectCandidate([...before, written, again], GROUP)?.why).toBe("regressed");
  });

  test("a later session's record still lifts a verdict after the group is resolved", () => {
    const events = [
      ...ready,
      triageRow(3, "recorded"),
      signal({ n: 4, session: "z" }),
      resolveEvent(5, GROUP),
      signal({ n: 6, session: "a" }),
      signal({ n: 7, session: "b" }),
    ];

    expect(selectCandidate(events, GROUP)?.why).toBe("regressed");
  });

  test("a later session's report linked to another group's failure doesn't lift a verdict", () => {
    const failure = { ...signal({ n: 4, session: "z", owner: "pi-skills" }), toolCallId: "call-1" };
    const linked = {
      ...report({ n: 5, session: "z", fingerprint: "read: ENOENT" }),
      toolCallIds: ["call-1"],
    };

    expect(
      selectCandidate([...ready, triageRow(3, "recorded"), failure, linked], GROUP),
    ).toBeUndefined();
  });

  test("a session dates from the time in its UUIDv7 ID, not its first ledger row", () => {
    const verdict = triageRow(3, "recorded");
    const verdictMs = Date.parse(verdict.at);
    const before = v7Session(verdictMs - 1, 1);
    const after = v7Session(verdictMs + 1, 2);

    expect(selectCandidate([...ready, verdict, signal({ n: 4, session: before })])).toBeUndefined();
    expect(selectCandidate([...ready, verdict, signal({ n: 4, session: after })])?.group.id).toBe(
      GROUP,
    );
  });

  test("an ID that isn't a UUIDv7 dates its session from its first ledger row", () => {
    const verdict = triageRow(3, "recorded");
    const early = Date.parse(verdict.at) - 1;
    const wrongVariant = v7Session(early, 1).replace("-8000-", "-c000-");
    const v4 = v7Session(early, 2).replace("-7000-", "-4000-");

    for (const session of [wrongVariant, v4]) {
      expect(selectCandidate([...ready, verdict, signal({ n: 4, session })])?.group.id).toBe(GROUP);
    }
  });

  test("a failed or invalid run doesn't suppress the group", () => {
    for (const outcome of ["gates-failed", "invalid-verdict", "dry-run"] as const) {
      expect(selectCandidate([...ready, triageRow(3, outcome)])?.group.id).toBe(GROUP);
    }
  });

  test.each([
    { decision: "not-ours", belongsTo: "pi-core", reason: "Pi's read tool reports ENOENT" },
    { decision: "cannot-reproduce", tried: "ran the read tests", missing: "the file path" },
  ] as const)(
    "a saved $decision verdict holds until a later session records the group",
    (verdict) => {
      const events = [...ready, { ...triageRow(3, "recorded"), verdict }];
      expect(selectCandidate(events)).toBeUndefined();
      expect(selectCandidate([...events, signal({ n: 4, session: "c" })])?.group.id).toBe(GROUP);
    },
  );

  test("never returns a group that isn't ready or has an active verdict", () => {
    assertHegel(propertySettings(200), (tc: TestCase) => {
      assertSelectable(drawEvents(tc));
    });
  });
});

describe("triage rows in the ledger", () => {
  test("decode, and don't change the queue", () => {
    const row = triageRow(3, "recorded");
    const read = parseLedger([...ready, row].map((event) => JSON.stringify(event)).join("\n"));
    expect(read).toStrictEqual({ events: [...ready, row], skipped: 0 });
    expect(deriveGroups(read.events)).toStrictEqual(deriveGroups(ready));
  });
});
