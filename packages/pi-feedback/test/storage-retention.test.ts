import { describe, expect, test } from "vitest";
import { compactLedger } from "../compact.ts";
import { groupId } from "../fingerprint.ts";
import { createFooter } from "../footer.ts";
import type { LedgerEvent } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { selectCandidate, sessionCreatedAt, sessionStarts } from "../triage-select.ts";
import {
  BASE_TIME,
  COMPACT_TIME,
  G,
  calls,
  createLedger,
  dismiss,
  excluded,
  legacySearchOutcome,
  reopen,
  report,
  resolve,
  rowAt,
  sessionId,
  signal,
  triage,
  user,
} from "./support/index.ts";

const day = 86_400_000;
const now = Date.parse(COMPACT_TIME);
const R = groupId("pi-claude", "pi-claude/workaround");
const H = groupId("pi-claude", "webfetch: other");
const long = `ENOENT ${"x".repeat(1900)}\n\nCommand exited with code 1`;
const short = `ENOENT ${"x".repeat(392)}…${"x".repeat(172)}\n\nCommand exited with code 1`;
const guards = [
  {
    tool: "webfetch",
    error: `${"x".repeat(500)}\nRequest failed (404 Not Found).\n${"y".repeat(500)}`,
  },
  {
    tool: "bash",
    owner: "unattributed",
    error: `${"x".repeat(500)}\nCommand exited with code 1${"0".repeat(300)}`,
  },
  { tool: "read", error: `${" ".repeat(700)}ENOENT: no such file` },
];
const lines = (rows: ReadonlyArray<unknown>) =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("");
const projection = (rows: ReadonlyArray<LedgerEvent>) =>
  deriveGroups(rows).map(({ excluded: _excluded, ...rest }) => rest);
const choice = (rows: ReadonlyArray<LedgerEvent>, id?: string) => {
  const chosen = selectCandidate(rows, id);
  return chosen === undefined ? null : { id: chosen.group.id, why: chosen.why };
};

async function runCompaction(input: ReadonlyArray<unknown>, at = now) {
  const ledger = await createLedger();
  await ledger.writeRows(input);
  const compaction = compactLedger(ledger.file, new Date(at), true);
  await expect(compaction).resolves.toMatchObject({ status: "compacted" });
  const raw = ledger.readRaw();
  await expect(raw).resolves.toBeTypeOf("string");
  return { result: await compaction, raw: await raw, ...(await ledger.read()) };
}

async function expectRetention(
  input: ReadonlyArray<LedgerEvent>,
  expected: ReadonlyArray<LedgerEvent>,
  options: { at?: number; shortened?: number; merge?: ReadonlyArray<LedgerEvent> } = {},
) {
  const { result, raw, events, skipped } = await runCompaction(input, options.at);
  expect(result).toStrictEqual({
    status: "compacted",
    kept: expected.length,
    removed: input.length - expected.length,
    shortened: options.shortened ?? 0,
  });
  expect(raw).toBe(lines(expected));
  expect(events).toStrictEqual(expected);
  expect(skipped).toBe(0);
  const merged = [...events, ...(options.merge ?? [])];
  expect(projection(merged)).toStrictEqual(projection([...input, ...(options.merge ?? [])]));
  return merged;
}

const S1 = signal(1, "a");
const X2 = excluded(2, "a");
const X3 = excluded(3, "b");
const T30 = BASE_TIME + 2 + 30 * day;

const webCalls = (n: number, session: string) =>
  calls(n, session, { tools: { webfetch: { calls: 3, failures: 1 } }, piVersion: "test" });

const pairs = [
  excluded(1, sessionId(1), { toolCallId: "call-1" }),
  report(2, sessionId(1), { toolCallIds: ["call-1"] }),
  excluded(3, sessionId(3), { toolCallId: "call-1" }),
  report(4, sessionId(3), { toolCallIds: ["call-1"] }),
  excluded(5, sessionId(5)),
];

const x = (n: number) => excluded(n, sessionId(n));

const otherX = (n: number, session: string, at = rowAt(n)) =>
  excluded(n, session, { at, fingerprint: "webfetch: other" });

async function assertLegacyQueue(
  ledger: Awaited<ReturnType<typeof createLedger>>,
  dry: string,
  opened: string,
) {
  const ready = await ledger.cli(["queue", "--json"]);
  expect(ready).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(ready.stdout)).toMatchObject([{ id: dry, ready: true }]);
  const all = await ledger.cli(["queue", "--all", "--json"]);
  expect(all).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(all.stdout)).toMatchObject([
    { id: dry, ready: true },
    { id: opened, ready: false },
    { id: G, ready: false },
  ]);
}

const aged = (n: number, days: number) => new Date(now - days * day + n).toISOString();

const piPath = (n: number, start: number, cause?: "parallel-batch") =>
  signal(n, sessionId(n, BASE_TIME + start), {
    owner: "unattributed",
    evidence: "pi-path",
    pathExisted: true,
    ...(cause === undefined ? null : { cause }),
  });
const ready = { id: G, why: "ready" };
const regressed = { id: G, why: "regressed" };
const rival = { id: "55e3ea8a0cdb", why: "ready" };
const reviewWitnesses: ReadonlyArray<{
  name: string;
  rows: ReadonlyArray<LedgerEvent>;
  removed: ReadonlyArray<string>;
  top: { id: string; why: string } | null;
  requested: ReadonlyArray<readonly [string, { id: string; why: string } | null]>;
}> = [
  {
    name: "an old excluded verdict opener in a newer session with a calls anchor",
    rows: [
      signal(1, "a", { at: aged(1, 31), cause: "parallel-batch" }),
      signal(2, "a", { at: aged(2, 32) }),
      signal(3, "b", { at: aged(3, 32) }),
      triage(4, G, { at: aged(4, 32) }),
      calls(5, "e", { at: aged(5, 31) }),
      signal(6, "e", { at: aged(6, 31), cause: "parallel-batch" }),
      signal(7, "a", { at: aged(7, 30), cause: "parallel-batch" }),
    ],
    removed: ["00000000-0000-4000-8000-000000000001"],
    top: ready,
    requested: [[G, ready]],
  },
  {
    name: "equal-rank groups with a tie and a distinct regression reason",
    rows: [
      S1,
      resolve(2),
      signal(3, "b"),
      signal(4, "c"),
      signal(5, "b", { fingerprint: "read: other" }),
      signal(6, "c", { fingerprint: "read: other", at: rowAt(4) }),
      excluded(7, "a"),
      excluded(8, "a"),
    ],
    removed: ["00000000-0000-4000-8000-000000000007"],
    top: rival,
    requested: [
      [G, regressed],
      [rival.id, rival],
    ],
  },
];

describe("compaction retention", () => {
  test("removes retired classifiers, duplicate valid IDs and torn bytes but preserves future objects", async () => {
    const first = signal(1, "a");
    const future = { type: "later_kind", id: "future-1", detail: { nested: true } };
    const input = [
      first,
      { type: "verdict", id: "v", fingerprint: "x", model: "m", harnessPath: 0 },
      { type: "same_cause", id: "s", owner: "pi-claude", a: "x", b: "y", model: "m" },
      { type: "owner", id: "o", fingerprint: "x", owner: "pi-claude", model: "m" },
      first,
      future,
    ];
    const { result, raw, events, skipped } = await runCompaction(input);
    expect(result).toStrictEqual({ status: "compacted", kept: 2, removed: 4, shortened: 0 });
    expect(raw).toBe(lines([first, future]));
    expect({ events, skipped }).toStrictEqual({ events: [first], skipped: 1 });
    const ledger = await createLedger();
    await ledger.writeRaw(`  ${lines([first])}\t\n{\n`);
    await expect(compactLedger(ledger.file, new Date(now), true)).resolves.toStrictEqual({
      status: "compacted",
      kept: 1,
      removed: 1,
      shortened: 0,
    });
    await expect(ledger.readRaw()).resolves.toBe(lines([first]));
  });

  test("keeps unknown rows by exact payload and does not let an invalid row reserve a valid ID", async () => {
    const counter = { type: "future_counter", delta: 1 };
    const next = { ...counter, id: "future-1" };
    const other = { ...next, delta: 2 };
    const first = signal(1, "a");
    const second = signal(2, "b");
    const malformed = { ...first, error: null };
    const { result, raw, events, skipped } = await runCompaction([
      counter,
      counter,
      next,
      malformed,
      first,
      second,
      other,
      next,
    ]);
    expect(result).toStrictEqual({ status: "compacted", kept: 7, removed: 1, shortened: 0 });
    expect(raw).toBe(lines([counter, counter, next, malformed, first, second, other]));
    expect({ events, skipped }).toStrictEqual({ events: [first, second], skipped: 5 });
  });

  test("rewrites lone surrogate escapes in every JSON string value without damaging valid pairs", async () => {
    const malformed = signal(1, "a", {
      error: "ENOENT: bad \ud800",
      ownerDir: "/installed/\udc00/🌱",
    });
    const expected = signal(1, "a", { error: "ENOENT: bad �", ownerDir: "/installed/�/🌱" });
    const future = { type: "future", nested: ["\ud800", "🌱"] };
    const { result, raw, events, skipped } = await runCompaction([malformed, future]);
    expect(result).toStrictEqual({ status: "compacted", kept: 2, removed: 0, shortened: 0 });
    expect(raw).toBe(lines([expected, { type: "future", nested: ["�", "🌱"] }]));
    expect({ events, skipped }).toStrictEqual({ events: [expected], skipped: 1 });
  });

  test.each([
    {
      name: "old examples",
      at: now,
      input: [S1, X2, excluded(3, "a"), signal(4, "c")],
      kept: [S1, excluded(3, "a"), signal(4, "c")],
    },
    {
      name: "young examples",
      at: Date.parse("2026-12-20"),
      input: [excluded(1, "a"), excluded(2, "b")],
      kept: [excluded(1, "a"), excluded(2, "b")],
    },
    {
      name: "one millisecond under thirty days",
      at: T30 - 1,
      input: [S1, X2, X3],
      kept: [S1, X2, X3],
    },
    { name: "exactly thirty days", at: T30, input: [S1, X2, X3], kept: [S1, X2, X3] },
    { name: "one millisecond over thirty days", at: T30 + 1, input: [S1, X2, X3], kept: [S1, X3] },
    {
      name: "out-of-order tied excluded examples",
      at: now,
      input: [
        excluded(3, "a", { at: rowAt(1) }),
        excluded(1, "a"),
        excluded(2, "a", { at: rowAt(1) }),
      ],
      kept: [excluded(3, "a", { at: rowAt(1) }), excluded(1, "a")],
    },
  ])("retains the required excluded witnesses for $name", async ({ at, input, kept }) => {
    await expectRetention(input, kept, { at });
  });

  test.each([
    { name: "one millisecond younger than seven days", offset: -1, error: long, shortened: 0 },
    { name: "exactly seven days", offset: 0, error: long, shortened: 0 },
    { name: "one millisecond older than seven days", offset: 1, error: short, shortened: 1 },
  ])("uses the strict shortening age for a row $name", async ({ offset, error, shortened }) => {
    const input = signal(1, "a", { error: long });
    await expectRetention([input], [{ ...input, error }], {
      at: BASE_TIME + 1 + 7 * day + offset,
      shortened,
    });
  });

  test("shortens two old diagnostics while preserving command status and ordered groups", async () => {
    const input = [signal(1, "a", { error: long }), signal(2, "b", { error: long })];
    await expectRetention(
      input,
      input.map((row) => ({ ...row, error: short })),
      { shortened: 2 },
    );
  });

  test("shortens only the row's own error and keeps nested error fields", async () => {
    const detail = { error: "nested", items: [{ error: "deeper \ud800" }] };
    const { result, raw } = await runCompaction([{ ...signal(1, "a", { error: long }), detail }]);
    expect(result).toStrictEqual({ status: "compacted", kept: 1, removed: 0, shortened: 1 });
    expect(raw).toBe(
      lines([
        {
          ...signal(1, "a", { error: short }),
          detail: { error: "nested", items: [{ error: "deeper \ufffd" }] },
        },
      ]),
    );
  });

  test("shortens 601 units but not 599 or 600 and moves both cuts inward around pairs", async () => {
    const fits = [
      signal(1, "a", { error: "x".repeat(599) }),
      signal(2, "b", { error: "x".repeat(600) }),
    ];
    const over = signal(3, "c", { error: "x".repeat(601) });
    const ends = signal(4, "d", { error: `${"h".repeat(398)}🌱xxx𐍈${"t".repeat(199)}` });
    await expectRetention(
      [...fits, over, ends],
      [
        ...fits,
        { ...over, error: `${"x".repeat(399)}…${"x".repeat(200)}` },
        { ...ends, error: `${"h".repeat(398)}…${"t".repeat(199)}` },
      ],
      { shortened: 2 },
    );
  });

  test.each(guards)(
    "does not shorten $tool diagnostics when exclusion or the queue example would change",
    async (fields) => {
      const input = signal(1, "a", fields);
      await expectRetention([input], [input]);
    },
  );

  test("keeps call counts, legacy outcomes, reports and controls and changes only the excluded count", async () => {
    const input = [
      S1,
      excluded(2, "b"),
      resolve(3),
      excluded(4, "c"),
      signal(5, "d"),
      report(6, "e"),
      excluded(7, "f"),
      user(8, "g"),
      calls(9, "d"),
      legacySearchOutcome(10),
      dismiss(11, R),
      reopen(12, R),
      triage(13, R, { outcome: "gates-failed" }),
    ];
    const retained = [
      signal(1, "a"),
      excluded(2, "b"),
      resolve(3),
      excluded(4, "c"),
      signal(5, "d"),
      report(6, "e"),
      excluded(7, "f"),
      user(8, "g"),
      calls(9, "d"),
      legacySearchOutcome(10),
      dismiss(11, R),
      reopen(12, R),
      triage(13, R, { outcome: "gates-failed" }),
    ];
    await expectRetention(input, retained);
    const compactable = [...input.slice(0, 3), x(4), ...input.slice(4)];
    await expectRetention(
      compactable,
      retained.filter(({ id }) => id !== excluded(4, "c").id),
    );
  });

  test("drops an unprotected excluded link target without dropping its report or counting it twice", async () => {
    const counter = webCalls(0, "a");
    const first = excluded(1, "a");
    const linked = excluded(2, "a", { toolCallId: "call-1" });
    const last = excluded(3, "b");
    const note = report(4, "a", { toolCallIds: ["call-1"] });
    const input = [counter, first, linked, last, note];
    expect(deriveGroups(input)).toMatchObject([{ id: G, records: 0, linkedReports: [note.id] }]);
    const { result, raw, events, skipped } = await runCompaction(input);
    expect(result).toStrictEqual({ status: "compacted", kept: 4, removed: 1, shortened: 0 });
    expect(raw).toBe(lines([counter, first, last, note]));
    expect({ events, skipped }).toStrictEqual({ events: [counter, first, last, note], skipped: 0 });
    expect(deriveGroups(events)).toMatchObject([
      { id: R, records: 1, linkedReports: [] },
      { id: G, records: 0, linkedReports: [] },
    ]);
  });

  test.each([
    { name: "resolution", settle: resolve(6) },
    { name: "dismissal", settle: dismiss(6) },
    { name: "recorded verdict", settle: triage(6) },
    { name: "opened PR", settle: triage(6, G, { outcome: "pr-opened" }) },
    {
      name: "same-time resolution",
      firstReportAt: rowAt(4),
      settle: resolve(6, G, { at: rowAt(4) }),
    },
    {
      name: "same-time recorded verdict",
      firstReportAt: rowAt(4),
      settle: triage(6, G, { at: rowAt(4) }),
    },
  ])(
    "keeps all failures linked by historical reports after $name",
    async ({ settle, firstReportAt = rowAt(2) }) => {
      const input = [
        ...pairs.slice(0, 1),
        report(2, sessionId(1), { toolCallIds: ["call-1"], at: firstReportAt }),
        ...pairs.slice(2),
        settle,
      ];
      const events = await expectRetention(input, input);
      expect(deriveGroups(events).map(({ id }) => id)).toStrictEqual([G]);
      expect(choice(events)).toBeNull();
    },
  );

  test("a failed legacy gate does not protect a report link and reports cannot link future calls", async () => {
    const own = report(4, "a", { toolCallIds: ["call-1"] });
    const future = report(1, "a", { toolCallIds: ["future"] });
    const other = signal(2, "a", { owner: "pi-skills", toolCallId: "future" });
    const tied = report(5, "a", { at: rowAt(2), toolCallIds: ["future"] });
    const first = excluded(10, sessionId(1), { at: rowAt(1) });
    const linked = excluded(11, "a", { at: rowAt(3), toolCallId: "call-1" });
    const later = excluded(12, sessionId(12));
    const gate = triage(13, G, { outcome: "gates-failed" });
    const { events, raw, result, skipped } = await runCompaction([
      future,
      other,
      tied,
      first,
      linked,
      own,
      later,
      gate,
    ]);
    expect(result).toStrictEqual({ status: "compacted", kept: 7, removed: 1, shortened: 0 });
    expect(raw).toBe(lines([future, other, tied, first, own, later, gate]));
    expect(skipped).toBe(0);
    expect(
      deriveGroups(events).map(({ owner, records, linkedReports }) => [
        owner,
        records,
        linkedReports,
      ]),
    ).toStrictEqual([
      ["pi-claude", 2, []],
      ["pi-skills", 1, [tied.id]],
      ["pi-claude", 0, []],
    ]);
  });

  test.each([
    { name: "report group", group: R },
    { name: "signal group", group: G },
  ])("keeps older-session report links written after a verdict on the $name", async ({ group }) => {
    const first = excluded(3, sessionId(3), { toolCallId: "call-3" });
    const second = excluded(4, sessionId(4), { toolCallId: "call-4" });
    const last = excluded(5, sessionId(5));
    const reports = [
      report(7, sessionId(3), { toolCallIds: ["call-3"] }),
      report(8, sessionId(4), { toolCallIds: ["call-4"] }),
    ];
    const input = [first, second, last, triage(6, group), ...reports];
    const events = await expectRetention(input, input);
    expect(deriveGroups(events)).toMatchObject([
      { id: G, records: 0, linkedReports: reports.map(({ id }) => id) },
    ]);
  });

  test("keeps a link distinct from a resolved standalone group with the same report fingerprint", async () => {
    const linkedReport = report(3, "a", { toolCallIds: ["call-1"] });
    const input = [
      webCalls(0, "a"),
      excluded(6, "d", { at: "2026-11-24T00:00:00.006Z" }),
      excluded(1, "a", { toolCallId: "call-1" }),
      excluded(2, "b"),
      linkedReport,
      report(4, "c"),
      resolve(5, R),
    ];
    const events = await expectRetention(input, input);
    expect(deriveGroups(events).find(({ id }) => id === G)).toMatchObject({
      records: 0,
      linkedReports: [linkedReport.id],
    });
    expect(deriveGroups(events).find(({ id }) => id === R)).toMatchObject({
      status: "resolved",
      records: 0,
      linkedReports: [],
    });
  });

  test.each([
    { name: "resolution of the second linked group", close: resolve(4, H) },
    {
      name: "dismissal of the user's own group",
      close: dismiss(4, groupId("unattributed", "user/example")),
    },
  ])("keeps a user report linked to both failures after $name", async ({ close }) => {
    const linkedUser = user(3, sessionId(1), { toolCallIds: ["call-1", "call-2"] });
    const input = [
      excluded(7, "early", { at: "2026-11-24T00:00:00.007Z" }),
      excluded(8, "early", { at: "2026-11-24T00:00:00.008Z", fingerprint: "webfetch: other" }),
      excluded(1, sessionId(1), { toolCallId: "call-1" }),
      excluded(2, sessionId(1), { fingerprint: "webfetch: other", toolCallId: "call-2" }),
      linkedUser,
      excluded(6, sessionId(3), { at: rowAt(3), fingerprint: "webfetch: other" }),
      close,
      excluded(5, sessionId(5)),
    ];
    const events = await expectRetention(input, input);
    expect(deriveGroups(events).find(({ id }) => id === G)).toMatchObject({
      records: 0,
      userReports: [linkedUser.id],
    });
  });

  test("keeps the pre-close excluded witness even when another excluded row is newer", async () => {
    const close = resolve(10, G, { at: rowAt(4) });
    const events = await expectRetention(
      [x(1), x(2), x(3), x(5), close],
      [x(1), x(3), x(5), close],
    );
    expect(deriveGroups(events)).toMatchObject([
      { id: G, status: "resolved", excluded: 1, records: 0 },
    ]);
  });

  test("keeps the oldest signal witness even when a report predates every signal", async () => {
    const filed = report(1, "earlier-report", { fingerprint: "read: ENOENT" });
    const first = x(2);
    const redundant = x(3);
    const latest = x(4);
    await expectRetention([latest, filed, redundant, first], [latest, filed, first]);
  });

  test("keeps an independent pre-close witness in each group when close and failure share a timestamp", async () => {
    const a = [x(1), x(8), x(10)];
    const b = [otherX(2, sessionId(2)), otherX(9, sessionId(9)), otherX(11, sessionId(11))];
    const closes = [resolve(20, G, { at: rowAt(8) }), resolve(21, H, { at: rowAt(9) })];
    const rows = [...a, ...b, ...closes];
    const events = await expectRetention(rows, rows);
    expect(deriveGroups(events)).toStrictEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: G, status: "resolved", excluded: 2 }),
        expect.objectContaining({ id: H, status: "resolved", excluded: 2 }),
      ]),
    );
  });

  test("does not keep an old excluded signal as the session start when earlier counts are already kept", async () => {
    const counter = calls(1, "earlier-counts");
    const first = x(0);
    const redundant = excluded(2, "earlier-counts");
    const latest = x(3);
    await expectRetention([counter, first, redundant, latest], [counter, first, latest]);
  });

  test("preserves the latest-starting excluded session, not the later counted session", async () => {
    const first = piPath(1, 1, "parallel-batch");
    const latestStart = piPath(2, 4, "parallel-batch");
    const newestRecord = piPath(3, 2, "parallel-batch");
    const counted = piPath(5, 5);
    const anotherCounted = piPath(6, 6);
    const otherGroup = [
      piPath(7, 7, "parallel-batch"),
      piPath(8, 9, "parallel-batch"),
      piPath(9, 8, "parallel-batch"),
    ].map((row) => ({ ...row, fingerprint: "read: second failure" }));
    const rows = [first, latestStart, newestRecord, counted, anotherCounted, ...otherGroup];
    await expectRetention(rows, rows);
  });

  test("ignores a close before first evidence and retains a later dismissal with its reason", async () => {
    const first = x(2);
    const early = resolve(1);
    const late = dismiss(3);
    const events = await expectRetention([first, early, x(4), late], [first, early, x(4), late]);
    expect(deriveGroups([first, early])).toMatchObject([{ id: G, status: "open", excluded: 1 }]);
    expect(deriveGroups(events)).toMatchObject([
      { id: G, status: "dismissed", excluded: 1, dismissal: { reason: "Not a bug", at: rowAt(3) } },
    ]);
  });

  test.each([
    { order: "higher", first: x(1), close: resolve(10, G, { at: rowAt(1) }) },
    { order: "lower", first: x(2), close: resolve(1, G, { at: rowAt(2) }) },
  ])(
    "keeps both excluded rows and applies a same-time resolution with a $order ID",
    async ({ first, close }) => {
      const input = [first, x(4), close];
      const events = await expectRetention(input, input);
      expect(deriveGroups(events)).toMatchObject([
        {
          id: G,
          status: "resolved",
          excluded: 2,
          records: 0,
          resolution: { at: close.at, commit: "abc1234", layer: "architecture" },
        },
      ]);
    },
  );

  test("keeps the first excluded failure for a future earlier close and its original rate", async () => {
    const rows = [
      calls(0, "s", { tools: { webfetch: { calls: 10, failures: 0 } } }),
      excluded(1, "s"),
      excluded(3, "s"),
      resolve(4),
      excluded(5, "s"),
    ];
    const events = await expectRetention(rows, rows, { merge: [resolve(2)] });
    expect(deriveGroups(events)).toMatchObject([
      { status: "resolved", rateBeforeResolve: { calls: 0, records: 0, rate: null } },
    ]);
  });

  test("preserves regression selection when another ledger backdates the newest excluded session", async () => {
    const rows = [
      S1,
      signal(2, "b"),
      triage(3),
      calls(4, "x"),
      excluded(5, "x"),
      resolve(6),
      calls(7, "y"),
      excluded(8, "y"),
      signal(9, "a"),
      signal(10, "b"),
    ];
    const merge = [calls(0, "y")];
    expect(choice([...rows, ...merge], G)).toStrictEqual({ id: G, why: "regressed" });
    const events = await expectRetention(rows, rows, { merge });
    expect(choice(events, G)).toStrictEqual({ id: G, why: "regressed" });
  });

  test.each([
    { name: "an ordinary session", session: "x", keep: true },
    { name: "a UUIDv7 with earlier encoded start", session: sessionId(2), keep: false },
    {
      name: "a UUIDv7 whose start equals the verdict",
      session: sessionId(2, BASE_TIME + 6),
      keep: false,
    },
    { name: "a non-RFC variant", session: sessionId(2).replace("-8000-", "-c000-"), keep: true },
    { name: "an out-of-range UUIDv7", session: "ffffffff-ffff-7000-8000-000000000002", keep: true },
  ])("preserves verdict suppression for $name", async ({ session, keep }) => {
    const first = otherX(1, "w");
    const witness = otherX(2, session);
    const newest = otherX(3, "z", rowAt(7));
    const tail = [signal(4, "a"), signal(5, "b"), triage(6), signal(7, session)];
    const rows = [first, witness, newest, ...tail];
    expect(choice(rows, G)).toBeNull();
    const events = await expectRetention(rows, [
      first,
      ...[witness].filter(() => keep),
      newest,
      ...tail,
    ]);
    expect(choice(events, G)).toBeNull();
  });

  test.each([
    { name: "alone", counters: [] },
    { name: "with a calls anchor", counters: [calls(0, "S", { at: "2026-10-01T00:00:00.000Z" })] },
  ])(
    "preserves October suppression when an excluded row starts session S $name",
    async ({ counters }) => {
      const rows = [
        ...counters,
        otherX(1, "S", "2026-10-01T00:00:00.000Z"),
        otherX(2, "Q", "2026-10-02T00:00:00.000Z"),
        signal(3, "A", { at: "2026-10-03T00:00:00.000Z" }),
        signal(4, "B", { at: "2026-10-04T00:00:00.000Z" }),
        triage(5, G, {
          at: "2026-10-05T00:00:00.000Z",
          verdict: { decision: "cannot-reproduce", tried: "ran the tests", missing: "the restart" },
        }),
        signal(6, "S", { at: "2026-10-06T00:00:00.000Z" }),
      ];
      expect(choice(rows)).toBeNull();
      const events = await expectRetention(rows, rows);
      expect(choice(events)).toBeNull();
    },
  );

  test.each([
    { name: "local", local: true },
    { name: "external", local: false },
  ])(
    "keeps a merged group reopened when one of two $name report links is removed",
    async ({ local }) => {
      const first = signal(1, "a", { toolCallId: "call-1" });
      const middle = excluded(3, "a", { toolCallId: "call-3" });
      const last = excluded(5, "a", { toolCallId: "call-5" });
      const note = report(4, "a", { toolCallIds: ["call-1", "call-3"] });
      const localReports = [note].filter(() => local);
      const merge = [resolve(2), ...[note].filter(() => !local)];
      const events = await expectRetention(
        [first, middle, ...localReports, last],
        [first, ...localReports, last],
        { merge },
      );
      expect(deriveGroups(events)).toMatchObject([
        { id: G, status: "reopened", records: 0, linkedReports: [note.id] },
      ]);
    },
  );

  test.each([
    {
      name: "latest excluded directory",
      rows: [x(1), { ...x(2), ownerDir: "/installed/owner" }, x(3)],
      dir: "/installed/owner",
    },
    {
      name: "outside evidence superseding a counted directory",
      rows: [signal(1, "a", { ownerDir: "/X" }), { ...x(2), ownerDir: "/Y" }, x(3)],
      dir: "/Y",
    },
    { name: "no recorded directory", rows: [x(1), x(2)], dir: null },
    {
      name: "a directory only before the close",
      rows: [signal(1, "a", { ownerDir: "/X" }), resolve(2), x(3)],
      dir: null,
    },
    {
      name: "pi-skills webfetch evidence beside two user reports",
      rows: [
        excluded(1, "a", {
          at: new Date(now - 31 * day).toISOString(),
          owner: "pi-skills",
          ownerDir: "/X",
        }),
        user(2, "b"),
        user(3, "c"),
        excluded(4, "d", { owner: "pi-skills" }),
      ],
      dir: "/X",
    },
  ])("preserves the current install directory with $name", async ({ rows, dir }) => {
    const expected = deriveGroups(rows).find(
      ({ fingerprint }) => fingerprint === "read: ENOENT",
    )?.id;
    expect(deriveGroups(rows).find(({ id }) => id === expected)?.ownerDir).toBe(dir);
    const events = await expectRetention(rows, rows);
    expect(deriveGroups(events).find(({ id }) => id === expected)?.ownerDir).toBe(dir);
  });

  test("keeps post-close excluded evidence separate from the excluded session with the latest start", async () => {
    const id = groupId("unattributed", "read: ENOENT");
    const post = piPath(4, 1, "parallel-batch");
    const rows = [piPath(2, 2, "parallel-batch"), resolve(3, id), post, piPath(5, 5), piPath(6, 6)];
    expect(deriveGroups(rows.filter(({ id: row }) => row !== post.id))).toMatchObject([
      { records: 2, piCore: true },
    ]);
    const events = await expectRetention(rows, rows);
    expect(deriveGroups(events)).toMatchObject([{ records: 2, piCore: false, excluded: 1 }]);
  });

  test("a linked-only report cannot replace its nominal group's pre-close signal witness", async () => {
    const witness = excluded(6, sessionId(6, BASE_TIME), { at: rowAt(2) });
    const rows = [
      excluded(1, sessionId(1, BASE_TIME)),
      witness,
      signal(2, "a", { owner: "pi-skills", toolCallId: "call-1" }),
      report(3, "a", { fingerprint: "read: ENOENT", toolCallIds: ["call-1"] }),
      resolve(4),
      excluded(5, sessionId(2, BASE_TIME + 1)),
    ];
    const events = await expectRetention(rows, rows);
    expect(deriveGroups(events)).toMatchObject([
      { owner: "pi-skills", records: 1, linkedReports: [report(3, "a").id] },
      { id: G, status: "resolved", records: 0 },
    ]);
  });

  test("compacts legacy not-ours verdicts unchanged and keeps their review suppression", async () => {
    const rows = [
      S1,
      signal(2, "b"),
      triage(3, G, {
        verdict: { decision: "not-ours", belongsTo: "pi-core", reason: "Pi's read tool" },
      }),
    ];
    const events = await expectRetention(rows, rows);
    expect(choice(rows)).toBeNull();
    expect(choice(events)).toBeNull();
  });

  test("reads needs-human and cannot-reproduce decisions without accepting unknown decisions", async () => {
    const ledger = await createLedger();
    const historical = [
      triage(1, G, { verdict: { decision: "needs-human", question: "Which restart?" } }),
      triage(2, G, {
        verdict: { decision: "cannot-reproduce", tried: "ran the tests", missing: "the restart" },
      }),
    ];
    await ledger.writeRaw(
      lines([...historical, { ...triage(3), verdict: { decision: "unknown" } }]),
    );
    await expect(ledger.read()).resolves.toStrictEqual({ events: historical, skipped: 1 });
  });

  test("legacy outcomes keep the same CLI queue and footer dot after byte-identical compaction", async () => {
    const ledger = await createLedger();
    const footer = createFooter(ledger.file, ledger.read);
    const statuses: Array<string | undefined> = [];
    footer.attach({
      hasUI: true,
      ui: {
        theme: { fg: (_color, text) => text },
        setStatus: (_key, text) => {
          statuses.push(text);
        },
      },
    });
    const e = "read: EACCES";
    const b = "read: EBADF";
    const opened = groupId("pi-claude", e);
    const dry = groupId("pi-claude", b);
    const hidden = [
      S1,
      signal(2, "b"),
      triage(3, G, { verdict: { decision: "needs-human", question: "Which restart?" } }),
      signal(4, "a", { fingerprint: e }),
      signal(5, "b", { fingerprint: e }),
      triage(6, opened, {
        outcome: "pr-opened",
        verdict: {
          decision: "fix",
          layer: "types",
          summary: "Correct the type",
          files: ["ledger.ts"],
        },
        pr: "https://example.invalid/pr/1",
      }),
    ];
    await ledger.writeRows(hidden);
    await footer.refresh(true);
    expect(statuses).toStrictEqual([undefined]);
    const rows = [
      ...hidden,
      signal(7, "a", { fingerprint: b }),
      signal(8, "b", { fingerprint: b }),
      triage(9, dry, { outcome: "dry-run" }),
    ];
    await ledger.writeRows(rows);
    await assertLegacyQueue(ledger, dry, opened);
    await footer.refresh(true);
    await expect(
      compactLedger(ledger.file, new Date("2026-12-01T00:00:00.000Z"), true),
    ).resolves.toStrictEqual({ status: "compacted", kept: 9, removed: 0, shortened: 0 });
    await expect(ledger.readRaw()).resolves.toBe(lines(rows));
    await expect(ledger.read()).resolves.toStrictEqual({ events: rows, skipped: 0 });
    await assertLegacyQueue(ledger, dry, opened);
    await footer.refresh(true);
    expect(statuses).toStrictEqual([undefined, "feedback ●", "feedback ●"]);
  });

  test.each(reviewWitnesses)(
    "preserves review selection for $name",
    async ({ rows, removed, top, requested }) => {
      expect(choice(rows)).toStrictEqual(top);
      const events = await expectRetention(
        rows,
        rows.filter(({ id }) => !removed.includes(id)),
      );
      expect(choice(events)).toStrictEqual(top);
      for (const [id, expected] of requested) {
        expect(choice(rows, id)).toStrictEqual(expected);
        expect(choice(events, id)).toStrictEqual(expected);
      }
    },
  );

  test("never backdates a UUIDv7 start to an earlier observation from a different ledger", () => {
    const v7 = sessionId(1, BASE_TIME + 4);
    const newer = [signal(9, v7), calls(8, "legacy")];
    const older = [calls(2, v7), signal(1, "legacy")];
    const expected = new Map([
      [v7, rowAt(4)],
      ["legacy", rowAt(1)],
    ]);
    expect(sessionStarts([...newer, ...older])).toStrictEqual(expected);
    expect(sessionStarts([...older, ...newer])).toStrictEqual(expected);
  });

  test("decodes valid UUIDv7 starts, including the last supported timestamp, without accepting invalid variants", () => {
    const max = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
    expect(sessionCreatedAt(sessionId(1, max).toUpperCase())).toBe("9999-12-31T23:59:59.999Z");
    expect(sessionCreatedAt(sessionId(1, max + 1))).toBeUndefined();
    expect(sessionCreatedAt(sessionId(1).replace("-7000-", "-4000-"))).toBeUndefined();
    expect(sessionCreatedAt(sessionId(1).replace("-8000-", "-c000-"))).toBeUndefined();
    expect(sessionCreatedAt(`prefix-${sessionId(1)}`)).toBeUndefined();
    expect(sessionCreatedAt(`${sessionId(1)}-suffix`)).toBeUndefined();
  });
});
