import { describe, expect, test } from "vitest";
import type { OwedMessage } from "../../contract.ts";
import { TEXT } from "../../contract.ts";
import {
  deliveryDefects,
  publicationDefects,
  savedQuestionDefects,
  settleQuestion,
} from "../fixtures/delivery-oracle.ts";
import type { Disposition, Inbox, Received, Sent } from "../fixtures/delivery-oracle.ts";

const first = { text: "Q#1;", id: "1", from: "main", to: "A", wait: false, ok: true };
const second = { ...first, text: "Q#2;", id: "2" };
const answer = { part: "first", outcome: { state: "answered", text: "R#1;" } } as const;
const failure = {
  part: "first",
  outcome: { state: "failed", text: "Failed: other question" },
} as const;
const input = (msg: typeof first): Received => ({
  id: msg.id,
  text: `<sender kind="conversation" conversation="parent" name="main"/>\n${msg.text}`,
});
const report = (
  text = answer.outcome.text as string,
  name = "A",
  conversation = "a",
  state = "answered",
) => ({
  id: "report:1",
  text: `<sender kind="subagent" conversation="${conversation}" name="${name}" outcome="${state}"/>\n${text}`,
});
const score =
  (
    sent: Array<Sent>,
    endings: Array<[string, Disposition]>,
    a: Array<Received>,
    main: Array<Received> = [],
    b: Array<Received> = [],
    checks?: Parameters<typeof deliveryDefects>[3],
  ) =>
  () =>
    deliveryDefects(
      sent,
      new Map(endings),
      new Map<string, Inbox>([
        ["main", { conversation: "parent", entries: main }],
        ["A", { conversation: "a", entries: a }],
        ["B", { conversation: "b", entries: b }],
      ]),
      checks,
    );
const abort = { error: "It ended without an answer (aborted)." };
const wait = { ...first, wait: true };
const cancelled = { ...wait, cancelled: true, got: abort };
const secondReport = { ...report(), id: "report:2" };
const sibling = { ...first, from: "B" };
const siblingInput = {
  ...input(first),
  text: '<sender kind="conversation" conversation="b" name="B"/>\nQ#1;',
};
const siblingWait = { ...sibling, wait: true, got: { text: answer.outcome.text } };
const anotherSibling = { ...second, from: "B" };
const anotherSiblingInput = {
  ...siblingInput,
  id: "2",
  text: siblingInput.text.replace("Q#1;", "Q#2;"),
};
const failedSiblings: Array<[string, Disposition]> = [
  [sibling.text, failure],
  [anotherSibling.text, failure],
];
const failedFirst = report(failure.outcome.text, "A", "a", "failed");
const failedSecond = { ...failedFirst, id: "report:2" };
const wake = { ...second, to: "B", wait: true, got: { text: answer.outcome.text } };
const order = [{ name: "B", before: "report:Q#1;", after: "Q#2;" }];
const both: Array<[string, Disposition]> = [
  [first.text, answer],
  [second.text, answer],
];

describe("delivery oracle controls", () => {
  test.each([
    [
      "reordered",
      score([first, second], both, [input(second), input(first)], [report()]),
      "input order/count",
    ],
    [
      "a reopened held wait generating a report",
      score([cancelled, second], both, [input(first), input(second)], [report(), secondReport]),
      "unexpected reports",
    ],
    [
      "a missing report alongside a cancelled wait",
      score([cancelled, second], both, [input(first), input(second)]),
      "Q#2;: missing exact answered report",
    ],
    [
      "a cancelled waiter alone must not generate a report",
      score([cancelled], both, [input(first)], [report()]),
      "unexpected reports",
    ],
    [
      "a live main wait replacing another question’s report",
      score([{ ...wait, got: { text: answer.outcome.text } }, second], both, [
        input(first),
        input(second),
      ]),
      "Q#2;: missing exact answered report from A to main",
    ],
    [
      "a live helper waiter suppressing another question’s report",
      score([siblingWait, anotherSibling], both, [siblingInput, anotherSiblingInput]),
      "Q#2;: missing exact answered report from A to B",
    ],
    [
      "a live helper waiter getting a report of its own",
      score(
        [siblingWait, anotherSibling],
        both,
        [siblingInput, anotherSiblingInput],
        [],
        [report(), secondReport],
      ),
      "B: 1 unexpected reports",
    ],
    [
      "siblings' reports reordered within a settlement",
      score(
        [sibling, anotherSibling],
        failedSiblings,
        [siblingInput, anotherSiblingInput],
        [],
        [failedSecond, failedFirst],
      ),
      "report:Q#1; must precede report:Q#2;",
    ],
    [
      "a held report reordered after the wake-up question",
      score([sibling, wake], both, [siblingInput], [], [input(wake), report()], { order }),
      "report:Q#1; must precede Q#2;",
    ],
    [
      "main report represented as a plain user entry",
      score([first], both, [input(first)], [{ text: report().text, user: true, first: true }]),
      "missing exact answered report",
    ],
    [
      "child report represented as a later plain user entry",
      score([sibling], both, [siblingInput], [], [{ text: report().text, user: true }]),
      "missing exact answered report",
    ],
    ["no ending or report", score([first], [], [input(first)]), "no terminal disposition"],
    [
      "wrong helper",
      score([first], both, [input(first)], [report(answer.outcome.text, "B", "b")]),
      "missing exact answered report",
    ],
    [
      "wrong conversation",
      score([first], both, [input(first)], [report(answer.outcome.text, "A", "b")]),
      "missing exact answered report",
    ],
    [
      "extra recipient",
      score([first], both, [input(first)], [report()], [report()]),
      "B: 1 unexpected reports",
    ],
    [
      "truncated",
      score([first], both, [input(first)], [report("R#1")]),
      "missing exact answered report",
    ],
    [
      "unsolicited cancellation",
      score([{ ...wait, got: abort }], both, [input(first)]),
      "wrong waited answer",
    ],
    [
      "unrelated failure excuses loss",
      score(
        [first, second],
        [[first.text, failure]],
        [input(first)],
        [report(failure.outcome.text, "A", "a", "failed")],
      ),
      "Q#2;: no terminal disposition",
    ],
    [
      "failure belongs to a different question",
      score(
        [first, second],
        [
          [first.text, failure],
          [second.text, failure],
        ],
        [input(first), input(second)],
        [
          report(failure.outcome.text, "A", "a", "failed"),
          { ...report(failure.outcome.text, "A", "a", "failed"), id: "report:3" },
        ],
      ),
      "Q#2;: missing exact failed report",
    ],
    [
      "reopen excuses loss",
      score(
        [first, second],
        [
          [first.text, { ...failure, unread: true }],
          [second.text, { ...failure, unread: true }],
        ],
        [],
        [report(failure.outcome.text, "A", "a", "failed")],
      ),
      "Q#2;: missing exact failed report",
    ],
  ] as const)("rejects %s", (_name, defects, expected) => {
    expect(defects().join("\n")).toContain(expected);
  });

  test.each([
    [
      "a reopened held wait does not take another question’s report",
      score([cancelled, second], both, [input(first), input(second)], [secondReport]),
    ],
    [
      "a separate reporting question shares an answer with a cancelled waiter",
      score([cancelled, second], both, [input(first), input(second)], [secondReport]),
    ],
    [
      "a live main waiter gets the answer and the other question gets a report",
      score(
        [{ ...wait, got: { text: answer.outcome.text } }, second],
        both,
        [input(first), input(second)],
        [secondReport],
      ),
    ],
    [
      "a live helper waiter gets the answer and the other question gets a report",
      score(
        [siblingWait, anotherSibling],
        both,
        [siblingInput, anotherSiblingInput],
        [],
        [secondReport],
      ),
    ],
    [
      "siblings' reports in settlement order",
      score(
        [sibling, anotherSibling],
        failedSiblings,
        [siblingInput, anotherSiblingInput],
        [],
        [failedFirst, failedSecond],
      ),
    ],
    [
      "a held report before the wake-up question",
      score(
        [sibling, wake],
        both,
        [siblingInput],
        [],
        [{ text: report().text, user: true, first: true }, input(wake)],
        { order },
      ),
    ],
    [
      "no report order is imposed across independent sibling settlements",
      score(
        [sibling, anotherSibling],
        [
          [sibling.text, failure],
          [anotherSibling.text, { ...failure, part: "other" }],
        ],
        [siblingInput, anotherSiblingInput],
        [],
        [failedSecond, failedFirst],
      ),
    ],
    [
      "FIFO and one shared answer",
      score([first, second], both, [input(first), input(second)], [report()]),
    ],
    ["a main report has its durable ID", score([first], both, [input(first)], [report()])],
    [
      "matched unread failure",
      score(
        [first],
        [[first.text, { ...failure, unread: true }]],
        [],
        [report(failure.outcome.text, "A", "a", "failed")],
      ),
    ],
    [
      "structured reply",
      score(
        [{ ...wait, reply: true, got: { result: { value: 3 } } }],
        [[first.text, { ...answer, outcome: { ...answer.outcome, reply: { value: 3 } } }]],
        [input(first)],
      ),
    ],
    [
      "explicit cancellation",
      score([{ ...wait, cancelled: true, got: abort }], both, [input(first)]),
    ],
    ["archived waiter", score([{ ...wait, got: abort }], [[first.text, "withdrawn"]], [])],
    ["held waiter", score([wait], [[first.text, "held"]], [])],
  ] as const)("accepts %s", (_name, defects) => {
    expect(defects()).toStrictEqual([]);
  });
});

const structured = { ...cancelled, reply: true };
const live = { ...second, wait: true, got: { text: answer.outcome.text } };
const structuredEnding = { ...answer, outcome: { ...answer.outcome, reply: { count: 1 } } };
const structuredBoth: Array<[string, Disposition]> = [
  [first.text, structuredEnding],
  [second.text, structuredEnding],
];
const jsonOnly = report('{"count":1}');
const mainToB = { ...wake, text: "Q#3;", id: "3" };
const firstToB = { ...wake, text: "Q#2;", id: "2" };
const mixedOrder = [
  { name: "B", before: "Q#2;", after: "report:Q#1;" },
  { name: "B", before: "report:Q#1;", after: "Q#3;" },
];
const prefix = (entries: Array<Received>) =>
  score(
    [sibling, firstToB, mainToB],
    [...both, [mainToB.text, answer]],
    [siblingInput],
    [],
    entries,
    { order: mixedOrder },
  );

describe("structured recovery and mixed held prefix controls", () => {
  test.each([
    [
      "a structured reopened wait is read but nobody is told",
      score([structured, live], structuredBoth, [input(first), input(second)]),
    ],
    [
      "a held question before a sibling report before the wake",
      prefix([input(firstToB), report(), input(mainToB)]),
    ],
  ] as const)("accepts %s", (_name, defects) => {
    expect(defects()).toStrictEqual([]);
  });
  test.each([
    [
      "a structured reopened wait publishing JSON",
      score([structured, live], structuredBoth, [input(first), input(second)], [jsonOnly]),
      "unexpected reports",
    ],
    [
      "a report swapped with the held question before it",
      prefix([report(), input(firstToB), input(mainToB)]),
      "Q#2; must precede report:Q#1;",
    ],
  ] as const)("rejects %s", (_name, defects, expected) => {
    expect(defects().join("\n")).toContain(expected);
  });
});

const row5Text =
  "Failed: the subagent finished its one-time task and was archived before reading this message.";
const row1 = settleQuestion({
  part: "first",
  established: answer,
  archive: true,
  stop: true,
  closed: true,
  onceEnded: true,
});
const row2 = settleQuestion({ part: "first", archive: true, stop: true, onceEnded: true });
const row3 = settleQuestion({ part: "first", held: true, closed: true, onceEnded: true });
const row4 = settleQuestion({
  part: "first",
  closed: true,
  onceEnded: true,
});
const row5 = settleQuestion({ part: "first", onceEnded: true });
const row6 = settleQuestion({ part: "first" });
const withRow = ({
  disposition,
}: ReturnType<typeof settleQuestion>): Array<[string, Disposition]> =>
  disposition === undefined ? [] : [[first.text, disposition]];
const heldPersisted = new Map([
  [
    first.id,
    {
      id: first.id,
      text: input(first).text,
      from: { kind: "main", conversation: "parent" },
      to: { kind: "subagent", conversation: "a", name: "A" },
      answer: "report",
      held: true,
    } as const,
  ],
]);

const durableInboxes = new Map<string, Inbox>([
  ["main", { conversation: "parent", entries: [] }],
  ["A", { conversation: "a", entries: [] }],
]);
const durable = (saved: typeof heldPersisted) =>
  savedQuestionDefects([first], new Map(withRow(row3)), saved, durableInboxes);

const rowControls = [
  [
    1,
    row1,
    score([first], withRow(row1), [input(first)], [report()]),
    score([first], withRow(row1), [input(first)]),
    "missing exact answered report",
  ],
  [
    2,
    row2,
    score([first], withRow(row2), []),
    score([first], withRow(row2), [input(first)]),
    "input order/count",
  ],
  [3, row3, () => durable(heldPersisted), () => durable(new Map()), "held question was not saved"],
  [
    4,
    row4,
    score([first], withRow(row4), [], [report(TEXT.interrupted, "A", "a", "failed")]),
    score([first], withRow(row4), []),
    "missing exact failed report",
  ],
  [
    5,
    row5,
    score([first], withRow(row5), [], [report(row5Text, "A", "a", "failed")]),
    score([first], withRow(row5), [], [report(TEXT.interrupted, "A", "a", "failed")]),
    "missing exact failed report",
  ],
  [
    6,
    row6,
    score([first], [[first.text, { ...answer, part: "next" }]], [input(first)], [report()]),
    score([first], withRow(row6), []),
    "no terminal disposition",
  ],
] as const;

describe("section 13 model controls", () => {
  test.each(rowControls)(
    "row %i distinguishes a valid and a faulty trace",
    (row, decision, good, bad, expected) => {
      expect(decision.row).toBe(row);
      expect(good()).toStrictEqual([]);
      expect(bad().join("\n")).toContain(expected);
    },
  );
  test("a live waiter gets the exact row 5 error inline", () => {
    const good = score([{ ...wait, got: { error: row5Text } }], withRow(row5), []);
    const bad = score([{ ...wait, got: abort }], withRow(row5), []);
    expect(good()).toStrictEqual([]);
    expect(bad()).toStrictEqual(["Q#1;: wrong waited answer"]);
  });
  test("a waiter gone on close does not get an interruption report", () => {
    const vanished = { ...wait, cancelled: true, got: abort };
    const good = score([vanished], withRow(row4), []);
    const bad = score(
      [vanished],
      withRow(row4),
      [],
      [report(TEXT.interrupted, "A", "a", "failed")],
    );
    expect(good()).toStrictEqual([]);
    expect(bad()).toStrictEqual(["main: 1 unexpected reports"]);
  });
});

const heldTask: OwedMessage = {
  id: first.id,
  text: input(first).text,
  from: { kind: "main", conversation: "parent" },
  to: { kind: "subagent", name: "A", conversation: "a" },
  answer: "wait",
  task: { reply: true, archive: true },
  held: true,
};
const heldCorruptions: ReadonlyArray<readonly [string, Partial<OwedMessage>]> = [
  ["sender", { from: { kind: "main", conversation: "other" } }],
  ["receiver", { to: { kind: "subagent", name: "A", conversation: "other" } }],
  ["text", { text: `${heldTask.text} changed` }],
  ["answer mode", { answer: "report" }],
  ["reply task setting", { task: { reply: false, archive: true } }],
  ["archive task setting", { task: { reply: true, archive: false } }],
];
const heldScore = (actual: OwedMessage) =>
  savedQuestionDefects(
    [{ ...wait, task: { reply: true, archive: true } }],
    new Map(withRow(row3)),
    new Map([[first.id, actual]]),
    durableInboxes,
  );
const jsonAnswer: Disposition = {
  part: "last",
  outcome: { state: "answered", text: "closing text", reply: { ok: true } },
};
const liveSchema = { ...wait, reply: true, got: { result: { ok: true } } };
const reportToB: OwedMessage = {
  id: "report:1",
  from: { kind: "subagent", name: "A", conversation: "a" },
  to: { kind: "subagent", name: "B", conversation: "b" },
  text: failedFirst.text,
  answer: "none",
};
const writeToB = { to: "b", entry: failedFirst };

const scoreDifferentParts = (reports: Array<Received>) =>
  score(
    [liveSchema, second],
    [
      [first.text, jsonAnswer],
      [second.text, answer],
    ],
    [input(first), input(second)],
    reports,
  )();
const scoreSamePart = (reports: Array<Received>) =>
  score(
    [liveSchema, second],
    [
      [first.text, jsonAnswer],
      [second.text, jsonAnswer],
    ],
    [input(first), input(second)],
    reports,
  )();

describe("section 14 model controls", () => {
  test.each(heldCorruptions)("held question comparison detects a changed %s", (_field, changed) => {
    expect(heldScore(heldTask)).toStrictEqual([]);
    expect(heldScore({ ...heldTask, ...changed })).toStrictEqual([
      "Q#1;: held question was not saved intact",
    ]);
  });

  test("live schema JSON leaves the earlier text report owed", () => {
    expect(scoreDifferentParts([secondReport])).toStrictEqual([]);
    expect(scoreDifferentParts([])).toStrictEqual([
      "Q#2;: missing exact answered report from A to main",
    ]);
  });

  test("live schema JSON leaves the same part’s text report owed", () => {
    expect(scoreSamePart([{ ...report("closing text"), id: "report:2" }])).toStrictEqual([]);
    expect(scoreSamePart([])).toStrictEqual(["Q#2;: missing exact answered report from A to main"]);
  });

  test("never-launched failures are inline, not left held", () => {
    const ending: Disposition = { ...failure, unread: true };
    expect(
      score([{ ...wait, got: { error: failure.outcome.text } }], [[first.text, ending]], [])(),
    ).toStrictEqual([]);
    expect(score([wait], [[first.text, ending]], [])()).toStrictEqual([
      "Q#1;: wrong waited answer",
    ]);
    expect(durable(heldPersisted)).toStrictEqual([]);
    expect(
      savedQuestionDefects([first], new Map([[first.text, ending]]), heldPersisted, durableInboxes),
    ).toStrictEqual(["Q#1;: settled question is still owed"]);
  });

  test("repeat publication may use the saved decision, not a provisional or changed one", () => {
    const savedWrite = { ...writeToB, saved: reportToB };
    expect(publicationDefects([savedWrite, savedWrite])).toStrictEqual([]);
    expect(publicationDefects([{ ...writeToB, saved: undefined }, savedWrite])).toHaveLength(1);
    expect(
      publicationDefects([{ ...savedWrite, entry: { ...failedFirst, text: TEXT.interrupted } }]),
    ).toHaveLength(1);
    expect(
      score([sibling], [[first.text, failure]], [siblingInput], [], [failedFirst])(),
    ).toStrictEqual([]);
    expect(
      score([sibling], [[first.text, failure]], [siblingInput], [], [failedFirst, failedFirst])(),
    ).toContain("B: duplicate delivery IDs");
  });

  test("an earlier held report must stay ahead of a later report across senders", () => {
    const third = { ...anotherSibling, to: "C" };
    const cReport = { ...report("later text", "C", "c"), id: "report:2" };
    const evaluate = (entries: Array<Received>) =>
      deliveryDefects(
        [sibling, third],
        new Map([
          [first.text, answer],
          [third.text, { part: "later", outcome: { state: "answered", text: "later text" } }],
        ]),
        new Map<string, Inbox>([
          ["A", { conversation: "a", entries: [siblingInput] }],
          ["B", { conversation: "b", entries }],
          ["C", { conversation: "c", entries: [anotherSiblingInput] }],
        ]),
        { order: [{ name: "B", before: "report:Q#1;", after: "report:Q#2;" }] },
      );
    expect(evaluate([report(), cReport])).toStrictEqual([]);
    expect(evaluate([cReport, report()])).toStrictEqual([
      "B: report:Q#1; must precede report:Q#2;",
    ]);
  });
});

const afterCutoff = { ...first, text: "Q#3;", id: "3" };
const firstAnswered = { ...wait, got: { text: answer.outcome.text } };
const cutoffMessages = [firstAnswered, second, afterCutoff];
const earlyDecisions: Array<[string, Disposition]> = [
  [first.text, answer],
  [second.text, "held"],
];
const unreadAtArchive = settleQuestion({ part: "end", onceEnded: true });
const lateOnceScore = (reports: Array<Received>) =>
  score(
    cutoffMessages,
    [
      ...earlyDecisions,
      ...withRow(unreadAtArchive).map(([, decision]): [string, Disposition] => [
        afterCutoff.text,
        decision,
      ]),
    ],
    [input(first)],
    reports,
  )();
const nextRun: Disposition = { ...answer, part: "next" };
const latePlainScore = (entries: Array<Received>) =>
  score(
    cutoffMessages,
    [
      [first.text, answer],
      [second.text, nextRun],
      [afterCutoff.text, nextRun],
    ],
    entries,
    [secondReport],
  )();

describe("a question accepted after a failed cutoff, before settlement saves", () => {
  test("a one-time archive reports the uncovered question's row 5 failure", () => {
    const required = { ...report(row5Text, "A", "a", "failed"), id: "report:3" };
    expect(lateOnceScore([required])).toStrictEqual([]);
    expect(lateOnceScore([])).toStrictEqual(["Q#3;: missing exact failed report from A to main"]);
  });

  test("an ordinary run resumes with the covered question before the new question", () => {
    expect(latePlainScore([input(first), input(second), input(afterCutoff)])).toStrictEqual([]);
    expect(latePlainScore([input(first), input(afterCutoff), input(second)])).toContain(
      "A: input order/count expected Q#1;,Q#2;,Q#3;; got Q#1;,Q#3;,Q#2;",
    );
  });
});

describe("only answers are grouped", () => {
  test("a provider stop in a shared part owes a report to each question", () => {
    const stopped: Disposition = {
      part: "provider",
      outcome: { state: "stopped", text: TEXT.providerAborted, cause: "provider" },
    };
    const one = report(TEXT.providerAborted, "A", "a", "stopped");
    const two = { ...one, id: "report:2" };
    const decisions: Array<[string, Disposition]> = [
      [first.text, stopped],
      [second.text, stopped],
    ];
    expect(
      score([first, second], decisions, [input(first), input(second)], [one, two])(),
    ).toStrictEqual([]);
    expect(score([first, second], decisions, [input(first), input(second)], [one])()).toContain(
      "Q#2;: missing exact stopped report from A to main",
    );
  });
});
