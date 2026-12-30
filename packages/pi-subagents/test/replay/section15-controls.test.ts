import { describe, expect, test } from "vitest";
import { TEXT } from "../../contract.ts";
import { deliveryDefects, expectedReportText } from "../fixtures/delivery-oracle.ts";
import type { Disposition, Inbox, Sent } from "../fixtures/delivery-oracle.ts";
import { recoveredDeliveryDefects } from "./report-recovery.ts";
import {
  exitedSteerDefects,
  heldTranscriptDefects,
  pendingDefects,
  progressDefects,
  reportLoopDefects,
  stopPolicyDefects,
} from "./run-observation.ts";
import { section15Case } from "./section15-case.ts";
import { restoreDefects } from "./section15-schedule.ts";

const report = { id: "report:q2", text: "the saved report" };
const first = { ...report, user: true, first: true } as const;
const none = { reserved: 0, relocated: 0, started: 0 };
const question = { text: "Q#1;", pending: true, held: false };
const bothStopPolicies = ["quiet", "user"] as const;

function namedInboxes(actual: "older" | "newer") {
  const input = {
    id: "q1",
    text: '<sender kind="conversation" conversation="owner" name="main"/>\nQ#1;',
  };
  const outcome = { state: "answered", text: "from current holder" } as const;
  const generated = { id: "report:q1", text: expectedReportText(actual, "same", outcome) };
  const sent: Sent = { id: "q1", text: "Q#1;", from: "main", to: "newer", wait: false };
  const endings = new Map<string, Disposition>([[sent.text, { part: "first", outcome }]]);
  const inboxes = new Map<string, Inbox>([
    ["main", { conversation: "owner", entries: [generated] }],
    ["older", { conversation: "older", name: "same", entries: actual === "older" ? [input] : [] }],
    ["newer", { conversation: "newer", name: "same", entries: actual === "newer" ? [input] : [] }],
  ]);
  return deliveryDefects([sent], endings, inboxes);
}

describe("section 15 paired scorer controls", () => {
  test("a held report is absent until a run", () => {
    expect(heldTranscriptDefects([])).toStrictEqual([]);
    expect(heldTranscriptDefects([report])).toStrictEqual([
      "report:q2: held report entered transcript without a wake",
    ]);
  });

  test("counts first prompts as well as inserted reports", () => {
    expect(reportLoopDefects([first])).toStrictEqual([]);
    expect(reportLoopDefects([report, first])).toStrictEqual([
      "report:q2: duplicate report delivery including first prompts",
    ]);
  });

  test("Restore is not a wake, including on a deferred timer", () => {
    expect(restoreDefects(2, 2)).toStrictEqual([]);
    expect(restoreDefects(2, 3)).toHaveLength(1);
  });

  test("does not hide any over-budget counter behind the absence of child launches", () => {
    expect(progressDefects("A", { reserved: 25, relocated: 25, started: 25 }, 25)).toStrictEqual(
      [],
    );
    expect(progressDefects("A", { ...none, reserved: 3, relocated: 3 }, 2)).toStrictEqual([
      "A: no progress: 3 runs for a budget of 2 (reserved 3, relocated 3, started 0)",
    ]);
  });

  test("a long legitimate trace with 24 sequential wakes stays within its own bound", async () => {
    const result = await section15Case({ kind: "progress", fault: "none", waiters: 3, cycles: 24 });
    expect(result).toMatchObject({
      defects: [],
      policy: [],
      operations: { reservations: 26, relocations: 26, launches: 26 },
    });
  });

  test("only an allowed hold can leave a caller pending", () => {
    expect(
      pendingDefects([
        { ...question, held: true },
        { ...question, pending: false },
      ]),
    ).toStrictEqual([]);
    expect(pendingDefects([question])).toStrictEqual([
      "Q#1;: caller stranded without a legal hold",
    ]);
  });

  test("offers to an already-exited child are rejected", () => {
    expect(exitedSteerDefects([])).toStrictEqual([]);
    expect(exitedSteerDefects([report])).toStrictEqual([
      "report:q2: steered to a child that already exited",
    ]);
  });

  test("distinguishes identical display names by conversation in questions and reports", () => {
    expect(namedInboxes("newer")).toStrictEqual([]);
    expect(namedInboxes("older")).toContain(
      "Q#1;: missing exact answered report from newer to main",
    );
  });

  test("a taken report survives settlement retry without repeating or dropping the next report", async () => {
    const result = await section15Case({
      kind: "report-recovery",
      boundary: "save-close",
      first: true,
      retryFailures: 1,
    });
    expect(result).toMatchObject({
      defects: [],
      operations: { takenAsFirst: 1, reopened: 1, rejectedEndingSaves: 2 },
    });
    const later = { id: "report:q3", text: "later unread" };
    expect(recoveredDeliveryDefects(report.id, later.id, [first, later], [])).toStrictEqual([]);
    expect(recoveredDeliveryDefects(report.id, later.id, [first, first, later], [])).toHaveLength(
      2,
    );
    expect(recoveredDeliveryDefects(report.id, later.id, [first], [later.id])).toHaveLength(2);
  });

  test("recovery reports an interruption rather than an unsaved launch failure", () => {
    const outcome = { state: "failed", text: TEXT.interrupted } as const;
    const failure = { id: "report:q1", text: expectedReportText("a", "A", outcome) };
    const wrong = {
      ...failure,
      text: expectedReportText("a", "A", { ...outcome, text: TEXT.failed(TEXT.notStarted) }),
    };
    const sent: Sent = { id: "q1", text: "Q#1;", from: "main", to: "a", wait: false };
    const expected = new Map<string, Disposition>([
      [sent.text, { part: "start", outcome, unread: true }],
    ]);
    const score = (entry: typeof failure) =>
      deliveryDefects(
        [sent],
        expected,
        new Map<string, Inbox>([
          ["main", { conversation: "owner", entries: [entry] }],
          ["a", { conversation: "a", name: "A", entries: [] }],
        ]),
      );
    expect(score(failure)).toStrictEqual([]);
    expect(score(wrong)).toContain("Q#1;: missing exact failed report from a to main");
  });

  test("a later stop's policy cannot override the first", () => {
    expect(stopPolicyDefects("quiet", report, [])).toStrictEqual([]);
    expect(stopPolicyDefects("quiet", report, [report])).toHaveLength(1);
    expect(stopPolicyDefects("user", report, [report])).toStrictEqual([]);
    expect(stopPolicyDefects("user", report, [])).toHaveLength(1);
  });

  test.each(bothStopPolicies)(
    "%s Stop keeps its policy through the other cutoff",
    async (policy) => {
      const result = await section15Case({
        kind: "stops",
        first: policy,
        failSecond: true,
        wake: true,
      });
      expect(result).toMatchObject({ defects: [], operations: { secondSaveRejected: 1, woke: 1 } });
    },
  );
});
