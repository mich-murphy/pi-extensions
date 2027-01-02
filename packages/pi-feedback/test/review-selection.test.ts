import { describe, expect, test } from "vitest";
import { deriveGroups } from "../queue.ts";
import { awaitsReview } from "../review.ts";
import { selectCandidate, sessionCreatedAt } from "../triage-select.ts";
import {
  BASE_TIME,
  G,
  calls,
  createLedger,
  dismiss,
  excluded,
  reopen,
  report,
  resolve,
  rowAt,
  rowId,
  sessionId,
  signal,
  triage,
  user,
} from "./support/index.ts";

const READY = [signal(1, "a", { toolCallId: "read-1" }), signal(2, "b")];
const RIVAL = "8108d5694a89";

describe("review selection", () => {
  test("takes the highest ready eligible group unless a different eligible ID is requested", () => {
    const rival = [
      signal(3, "a", { fingerprint: "read: EACCES" }),
      signal(4, "b", { fingerprint: "read: EACCES" }),
    ];
    const unowned = signal(9, "c", { owner: "unattributed" });
    const rows = [...READY, unowned];
    expect(selectCandidate(rows)).toMatchObject({ group: { id: G }, why: "ready" });
    expect(awaitsReview(rows)).toBe(true);
    expect(selectCandidate(rows, RIVAL)).toBeUndefined();
    expect(selectCandidate(rows, "000000000000")).toBeUndefined();
    expect(selectCandidate([unowned])).toBeUndefined();
    const both = [...rows, ...rival];
    expect(selectCandidate(both)?.group.id).toBe(RIVAL);
    expect(selectCandidate(both, G)?.group.id).toBe(G);
    const blocked = report(5, "a", { impact: "blocked", toolCallIds: ["missing", "read-1"] });
    expect(selectCandidate([...both, blocked])).toMatchObject({
      group: { id: G, records: 2, sessions: 2, blocked: true, linkedReports: [rowId(5)] },
      why: "ready",
    });
    expect(selectCandidate([...both, { ...blocked, session: "elsewhere" }])?.group.id).toBe(RIVAL);
    const suppressed = [...both, triage(6, RIVAL)];
    expect(selectCandidate(suppressed)).toMatchObject({ group: { id: G }, why: "ready" });
    expect(selectCandidate(suppressed, RIVAL)).toBeUndefined();
    expect(awaitsReview(suppressed)).toBe(true);
    expect(awaitsReview([unowned, user(10, "b")])).toBe(false);
  });

  test("selects a group despite old call rows and emits no rates", () => {
    const rows = [...READY, calls(3, "a")];
    expect(deriveGroups(rows)).toStrictEqual(deriveGroups(READY));
    const selected = selectCandidate(rows);
    expect(selected).toMatchObject({ group: { id: G } });
    expect(selected?.group).not.toHaveProperty("rate");
    expect(selected?.group).not.toHaveProperty("rateBeforeResolve");
  });

  test.each([resolve(3), dismiss(3)])("requires two new counted sessions after $type", (close) => {
    const single = [...READY, close, signal(4, "a"), signal(5, "a")];
    expect(selectCandidate(single, G)).toBeUndefined();
    expect(awaitsReview(single)).toBe(false);
    const regressed = [...single, signal(6, "b")];
    expect(selectCandidate(regressed)).toMatchObject({
      group: { id: G, records: 3, sessions: 2 },
      why: "regressed",
    });
    expect(awaitsReview(regressed)).toBe(true);
  });

  test.each([
    { label: "older", id: sessionId(2).toUpperCase(), expected: undefined },
    { label: "equal", id: sessionId(3), expected: undefined },
    { label: "later", id: sessionId(4), expected: G },
    { label: "version 4", id: "01a21000-8802-4000-8000-000000000002", expected: G },
    { label: "non RFC variant", id: "01a21000-8802-7000-c000-000000000002", expected: G },
    { label: "outside four-digit years", id: sessionId(2, Date.UTC(10_000, 0, 1)), expected: G },
  ])("uses the creation time of the session ID for suppression: $label", ({ id, expected }) => {
    expect(selectCandidate([signal(4, id), triage(3), ...READY])?.group.id).toBe(expected);
  });

  test("decodes the final millisecond in year 9999 from any RFC variant", () => {
    expect(sessionCreatedAt("e677d21f-dbff-7000-B000-000000000002")).toBe(
      "9999-12-31T23:59:59.999Z",
    );
  });

  test.each([
    { kind: "calls", early: calls(2, "c", { id: rowId(8) }) },
    { kind: "excluded signal", early: excluded(2, "c", { id: rowId(8) }) },
    { kind: "other group's signal", early: signal(2, "c", { id: rowId(8), owner: "pi-skills" }) },
    { kind: "model report", early: report(2, "c", { id: rowId(8) }) },
    { kind: "user report", early: user(2, "c", { id: rowId(8) }) },
  ])(
    "uses an earlier $kind row even when it appears after the later write in the input",
    ({ early }) => {
      const rows = [signal(4, "c"), triage(3), ...READY];
      expect(selectCandidate(rows)?.group.id).toBe(G);
      expect(selectCandidate([...rows, early])).toBeUndefined();
    },
  );

  test.each(["dry-run", "invalid-verdict", "gates-failed"] as const)(
    "does not let a %s verdict suppress or supersede a decision",
    (outcome) => {
      const later = triage(5, G, { outcome });
      expect(selectCandidate([...READY, later])?.group.id).toBe(G);
      const earlier = triage(3, G, {
        verdict: {
          decision: "not-ours",
          belongsTo: "outside-service",
          reason: "not our extension",
        },
      });
      const settled = triage(6, G, { outcome: "pr-opened" });
      expect(selectCandidate([later, ...READY, earlier])).toBeUndefined();
      expect(selectCandidate([settled, signal(4, "c"), later, ...READY, earlier])).toBeUndefined();
      expect(selectCandidate([settled, signal(7, "d"), later, ...READY, earlier])?.group.id).toBe(
        G,
      );
    },
  );

  test.each([
    { mode: "later than verdict", at: 4, decisionAt: 3, expected: G },
    { mode: "tied with verdict", at: 3, decisionAt: 3, expected: undefined },
    { mode: "earlier than verdict", at: 3, decisionAt: 4, expected: undefined },
  ])("honors a reopen of an already-open group $mode", ({ at, decisionAt, expected }) => {
    expect(
      selectCandidate([
        ...READY,
        triage(6, G, { at: rowAt(decisionAt) }),
        reopen(5, G, { at: rowAt(at) }),
      ])?.group.id,
    ).toBe(expected);
  });

  test("does not honor a reopen before the first evidence", () => {
    const rows = [triage(1), signal(3, sessionId(0)), signal(4, sessionId(8, BASE_TIME - 1))];
    expect(selectCandidate([...rows, reopen(2)])).toBeUndefined();
    expect(selectCandidate([...rows, reopen(5)])).toMatchObject({ group: { id: G }, why: "ready" });
  });

  test("only an actual report reopen lifts an older verdict for recurring old sessions", () => {
    const base = [...READY, triage(3), resolve(4)];
    const outside = excluded(5, "a", { toolCallId: "call-1" });
    const linked = report(6, "a", { toolCallIds: ["call-1"] });
    const recurrence = [signal(7, "a"), signal(8, "b")];
    expect(selectCandidate([...base, outside, ...recurrence])).toBeUndefined();
    expect(selectCandidate([...base, outside, linked, ...recurrence])).toMatchObject({
      group: { id: G, linkedReports: [rowId(6)] },
      why: "regressed",
    });
    const linkedUser = user(6, "a", { toolCallIds: ["call-1"] });
    expect(deriveGroups([...base, outside, linkedUser])).toMatchObject([
      {
        id: G,
        status: "reopened",
        records: 0,
        sessions: 0,
        excluded: 1,
        userReports: [rowId(6)],
        linkedReports: [],
      },
    ]);
    expect(selectCandidate([...base, outside, linkedUser, ...recurrence])).toMatchObject({
      group: { id: G, records: 2, sessions: 2, userReports: [rowId(6)], linkedReports: [] },
      why: "regressed",
    });
    expect(
      selectCandidate([...base, report(5, "a", { fingerprint: "read: ENOENT" }), signal(6, "b")]),
    ).toMatchObject({ group: { id: G, records: 2 }, why: "regressed" });
    expect(
      selectCandidate([
        ...base,
        signal(5, "a"),
        report(6, "a", { fingerprint: "read: ENOENT" }),
        signal(7, "b"),
      ]),
    ).toBeUndefined();
  });

  test("keeps later-session member evidence after a subsequent close", () => {
    expect(
      selectCandidate([
        ...READY,
        triage(3),
        signal(4, "z"),
        resolve(5),
        signal(6, "a"),
        signal(7, "b"),
      ]),
    ).toMatchObject({ group: { id: G, records: 2, sessions: 2 }, why: "regressed" });
  });

  test("uses actual member records instead of the fingerprint of a linked report", () => {
    const rows = [
      ...READY,
      triage(3),
      signal(4, "z", { owner: "pi-skills", fingerprint: "read: EACCES", toolCallId: "call-1" }),
    ];
    const linked = report(5, "z", { fingerprint: "read: ENOENT", toolCallIds: ["call-1"] });
    expect(selectCandidate([...rows, linked], G)).toBeUndefined();
    expect(deriveGroups([...rows, linked])).toMatchObject([
      { id: G, records: 2, linkedReports: [] },
      { id: "131aff05b96e", records: 1, linkedReports: [rowId(5)] },
    ]);
    expect(
      selectCandidate([...rows, report(5, "z", { fingerprint: "read: ENOENT" })], G),
    ).toMatchObject({ group: { id: G, records: 3, sessions: 3 }, why: "ready" });
  });

  test("preserves legacy decision rows without changing raw groups", async () => {
    const ledger = await createLedger();
    const rows = [
      ...READY,
      triage(3, G, {
        verdict: {
          decision: "cannot-reproduce",
          tried: "ran the pi-peers tests",
          missing: "whether the recipient restarted",
        },
      }),
      triage(4, G, { outcome: "dry-run" }),
    ];
    await ledger.writeRows(rows);
    const { events, skipped } = await ledger.read();
    expect({ events, skipped }).toStrictEqual({ events: rows, skipped: 0 });
    expect(deriveGroups(events)).toStrictEqual(deriveGroups(READY));
    expect(selectCandidate(events)).toBeUndefined();
    expect(awaitsReview(events)).toBe(false);
  });
});
