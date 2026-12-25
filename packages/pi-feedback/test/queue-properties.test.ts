import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, integers, permutations, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import { groupId } from "../fingerprint.ts";
import { parseLedger } from "../ledger.ts";
import type { LedgerEvent, RecordEvent } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import type { Group } from "../queue.ts";
import { reopenEvent, report, resolveEvent, signal } from "./events.ts";

const OWNERS = ["pi-claude", "pi-skills", "pi-core", "unattributed"] as const;
const FINGERPRINTS = ["read: ENOENT", "bash: timeout"] as const;
const SESSIONS = ["a", "b", "c"] as const;
const settings = propertySettings(200);

function drawEvents(tc: TestCase): Array<LedgerEvent> {
  const count = tc.draw(integers({ minValue: 0, maxValue: 14 }), "count");
  const events: Array<LedgerEvent> = [];

  for (let n = 1; n <= count; n += 1) {
    const owner = tc.draw(sampledFrom([...OWNERS]), "owner");
    const fingerprint = tc.draw(sampledFrom([...FINGERPRINTS]), "fingerprint");
    const session = tc.draw(sampledFrom([...SESSIONS]), "session");
    const fixtureIndex = tc.draw(integers({ minValue: 0, maxValue: 5 }), "shape");
    const group = groupId(owner, fingerprint);
    const options = { n, session, owner, fingerprint };

    const make = [
      () => signal(options),
      () => signal(options),
      () => report(options),
      () => report({ ...options, impact: "blocked" }),
      () => resolveEvent(n, group),
      () => reopenEvent(n, group),
    ][fixtureIndex];

    assert.ok(make !== undefined);
    events.push(make());
  }

  return events;
}

function expectedReady(group: Group): boolean {
  return (
    group.status !== "resolved" &&
    group.owner !== "pi-core" &&
    group.owner !== "unattributed" &&
    group.sessions >= 2
  );
}

function assertGroupInvariants(group: Group): void {
  assert.equal(group.ready, expectedReady(group), JSON.stringify(group));
  assert.ok(group.sessions <= group.records);
  assert.equal(group.rank === 0, group.status === "resolved" || group.records === 0);
}

function assertPriorityOrder(groups: ReadonlyArray<Group>): void {
  for (const [index, after] of groups.entries()) {
    const before = groups[index - 1] ?? after;
    assert.ok(Number(before.ready) >= Number(after.ready));
    assert.ok(before.ready !== after.ready || before.rank >= after.rank);
  }
}

describe("deriveGroups properties", () => {
  test("clips examples without splitting astral characters", () => {
    assertHegel(settings, (tc) => {
      const prefix = "x".repeat(tc.draw(integers({ minValue: 78, maxValue: 80 }), "prefix length"));
      const astral = tc.draw(sampledFrom(["🌱", "𐍈", "🛠"]), "astral character");
      const error = `${prefix}${astral}end`;
      const [group] = deriveGroups([signal({ n: 1, session: "s", error })]);
      assert.equal(group?.example, `${"x".repeat(Math.min(prefix.length, 79))}…`);
    });
  });

  test("accepts legacy lone surrogates and replaces them in queue display text", () => {
    const row = signal({
      n: 1,
      session: "s",
      error: "bad \ud800",
      fingerprint: "read: bad \ud800",
    });
    const saved = parseLedger(JSON.stringify(row));
    expect(saved).toStrictEqual({ events: [row], skipped: 0 });
    expect(deriveGroups(saved.events)).toMatchObject([
      {
        id: groupId(row.owner, row.fingerprint),
        example: "bad �",
        fingerprint: "read: bad �",
        fingerprints: ["read: bad �"],
      },
    ]);
  });

  test("does not depend on the order ledgers are read in", () => {
    assertHegel(settings, (tc) => {
      const events = drawEvents(tc);
      const shuffled = tc.draw(permutations(events), "shuffled");
      assert.deepEqual(deriveGroups(shuffled), deriveGroups(events));
    });
  });

  test("does not count a copied event twice", () => {
    assertHegel(settings, (tc) => {
      const events = drawEvents(tc);
      const copies = events.filter(() => tc.draw(booleans(), "copy"));
      assert.deepEqual(deriveGroups([...events, ...copies]), deriveGroups(events));
    });
  });

  test("only makes our extensions' open groups with two sessions ready", () => {
    assertHegel(settings, (tc) => {
      for (const group of deriveGroups(drawEvents(tc))) {
        assertGroupInvariants(group);
      }
    });
  });

  test("names each group after its owner and fingerprint", () => {
    assertHegel(settings, (tc) => {
      for (const group of deriveGroups(drawEvents(tc))) {
        assert.equal(group.id, groupId(group.owner, group.fingerprint));
        assert.deepEqual(group.fingerprints, [group.fingerprint]);
      }
    });
  });

  test("lists ready groups before the rest, each by rank", () => {
    assertHegel(settings, (tc) => {
      assertPriorityOrder(deriveGroups(drawEvents(tc)));
    });
  });
});

const historicalGroup = "fc0ed2e59d4b";

function pairKey(owner: string, fingerprint: string): string {
  return JSON.stringify([owner, fingerprint]);
}

const recurrenceKinds = ["record", "excluded", "reopen"] as const;
const actionKinds = [...recurrenceKinds, "resolve", "dismiss"] as const;
type EpochAction = (typeof actionKinds)[number];
type EpochRecord = { readonly action: EpochAction; readonly event: LedgerEvent };

function epochFixture(action: EpochAction, i: number, tie: boolean): EpochRecord {
  const n = i + 2;
  const session = `session-${n}`;
  const base = signal({ n, session });
  const at = tie ? "2026-11-25T00:00:01.000Z" : base.at;
  const actions = {
    record: base,
    excluded: signal({ n, session, cause: "parallel-batch" }),
    reopen: reopenEvent(n, historicalGroup),
    resolve: {
      ...base,
      type: "resolve",
      group: historicalGroup,
      commit: n.toString(16).padStart(7, "a"),
      layer: "test",
    } as const,
    dismiss: { ...base, type: "dismiss", group: historicalGroup, reason: `reason ${n}` } as const,
  };
  return { action, event: { ...actions[action], at } };
}

function expectedClosing(closing: LedgerEvent | undefined) {
  return {
    resolution:
      closing?.type === "resolve"
        ? { commit: closing.commit, layer: closing.layer, at: closing.at }
        : undefined,
    dismissal: closing?.type === "dismiss" ? { reason: closing.reason, at: closing.at } : undefined,
  };
}

function closes({ action }: EpochRecord): boolean {
  return action === "resolve" || action === "dismiss";
}

function isEvidence({ action }: EpochRecord): boolean {
  return action === "record" || action === "excluded";
}

function replayOrder(history: ReadonlyArray<EpochRecord>, tie: boolean) {
  return tie
    ? [
        ...history.filter((entry) => !isEvidence(entry)),
        ...history.filter((entry) => isEvidence(entry)),
      ]
    : history.slice(
        Math.max(
          0,
          history.findIndex((entry) => isEvidence(entry)),
        ),
      );
}

function expectedEpoch(history: ReadonlyArray<EpochRecord>) {
  if (!history.some((entry) => isEvidence(entry))) {
    return undefined;
  }
  const last = history.findLastIndex((entry) => closes(entry));
  const live = history.slice(last + 1);
  const closing = history[last]?.event;
  const closed = closing?.type === "dismiss" ? "dismissed" : "resolved";
  const afterClosing = live.some(({ action }) => action !== "excluded") ? "reopened" : closed;
  const status = last === -1 ? "open" : afterClosing;
  return {
    status,
    records: live.filter(({ action }) => action === "record").length,
    excluded: live.filter(({ action }) => action === "excluded").length,
    ...expectedClosing(closing),
  };
}

function epochView(group: Group) {
  const { status, records, excluded, resolution, dismissal } = group;
  return { status, records, excluded, resolution, dismissal };
}

function epochSnapshots(actions: ReadonlyArray<EpochAction>, tie: boolean) {
  const history = actions.map((action, i) => epochFixture(action, i, tie));
  const spectator = signal({ n: 1, session: "spectator", fingerprint: "other group" });
  const otherGroup = groupId(spectator.owner, spectator.fingerprint);
  return history.map((_, index) => {
    const prefix = history.slice(0, index + 1);
    const events = prefix.map(({ event }) => event);
    const groups = deriveGroups([...events.toReversed(), spectator, ...events]);
    return {
      actual: groups.filter(({ id }) => id !== otherGroup).map((group) => epochView(group)),
      spectator: groups.filter(({ id }) => id === otherGroup).map((group) => epochView(group)),
      expected: [expectedEpoch(replayOrder(prefix, tie))].filter((epoch) => epoch !== undefined),
    };
  });
}

const timestampKinds = ["tied timestamps", "distinct timestamps"] as const;
const priorityKinds = ["tied recency", "different recency"] as const;

const lineageKinds = ["empty", "unknown", "partial", "complete"] as const;

function drawLive(tc: TestCase) {
  return {
    owner: tc.draw(sampledFrom(["pi-claude", "pi-core", "unattributed"]), "owner"),
    sameSession: tc.draw(booleans(), "repeat one session"),
    impact: tc.draw(sampledFrom(["blocked", "slowed"] as const), "impact"),
    coverage: tc.draw(sampledFrom(lineageKinds), "lineage coverage"),
    extra: tc.draw(
      arrays(sampledFrom(["child-a", "child-b", "grandchild"]), { maxSize: 5 }),
      "other sessions",
    ),
  };
}

function liveFixture({ owner, impact, coverage, sameSession, extra }: ReturnType<typeof drawLive>) {
  const fingerprint = "synthetic issue";
  const options = { owner, fingerprint };
  const sessions = coverage === "empty" ? [] : ["child-a", "child-b", "grandchild", ...extra];
  const known = { empty: 0, unknown: 0, partial: 2, complete: sessions.length }[coverage];
  const counted: ReadonlyArray<RecordEvent> = sessions.map((session, i) => {
    const meta = { ...options, n: i + 1, session: sameSession ? "child-a" : session };
    const event = i === 0 ? report({ ...meta, impact }) : signal(meta);
    const parentOrSelf = session === "grandchild" ? "child-a" : "parent";
    return i < known ? { ...event, parentOrSelf } : event;
  });
  const events = [
    ...counted,
    {
      ...signal({ ...options, n: 20, session: "not-counted", cause: "parallel-batch" }),
      parentOrSelf: "also-not-counted",
    },
  ];
  return { events, counted, blocked: counted.length > 0 && impact === "blocked" };
}

const rankCases = [
  "eligible slowed",
  "eligible blocked",
  "one counted session",
  "excluded only",
  "reserved owner",
] as const;

function rankCase(owner: string, sessions: number, blocked: boolean): (typeof rankCases)[number] {
  if (sessions === 0) {
    return "excluded only";
  }
  if (owner !== "pi-claude") {
    return "reserved owner";
  }
  if (sessions === 1) {
    return "one counted session";
  }
  return blocked ? "eligible blocked" : "eligible slowed";
}

function priorityFixture(n: number, tied: boolean) {
  const first = signal({ n: 1, session: "one", fingerprint: `first ${n}` });
  const later = signal({ n: 2, session: "two", fingerprint: `second ${n}` });
  const second = tied ? { ...later, at: first.at } : later;
  const excluded = signal({
    n: 3,
    session: "excluded",
    fingerprint: first.fingerprint,
    cause: "parallel-batch",
  });
  const firstId = groupId(first.owner, first.fingerprint);
  const secondId = groupId(second.owner, second.fingerprint);
  const idOrder = [firstId, secondId].toSorted();
  const expected = tied
    ? idOrder.map((id) => [id, first.at])
    : [
        [secondId, second.at],
        [firstId, first.at],
      ];
  return { first, second, excluded, expected };
}

function lineageKind(count: number, known: number): (typeof lineageKinds)[number] {
  if (count === 0) {
    return "empty";
  }
  if (known === 0) {
    return "unknown";
  }
  return known === count ? "complete" : "partial";
}

function rankProjection(events: ReadonlyArray<LedgerEvent>) {
  return deriveGroups(events).map(({ id, ready, rank }) => ({ id, ready, rank }));
}

describe("queue compatibility and ranking", () => {
  test("keeps the historical control ID and partitions distinct owner/fingerprint pairs", () => {
    assertHegel(settings, (tc) => {
      const owner = tc.draw(sampledFrom(["pi-skills", "pi-feedback"]), "other owner");
      const fingerprint = tc.draw(
        sampledFrom(["disk unavailable", "operation rejected"]),
        "other fingerprint",
      );
      const pairs = [
        signal({ n: 1, session: "a" }),
        signal({ n: 2, session: "b" }),
        signal({ n: 3, session: "a", owner }),
        signal({ n: 4, session: "a", fingerprint }),
      ];
      const groups = deriveGroups(tc.draw(permutations(pairs), "read order"));
      assert.equal(groups.length, 3);
      assert.equal(new Set(groups.map(({ id }) => id)).size, 3);
      const counts = new Map(groups.map((g) => [pairKey(g.owner, g.fingerprint), g.records]));
      assert.deepEqual(
        counts,
        new Map([
          [pairKey("pi-claude", "read: ENOENT"), 2],
          [pairKey("pi-claude", fingerprint), 1],
          [pairKey(owner, "read: ENOENT"), 1],
        ]),
      );
      const resolved = deriveGroups([...pairs, resolveEvent(5, historicalGroup)]);
      assert.equal(resolved.find((g) => g.id === historicalGroup)?.status, "resolved");
      assert.equal(resolved.filter((g) => g.status === "open").length, 2);
    });
  });

  test("replays counting epochs under copied controls, repeated controls and recurrences", async () =>
    reachRun(settings, [...recurrenceKinds, ...timestampKinds], (tc, hit) => {
      const recurrence = tc.draw(sampledFrom(recurrenceKinds), "first recurrence");
      const timestamps = tc.draw(sampledFrom(timestampKinds), "timestamps");
      const extra = tc.draw(arrays(sampledFrom(actionKinds), { maxSize: 6 }), "extra operations");
      const trace: ReadonlyArray<EpochAction> = [
        "resolve",
        "record",
        "reopen",
        "resolve",
        recurrence,
        "record",
        "reopen",
        "resolve",
        "resolve",
        "dismiss",
        recurrence,
        ...extra,
      ];
      for (const [i, { actual, spectator, expected }] of epochSnapshots(
        trace,
        timestamps === "tied timestamps",
      ).entries()) {
        assert.deepEqual(actual, expected, `epoch after operation ${i + 1}`);
        assert.deepEqual(spectator, [
          { status: "open", records: 1, excluded: 0, resolution: undefined, dismissal: undefined },
        ]);
      }
      hit(recurrence);
      hit(timestamps);
    }));

  test("computes readiness and exact rank from counted sessions, records and impact", async () =>
    reachRun(settings, rankCases, (tc, hit) => {
      const options = drawLive(tc);
      const { events, counted, blocked } = liveFixture(options);
      const sessions = new Set(counted.map(({ session }) => session)).size;
      const scenario = rankCase(options.owner, sessions, blocked);
      const ready = scenario.startsWith("eligible");
      const rank = sessions * counted.length * (1 + Number(blocked));
      expect(deriveGroups(events)).toMatchObject([
        { ready, rank, blocked, sessions, records: counted.length, excluded: 1 },
      ]);
      hit(scenario);
    }));

  test("makes an open group with an outside owner and two sessions ready", () => {
    expect(
      deriveGroups(
        [1, 2].map((n) => report({ n, session: `s-${n}`, owner: "external-extension" })),
      ),
    ).toMatchObject([{ ready: true }]);
  });

  test("uses counted recency and then group ID to break equal-rank ties", async () =>
    reachRun(settings, priorityKinds, (tc, hit) => {
      const timing = tc.draw(sampledFrom(priorityKinds), "recency");
      const n = tc.draw(integers({ minValue: 1, maxValue: 50 }), "fingerprint variant");
      const { first, second, excluded, expected } = priorityFixture(n, timing === "tied recency");
      const order = tc.draw(permutations([first, second, excluded]), "read order");
      assert.deepEqual(
        deriveGroups(order).map(({ id, lastAt }) => [id, lastAt]),
        expected,
      );
      hit(timing);
    }));

  test("counts distinct known direct lineage among live, counted records only", async () =>
    reachRun(settings, lineageKinds, (tc, hit) => {
      const options = drawLive(tc);
      const { events, counted } = liveFixture(options);
      const lineage = counted
        .map(({ parentOrSelf }) => parentOrSelf)
        .filter((id) => id !== undefined);
      const unlinked = events.map(({ parentOrSelf: _ignored, ...event }) => event);
      const scenario = lineageKind(counted.length, lineage.length);
      const distinct = new Set(lineage).size;
      const expected = { empty: 0, unknown: null, complete: distinct, partial: distinct }[scenario];
      expect(deriveGroups(events)).toMatchObject([
        { parentOrSelfRecords: lineage.length, parentOrSelfSessions: expected },
      ]);
      assert.deepEqual(rankProjection(events), rankProjection(unlinked));
      hit(scenario);
    }));
});
