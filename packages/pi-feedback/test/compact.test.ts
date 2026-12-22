import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { compactLedger } from "../compact.ts";
import { registerFeedback } from "../feedback.ts";
import { groupId } from "../fingerprint.ts";
import { appendEvent, ledgerPath, readLedger } from "../ledger.ts";
import type { LedgerEvent } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { selectCandidate } from "../triage-select.ts";
import { fakeClock, report, resolveEvent, signal, v7Session } from "./events.ts";
import { fakePi } from "./fake-pi.ts";

const LATER = new Date("2027-01-01T00:00:00.000Z");
const OUTSIDE = { tool: "webfetch", error: "Request failed (404 Not Found)." } as const;

function lines(rows: ReadonlyArray<unknown>): string {
  return rows.map((row) => `${JSON.stringify(row)}\n`).join("");
}

describe("ledger compaction", () => {
  let root: string;
  let file: string;

  async function write(rows: ReadonlyArray<unknown>, raw = ""): Promise<void> {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${lines(rows)}${raw}`);
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pi-feedback-compact-"));
    file = ledgerPath(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("removes retired classifier rows and repeats, and keeps rows it can't decode", async () => {
    const kept = signal({ n: 1, session: "a" });
    const future = { type: "later_kind", id: "future-1", detail: { nested: true } };
    await write([
      kept,
      { type: "verdict", id: "v", fingerprint: "x", model: "m", harnessPath: 0 },
      { type: "same_cause", id: "s", owner: "pi-claude", a: "x", b: "y", model: "m" },
      { type: "owner", id: "o", fingerprint: "x", owner: "pi-claude", model: "m" },
      kept,
      future,
    ]);

    await expect(compactLedger(file, LATER, true)).resolves.toStrictEqual({
      status: "compacted",
      kept: 2,
      removed: 4,
      shortened: 0,
    });
    await expect(readFile(file, "utf8")).resolves.toBe(lines([kept, future]));
  });

  test("replaces unpaired surrogates so strict JSON readers accept every row", async () => {
    await write(
      [],
      `${JSON.stringify(signal({ n: 1, session: "a" })).replace("no such file", String.raw`bad \ud800`)}\n`,
    );

    await compactLedger(file, LATER, true);

    const raw = await readFile(file, "utf8");
    expect(raw).not.toContain(String.raw`\ud800`);
    await expect(readLedger(file)).resolves.toMatchObject({
      events: [{ error: "ENOENT: bad �" }],
      skipped: 0,
    });
  });

  test("drops old excluded signals but keeps the newest one in each group", async () => {
    const first = signal({ n: 1, session: "a" });
    const old = signal({ n: 2, session: "a", ...OUTSIDE });
    const newest = signal({ n: 3, session: "a", ...OUTSIDE });
    const counted = signal({ n: 4, session: "c" });
    await write([first, old, newest, counted]);

    await expect(compactLedger(file, LATER, true)).resolves.toMatchObject({ kept: 3, removed: 1 });
    await expect(readLedger(file)).resolves.toStrictEqual({
      events: [first, newest, counted],
      skipped: 0,
    });
  });

  test("keeps an old excluded signal that is its session's first row", async () => {
    const old = signal({ n: 1, session: "a", ...OUTSIDE });
    const newest = signal({ n: 2, session: "b", ...OUTSIDE });
    await write([old, newest]);

    await expect(compactLedger(file, LATER, true)).resolves.toMatchObject({ kept: 2, removed: 0 });
  });

  test("keeps excluded signals that are less than 30 days old", async () => {
    const rows = [
      signal({ n: 1, session: "a", ...OUTSIDE }),
      signal({ n: 2, session: "b", ...OUTSIDE }),
    ];
    await write(rows);

    await expect(
      compactLedger(file, new Date("2026-12-20T00:00:00.000Z"), true),
    ).resolves.toMatchObject({ kept: 2, removed: 0 });
  });

  test("drops an excluded signal only once it is more than 30 days old", async () => {
    const first = signal({ n: 1, session: "a" });
    const old = signal({ n: 2, session: "a", ...OUTSIDE });
    const newest = signal({ n: 3, session: "b", ...OUTSIDE });
    const thirtyDays = Date.parse(old.at) + 30 * 86_400_000;
    await write([first, old, newest]);

    await expect(compactLedger(file, new Date(thirtyDays), true)).resolves.toMatchObject({
      kept: 3,
      removed: 0,
    });
    await expect(compactLedger(file, new Date(thirtyDays + 1), true)).resolves.toMatchObject({
      kept: 2,
      removed: 1,
    });
  });

  test("shortens old error text without changing what the queue shows", async () => {
    const long = `ENOENT ${"x".repeat(1900)}\n\nCommand exited with code 1`;
    const rows = [
      signal({ n: 1, session: "a", error: long }),
      signal({ n: 2, session: "b", error: long }),
    ];
    await write(rows);
    const before = deriveGroups(rows);

    await expect(compactLedger(file, LATER, true)).resolves.toMatchObject({ shortened: 2 });

    const short = `${long.slice(0, 399)}…${long.slice(-200)}`;
    const { events } = await readLedger(file);
    expect(events).toMatchObject([{ error: short }, { error: short }]);
    expect(short).toHaveLength(600);
    expect(short.endsWith("Command exited with code 1")).toBe(true);
    expect(deriveGroups(events)).toStrictEqual(before);
  });

  test("keeps every counted record, resolution and report, so the queue is unchanged", async () => {
    const group = groupId("pi-claude", "read: ENOENT");
    const rows: Array<LedgerEvent> = [
      signal({ n: 1, session: "a" }),
      signal({ n: 2, session: "b", ...OUTSIDE }),
      resolveEvent(3, group),
      signal({ n: 4, session: "c", ...OUTSIDE }),
      signal({ n: 5, session: "d" }),
      report({ n: 6, session: "e" }),
      signal({ n: 7, session: "f", ...OUTSIDE }),
    ];
    await write(rows);
    const before = deriveGroups(rows);

    await compactLedger(file, LATER, true);

    const { events } = await readLedger(file);
    const after = deriveGroups(events);
    const counted = (groups: typeof before) =>
      groups.map(({ excluded: _excluded, ...rest }) => rest);
    expect(counted(after)).toStrictEqual(counted(before));
  });

  test("drops an old excluded signal that a report links to, and the link with it", async () => {
    const linked = { ...signal({ n: 1, session: "a", ...OUTSIDE }), toolCallId: "call-1" };
    const newest = signal({ n: 2, session: "b", ...OUTSIDE });
    const linking = { ...report({ n: 3, session: "a" }), toolCallIds: ["call-1"] };
    const calls = {
      type: "calls",
      id: "00000000-0000-4000-8000-000000000000",
      at: "2026-11-25T00:00:00.000Z",
      session: "a",
      piVersion: "test",
      tools: { webfetch: { calls: 3, failures: 1 } },
    } as const;
    await write([calls, linked, newest, linking]);
    expect(deriveGroups([calls, linked, newest, linking])).toMatchObject([
      { linkedReports: [linking.id] },
    ]);

    await expect(compactLedger(file, LATER, true)).resolves.toMatchObject({ kept: 3, removed: 1 });
    const { events } = await readLedger(file);
    expect(events).toStrictEqual([calls, newest, linking]);
    expect(deriveGroups(events)).toMatchObject([
      { id: groupId(linking.owner, linking.fingerprint), records: 1, linkedReports: [] },
      { id: groupId(newest.owner, newest.fingerprint), records: 0, linkedReports: [] },
    ]);
  });

  test.each([
    { by: "resolve", when: "later", reportedAt: {} },
    { by: "dismiss", when: "later", reportedAt: {} },
    { by: "recorded", when: "later", reportedAt: {} },
    { by: "pr-opened", when: "later", reportedAt: {} },
    { by: "resolve", when: "at the same time", reportedAt: { at: resolveEvent(6, "").at } },
    { by: "recorded", when: "at the same time", reportedAt: { at: resolveEvent(6, "").at } },
  ] as const)(
    "keeps the failures behind reports settled $when by a $by row, so they don't return as new work",
    async ({ by, reportedAt }) => {
      const start = Date.UTC(2026, 10, 25);
      const failure = (n: number) => ({
        ...signal({ n, session: v7Session(start + n, n), ...OUTSIDE }),
        toolCallId: "call-1",
      });
      const linking = (n: number) => ({
        ...report({ n: n + 1, session: v7Session(start + n, n) }),
        toolCallIds: ["call-1"],
        ...reportedAt,
      });
      const last = failure(5);
      const group = groupId(last.owner, last.fingerprint);
      const triaged = {
        type: "triage",
        id: "00000000-0000-4000-8000-000000000006",
        at: resolveEvent(6, group).at,
        group,
        promptVersion: "0123456789abcdef",
        ledgerDigest: "a".repeat(64),
        model: "claude/claude-opus",
        extensions: [],
        trace: "/trace",
      } as const;
      const settled: Record<typeof by, LedgerEvent> = {
        resolve: resolveEvent(6, group),
        dismiss: { type: "dismiss", id: triaged.id, at: triaged.at, group, reason: "Not a bug" },
        recorded: { ...triaged, outcome: "recorded" },
        "pr-opened": { ...triaged, outcome: "pr-opened" },
      };
      await write([failure(1), linking(1), failure(3), linking(3), last, settled[by]]);

      await compactLedger(file, LATER, true);

      const { events } = await readLedger(file);
      expect(deriveGroups(events)).toMatchObject([{ id: group }]);
      expect(selectCandidate(events)).toBeUndefined();
    },
  );

  test("a resolved group of its own doesn't hide a report whose old failure could be dropped", async () => {
    const linked = { ...signal({ n: 1, session: "a", ...OUTSIDE }), toolCallId: "call-1" };
    const newest = signal({ n: 2, session: "b", ...OUTSIDE });
    const linking = { ...report({ n: 3, session: "a" }), toolCallIds: ["call-1"] };
    const alone = report({ n: 4, session: "c" });
    const resolved = resolveEvent(5, groupId(alone.owner, alone.fingerprint));
    const calls = {
      type: "calls",
      id: "00000000-0000-4000-8000-000000000000",
      at: "2026-11-25T00:00:00.000Z",
      session: "a",
      piVersion: "test",
      tools: { webfetch: { calls: 3, failures: 1 } },
    } as const;
    await write([calls, linked, newest, linking, alone, resolved]);

    await compactLedger(file, LATER, true);

    const { events } = await readLedger(file);
    expect(deriveGroups(events)).toContainEqual(
      expect.objectContaining({
        id: groupId(linked.owner, linked.fingerprint),
        linkedReports: [linking.id],
      }),
    );
  });

  test.each([
    { on: "the reports' own group", settled: report({ n: 7, session: "a" }) },
    { on: "the failures' group", settled: signal({ n: 5, session: "a", ...OUTSIDE }) },
  ])("keeps links to sessions that started before a verdict on $on", async ({ settled }) => {
    const start = Date.UTC(2026, 10, 25);
    const failure = (n: number) => ({
      ...signal({ n, session: v7Session(start + n, n), ...OUTSIDE }),
      toolCallId: `call-${n}`,
    });
    const linking = (n: number, to: number) => ({
      ...report({ n, session: v7Session(start + to, to) }),
      toolCallIds: [`call-${to}`],
    });
    const reports = [linking(7, 3), linking(8, 4)];
    const last = failure(5);
    const verdict = {
      type: "triage",
      id: "00000000-0000-4000-8000-000000000006",
      at: resolveEvent(6, "").at,
      group: groupId(settled.owner, settled.fingerprint),
      promptVersion: "0123456789abcdef",
      ledgerDigest: "a".repeat(64),
      model: "claude/claude-opus",
      outcome: "recorded",
      extensions: [],
      trace: "/trace",
    };
    await write([failure(3), failure(4), last, verdict, ...reports]);

    await compactLedger(file, LATER, true);

    const { events } = await readLedger(file);
    expect(deriveGroups(events)).toContainEqual(
      expect.objectContaining({
        id: groupId(last.owner, last.fingerprint),
        linkedReports: reports.map(({ id }) => id),
      }),
    );
  });

  test.each([
    {
      when: "another group it links to is resolved",
      closing: resolveEvent(4, groupId("pi-claude", "webfetch: other")),
    },
    {
      when: "its own group is dismissed",
      closing: {
        type: "dismiss",
        id: "00000000-0000-4000-8000-000000000004",
        at: resolveEvent(4, "").at,
        group: groupId("unattributed", "user/example"),
        reason: "Not a bug",
      },
    },
  ])("keeps a user report in its open group when $when", async ({ closing }) => {
    const start = Date.UTC(2026, 10, 25);
    const session = v7Session(start + 1, 1);
    const open = { ...signal({ n: 1, session, ...OUTSIDE }), toolCallId: "call-1" };
    const other = {
      ...signal({ n: 2, session, ...OUTSIDE, fingerprint: "webfetch: other" }),
      toolCallId: "call-2",
    };
    const complaint = {
      type: "user",
      id: "00000000-0000-4000-8000-000000000003",
      at: resolveEvent(3, "").at,
      session,
      owner: "unattributed",
      fingerprint: "user/example",
      reason: "example",
      toolCallIds: ["call-1", "call-2"],
    };
    const newest = signal({ n: 5, session: v7Session(start + 5, 5), ...OUTSIDE });
    await write([open, other, complaint, closing, newest]);

    await compactLedger(file, LATER, true);

    const { events } = await readLedger(file);
    expect(deriveGroups(events)).toContainEqual(
      expect.objectContaining({
        id: groupId(open.owner, open.fingerprint),
        userReports: [complaint.id],
      }),
    );
  });

  test("keeps every unknown row that has no ID", async () => {
    const counter = { type: "future_counter", delta: 1 };
    await write([counter, counter]);

    await expect(compactLedger(file, LATER, true)).resolves.toMatchObject({ kept: 2, removed: 0 });
  });

  test("an unreadable row doesn't displace a counted row with the same ID", async () => {
    const first = signal({ n: 1, session: "a" });
    const second = signal({ n: 2, session: "b" });
    await write([{ ...first, error: null }, first, second]);

    await expect(compactLedger(file, LATER, true)).resolves.toMatchObject({ kept: 3, removed: 0 });

    const { events } = await readLedger(file);
    expect(events).toStrictEqual([first, second]);
  });

  test("a report linked to another group doesn't replace the old signal that a resolve follows", async () => {
    const start = Date.UTC(2026, 10, 25);
    const rows: Array<LedgerEvent> = [
      signal({ n: 1, session: v7Session(start, 1), ...OUTSIDE }),
      { ...signal({ n: 2, session: "a", owner: "pi-skills" }), toolCallId: "call-1" },
      {
        ...report({ n: 3, session: "a", fingerprint: "read: ENOENT" }),
        toolCallIds: ["call-1"],
      },
      resolveEvent(4, groupId("pi-claude", "read: ENOENT")),
      signal({ n: 5, session: v7Session(start + 1, 2), ...OUTSIDE }),
    ];
    await write(rows);

    await compactLedger(file, LATER, true);

    const { events } = await readLedger(file);
    expect(deriveGroups(events)).toStrictEqual(deriveGroups(rows));
  });

  test("keeps triage rows, so verdicts and their suppression survive compaction", async () => {
    const group = groupId("pi-claude", "read: ENOENT");
    const triage = {
      type: "triage",
      id: "00000000-0000-4000-8000-000000000003",
      at: "2026-11-25T00:00:00.003Z",
      group,
      verdict: { decision: "not-ours", belongsTo: "pi-core", reason: "Pi's read tool" },
      promptVersion: "0123456789abcdef",
      ledgerDigest: "a".repeat(64),
      model: "claude/claude-opus",
      outcome: "recorded",
      extensions: [],
      trace: "/trace",
    } as const;
    const rows = [signal({ n: 1, session: "a" }), signal({ n: 2, session: "b" }), triage];
    await write(rows);

    await expect(compactLedger(file, LATER, true)).resolves.toMatchObject({ kept: 3, removed: 0 });
    await expect(readLedger(file)).resolves.toStrictEqual({ events: rows, skipped: 0 });
  });

  test("compacts at most once a day unless forced", async () => {
    await write([signal({ n: 1, session: "a" })]);

    await expect(compactLedger(file, LATER)).resolves.toMatchObject({ status: "compacted" });
    await expect(compactLedger(file, LATER)).resolves.toMatchObject({ status: "skipped" });
    await expect(
      compactLedger(file, new Date(LATER.getTime() + 86_400_001)),
    ).resolves.toMatchObject({
      status: "compacted",
    });
  });

  test("keeps rows appended while the ledger is being compacted", async () => {
    const existing = Array.from({ length: 400 }, (_, n) =>
      signal({ n: n + 1, session: `s${n}`, error: `ENOENT ${"y".repeat(1900)}` }),
    );
    await write(existing);
    const clock = fakeClock(1000);
    const draft = {
      type: "signal",
      owner: "pi-claude",
      fingerprint: "read: ENOENT",
      tool: "read",
      error: "ENOENT: no such file",
    } as const;

    const [, ...appended] = await Promise.all([
      compactLedger(file, LATER, true),
      ...Array.from({ length: 20 }, async (_, n) =>
        appendEvent(file, { ...draft, session: `late-${n}` }, clock),
      ),
    ]);

    const { events, skipped } = await readLedger(file);
    expect(skipped).toBe(0);
    expect(new Set(events.map((event) => event.id))).toStrictEqual(
      new Set([...existing, ...appended].map((event) => event.id)),
    );
    const names = await readdir(dirname(file));
    expect(names.toSorted()).toStrictEqual(["ledger.jsonl", "ledger.jsonl.compacted"]);
  });

  test("compacts a torn tail without losing the next append or a complete staged row", async () => {
    const anchor = signal({ n: 1, session: "live" });
    const staged = { type: "later_kind", id: "future-1", detail: { nested: true } };
    const complete = signal({ n: 2, session: "staged" });
    await write([anchor], '{"type":"signal","error":"');
    await writeFile(
      `${file}.compact-000000000000001-abcdef012345`,
      `${lines([staged])}${JSON.stringify(complete)}`,
    );
    const appended = await appendEvent(
      file,
      { type: "reopen", group: groupId(anchor.owner, anchor.fingerprint), reason: "Still broken" },
      fakeClock(3),
    );

    await expect(compactLedger(file, LATER, true)).resolves.toStrictEqual({
      status: "compacted",
      kept: 4,
      removed: 1,
      shortened: 0,
    });
    await expect(readFile(file, "utf8")).resolves.toBe(lines([anchor, appended, staged, complete]));
    await expect(readLedger(file)).resolves.toStrictEqual({
      events: [anchor, appended, complete],
      skipped: 1,
    });
  });

  test("reads a row once when compaction has appended it back but not yet removed the staged file", async () => {
    const row = signal({ n: 1, session: "a" });
    await write([row]);
    await appendFile(`${file}.compact-000000000000001-abcdef012345`, lines([row]));

    await expect(readLedger(file)).resolves.toStrictEqual({ events: [row], skipped: 0 });
  });

  test("reads and later compacts a staged file left by an interrupted compaction", async () => {
    const live = signal({ n: 2, session: "b" });
    const stranded = signal({ n: 1, session: "a" });
    await write([live]);
    const staged = `${file}.compact-000000000000001-abcdef012345`;
    await appendFile(staged, lines([stranded]));

    await expect(readLedger(file)).resolves.toStrictEqual({ events: [stranded, live], skipped: 0 });

    await compactLedger(file, LATER, true);

    const names = await readdir(dirname(file));
    expect(names.toSorted()).toStrictEqual(["ledger.jsonl", "ledger.jsonl.compacted"]);
    await expect(readLedger(file)).resolves.toStrictEqual({ events: [live, stranded], skipped: 0 });
  });

  test("waits at shutdown for a compaction started at session start", async () => {
    const pi = fakePi(root);
    const gate = Promise.withResolvers<undefined>();
    let finished = false;
    registerFeedback(pi.pi, {
      ledger: file,
      packagesDir: root,
      ownPackages: [],
      agentDir: root,
      home: root,
      piVersion: "test",
      clock: fakeClock(),
      compact: async () => {
        await gate.promise;
        finished = true;
      },
    });

    pi.start("startup");
    const shutdown = pi.shutdown();
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(finished).toBe(false);
    gate.resolve(undefined);
    await shutdown;

    expect(finished).toBe(true);
  });

  test("runs at session start and reports a failure in the /feedback note", async () => {
    const pi = fakePi(root);
    let calls = 0;
    registerFeedback(pi.pi, {
      ledger: file,
      packagesDir: root,
      ownPackages: [],
      agentDir: root,
      home: root,
      piVersion: "test",
      clock: fakeClock(),
      compact: async () => {
        calls += 1;
        throw new Error("disk full");
      },
    });

    pi.start("startup");
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    await pi.command("on");

    expect(calls).toBe(1);
    expect(pi.notifications.at(-1)?.message).toContain("Compacting it failed: disk full.");
  });
});
