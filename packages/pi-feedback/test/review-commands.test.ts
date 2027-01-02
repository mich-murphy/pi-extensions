import { appendFile, rename, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { compactLedger } from "../compact.ts";
import { deriveGroups, listReports } from "../queue.ts";
import {
  G,
  captureCli,
  createHost,
  createLedger,
  reopen,
  report,
  resolve,
  rowAt,
  rowId,
  signal,
  triage,
} from "./support/index.ts";

const USAGE = `Usage:
  pi-feedback queue [--all] [--json] [ledger.jsonl ...]
  pi-feedback reports [--json] [ledger.jsonl ...]
  pi-feedback resolve <group> <commit> <architecture|types|lint|test|docs>
  pi-feedback dismiss <group> <reason>
  pi-feedback reopen <group> <reason>
  pi-feedback compact
  pi-feedback outcomes [ledger.jsonl | --fingerprint /absolute/path/to/pi-search/index.ts]`;
const WARNING = "Skipped 1 unreadable ledger lines.\n";
const OWNED = [signal(1, "a"), signal(2, "b")];
const MCP = signal(3, "mcp", {
  owner: "unattributed",
  tool: "mcp__device_mcp__wait",
  fingerprint: "mcp__device_mcp__wait: invalid input",
  error: "invalid input",
});
const BATCH = signal(4, "a", { fingerprint: "read: batch", cause: "parallel-batch" });
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const success = (stdout: string) => ({ code: 0, stdout, stderr: "" });
const refused = (code: number, stderr: string) => ({ code, stdout: "", stderr });

function freeze(at: string) {
  vi.setSystemTime(new Date(at));
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

describe("queue display boundaries", () => {
  test("renders excluded-only groups without an example or closing timestamp", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([BATCH]);
    const output = await ledger.cli(["queue", "--all", "--json"]);
    expect(output).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(output.stdout)).toMatchObject([
      { status: "open", records: 0, excluded: 1, rank: 0, ready: false, lastAt: "", example: "" },
    ]);
  });

  test("preserves U+FFFF at the example cut and recognizes only MCP-prefixed ledger names", async () => {
    const ledger = await createLedger();
    const head = `${"a".repeat(78)}\uFFFF`;
    await ledger.writeRows([
      signal(1, "foreign", {
        tool: "other_mcp__docs__find",
        fingerprint: "foreign",
        error: `${head}xx`,
      }),
      signal(2, "mcp", { tool: "mcp__docs__find", fingerprint: "mcp" }),
      signal(3, "invalid", { tool: "mcp__docs__find\nextra", fingerprint: "invalid" }),
    ]);
    const output = await ledger.cli(["queue", "--all", "--json"]);
    expect(output).toMatchObject({ code: 0, stderr: WARNING });
    expect(JSON.parse(output.stdout)).toMatchObject([
      { fingerprint: "mcp", area: "mcp:docs" },
      { fingerprint: "foreign", example: `${head}…` },
    ]);
    expect(JSON.parse(output.stdout)).not.toContainEqual(
      expect.objectContaining({ fingerprint: "foreign", area: "mcp:docs" }),
    );
  });
});

describe("ledger arguments", () => {
  test.each([
    { name: "no argument", args: [] },
    { name: "help", args: ["help"] },
    { name: "--help", args: ["--help"] },
  ])("prints usage to stdout for $name", async ({ args }) => {
    await expect(captureCli("unused.jsonl", args)).resolves.toStrictEqual(success(USAGE));
  });

  test.each(
    [
      ["unknown"],
      ["triage"],
      ["constructor"],
      ["toString"],
      ["resolve", G, "abc1234"],
      ["resolve", G, "abc1234", "prose"],
      ["resolve", G, "abc1234", "test", "extra"],
      ["dismiss", G],
      ["dismiss", G, "  "],
      ["reopen", G],
      ["reopen", G, "\t"],
      ["compact", "extra"],
    ].map((args) => ({ name: JSON.stringify(args), args })),
  )("rejects $name on stderr", async ({ args }) => {
    await expect(captureCli("unused.jsonl", args)).resolves.toStrictEqual(refused(2, USAGE));
  });

  test.each([
    ["queue", "--verbose"],
    ["reports", "--all"],
  ])("rejects %s option %s before reading", async (command, option) => {
    await expect(captureCli("unused.jsonl", [command, option])).resolves.toStrictEqual(
      refused(2, `Unknown option ${option}.\n${USAGE}`),
    );
  });
});

describe("ledger views", () => {
  test("shows only reviewable groups by default but keeps excluded and MCP evidence with all", async () => {
    const ledger = await createLedger();
    await expect(ledger.cli(["queue", "--json"])).resolves.toStrictEqual(success("[]\n"));
    const complaint = report(5, "model", { owner: "unattributed", area: "environment" });
    await ledger.writeRows([...OWNED, MCP, BATCH, complaint]);
    const open = await ledger.cli(["queue", "--json"]);
    expect(open).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(open.stdout)).toMatchObject([
      { id: G, owner: "pi-claude", ready: true, fixedIn: "repo" },
      {
        id: "49d17593e863",
        owner: "unattributed",
        area: "environment",
        ready: false,
        records: 1,
        tool: null,
      },
    ]);
    const all = await ledger.cli(["queue", "--all", "--json"]);
    expect(all).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(all.stdout)).toMatchObject([
      { id: G },
      { id: "49d17593e863" },
      {
        id: "7845e3ac192b",
        owner: "unattributed",
        area: "mcp:device_mcp",
        fixedIn: null,
        ready: false,
      },
      { id: "9dd11c962c13", records: 0, excluded: 1 },
    ]);
    await ledger.writeRows([MCP]);
    await expect(ledger.cli(["queue"])).resolves.toStrictEqual(
      success("Nothing to review. Open groups hidden: 1. Rerun with --all to list them.\n"),
    );
    const closed = [
      MCP,
      resolve(4, "7845e3ac192b"),
      { ...MCP, id: rowId(5), at: rowAt(5), cause: "parallel-batch" },
    ];
    await ledger.writeRows(closed);
    await expect(ledger.cli(["queue"])).resolves.toStrictEqual(success("No open groups.\n"));
    const hidden = await ledger.cli(["queue", "--all", "--json"]);
    expect(JSON.parse(hidden.stdout)).toMatchObject([
      { id: "7845e3ac192b", status: "resolved", records: 0, excluded: 1 },
    ]);
    await ledger.writeRows([...closed, reopen(8, "7845e3ac192b")]);
    const reopenedExcluded = await ledger.cli(["queue", "--json"]);
    expect(JSON.parse(reopenedExcluded.stdout)).toMatchObject([
      { id: "7845e3ac192b", status: "reopened", records: 0, excluded: 1 },
    ]);
    await ledger.writeRows([
      ...closed,
      { ...MCP, session: "b", id: rowId(6), at: rowAt(6) },
      { ...MCP, id: rowId(7), at: rowAt(7), cause: "parallel-batch" },
    ]);
    const reopened = await ledger.cli(["queue", "--json"]);
    expect(JSON.parse(reopened.stdout)).toMatchObject([
      { id: "7845e3ac192b", status: "reopened", records: 1, excluded: 2 },
    ]);
  });

  test("hides groups settled by a legacy verdict until a later session contributes", async () => {
    const ledger = await createLedger();
    const decided = [
      ...OWNED,
      triage(3, G, {
        verdict: {
          decision: "not-ours",
          belongsTo: "outside-service",
          reason: "Synthetic decision",
        },
      }),
    ];
    await ledger.writeRows(decided);
    await expect(ledger.cli(["queue", "--json"])).resolves.toStrictEqual(success("[]\n"));
    const all = await ledger.cli(["queue", "--all", "--json"]);
    expect(JSON.parse(all.stdout)).toMatchObject([
      { id: G, status: "open", ready: false, records: 2 },
    ]);
    await ledger.writeRows([...decided, signal(4, "c")]);
    const queue = await ledger.cli(["queue", "--json"]);
    expect(queue).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(queue.stdout)).toMatchObject([
      { id: G, status: "open", ready: true, sessions: 3 },
    ]);
  });

  test("chooses the last named linked area even in a group with only excluded evidence", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([
      { ...MCP, cause: "parallel-batch", toolCallId: "failed" },
      report(4, "mcp", { area: "instructions", toolCallIds: ["failed"] }),
      report(5, "mcp", { area: "environment", toolCallIds: ["failed"] }),
      report(6, "mcp", { toolCallIds: ["failed"] }),
    ]);
    const queue = await ledger.cli(["queue", "--json"]);
    expect(queue).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(queue.stdout)).toMatchObject([
      {
        id: "7845e3ac192b",
        owner: "unattributed",
        records: 0,
        excluded: 1,
        area: "environment",
        linkedReports: [rowId(4), rowId(5), rowId(6)],
      },
    ]);
  });

  test.each([
    [3, 3, "pi"],
    [6, 6, "instructions"],
    [4, 6, "instructions"],
    [3, 5, "pi"],
    [6, 5, "instructions"],
  ] as const)(
    "selects area by time then ID for a standalone report with ID %i at %i",
    async (id, at, area) => {
      const ledger = await createLedger();
      await ledger.writeRows([
        report(5, "a", { area: "pi", toolCallIds: ["read-1"] }),
        signal(1, "a", { toolCallId: "read-1" }),
        report(id, "a", { at: rowAt(at), area: "instructions", fingerprint: "read: ENOENT" }),
      ]);
      const queue = await ledger.cli(["queue", "--json"]);
      expect(queue).toMatchObject({ code: 0, stderr: "" });
      expect(JSON.parse(queue.stdout)).toMatchObject([
        { id: G, owner: "pi-claude", fixedIn: "repo", records: 2, area, linkedReports: [rowId(5)] },
      ]);
    },
  );

  test("flattens the reported area in text but preserves it in JSON", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([report(1, "a", { area: "model\n\tspace" })]);
    const text = await ledger.cli(["queue"]);
    expect(text).toMatchObject({ code: 0, stderr: "" });
    expect(
      text.stdout
        .trimEnd()
        .split("\n")
        .map((line) => line.split(/ {2,}/u)),
    ).toStrictEqual([
      [
        "READY",
        "RANK",
        "SESSIONS",
        "PARENT/SELF",
        "RECORDS",
        "STATUS",
        "OWNER",
        "FIXED IN",
        "GROUP",
        "AREA",
        "EXAMPLE",
      ],
      [
        "no",
        "1",
        "1",
        "?",
        "1",
        "open",
        "pi-claude",
        "repo",
        "c100b8e4222f",
        "model space",
        "Scratch path changed between turns",
      ],
    ]);
    const jsonQueue = await ledger.cli(["queue", "--json"]);
    expect(JSON.parse(jsonQueue.stdout)).toMatchObject([
      { id: "c100b8e4222f", area: "model\n\tspace", fixedIn: "repo" },
    ]);
  });

  test("formats queue columns and displays complete and partial lineage distinctly", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([...OWNED, signal(3, "a")]);
    await expect(ledger.cli(["queue"])).resolves.toStrictEqual(
      success(
        "READY  RANK  SESSIONS  PARENT/SELF  RECORDS  STATUS  OWNER      FIXED IN  GROUP         AREA  EXAMPLE\n" +
          "yes    6     2         ?            3        open    pi-claude  repo      fc0ed2e59d4b  -     ENOENT: no such file\n",
      ),
    );
    const children = [
      signal(4, "child-a", { parentOrSelf: "parent" }),
      signal(5, "child-b", { parentOrSelf: "parent" }),
    ];
    await ledger.writeRows([...OWNED, ...children]);
    const partial = await ledger.cli(["queue"]);
    expect(partial.stdout.split("\n")[1]?.split(/\s+/u).slice(0, 6)).toStrictEqual([
      "yes",
      "16",
      "4",
      ">=1",
      "4",
      "open",
    ]);
    await ledger.writeRows(children);
    const complete = await ledger.cli(["queue"]);
    expect(complete.stdout.split("\n")[1]?.split(/\s+/u).slice(0, 6)).toStrictEqual([
      "yes",
      "4",
      "2",
      "1",
      "2",
      "open",
    ]);
  });

  test("displays strict Pi core evidence without rewriting saved ownership or the group ID", async () => {
    const ledger = await createLedger();
    const first = signal(1, "a", {
      owner: "unattributed",
      tool: "bash",
      fingerprint: "bash: ls: unrecognized option '<path>'",
      error: "ls: unrecognized option '<path>'",
      evidence: "pi-path",
      pathExisted: true,
    });
    const second = { ...first, id: rowId(2), at: rowAt(2), session: "b" };
    await ledger.writeRows([
      first,
      second,
      signal(3, "upstream", { owner: "third-party", ownerDir: "/vendor" }),
    ]);
    const queue = await ledger.cli(["queue"]);
    expect(queue).toMatchObject({ code: 0, stderr: "" });
    expect(
      queue.stdout
        .split("\n")
        .slice(1, 3)
        .map((line) => line.trim().split(/ {2,}/u)),
    ).toStrictEqual([
      [
        "no",
        "4",
        "2",
        "?",
        "2",
        "open",
        "pi-core",
        "-",
        "11e2cad4edb1",
        "-",
        "ls: unrecognized option '<path>'",
      ],
      [
        "no",
        "1",
        "1",
        "?",
        "1",
        "open",
        "third-party",
        "upstream",
        "134902b8c6db",
        "-",
        "ENOENT: no such file",
      ],
    ]);
    const jsonQueue = await ledger.cli(["queue", "--json"]);
    expect(JSON.parse(jsonQueue.stdout)).toMatchObject([
      { id: "11e2cad4edb1", owner: "unattributed", piCore: true, fixedIn: null, ready: false },
      { id: "134902b8c6db", fixedIn: "upstream", ownerDir: "/vendor" },
    ]);
    await ledger.writeRows([first]);
    await expect(ledger.cli(["queue", "--json"])).resolves.toStrictEqual(success("[]\n"));
    await ledger.writeRows([first, { ...second, pathExisted: false }]);
    await expect(ledger.cli(["queue", "--json"])).resolves.toStrictEqual(success("[]\n"));
    await ledger.writeRows([first, second, { ...second, id: rowId(3), cause: "parallel-batch" }]);
    await expect(ledger.cli(["queue", "--json"])).resolves.toStrictEqual(success("[]\n"));
    await ledger.writeRows([
      first,
      second,
      report(3, "b", { owner: "unattributed", fingerprint: first.fingerprint }),
    ]);
    const withReport = await ledger.cli(["queue", "--json"]);
    expect(JSON.parse(withReport.stdout)).toMatchObject([
      { id: "11e2cad4edb1", piCore: false, records: 3 },
    ]);
  });

  test("merges explicit files with spaces, deduplicates copies, and warns only on stderr", async () => {
    const defaultLedger = await createLedger();
    const first = await createLedger();
    const second = await createLedger();
    await defaultLedger.writeRows([MCP]);
    const defaultBytes = await defaultLedger.readRaw();
    await first.writeRows(OWNED);
    await second.writeRows([signal(3, "c", { parentOrSelf: "c" }), ...OWNED]);
    await appendFile(second.file, "{broken\n");
    const spaced = join(second.dir, "another ledger.jsonl");
    await rename(second.file, spaced);
    const { code, stderr, stdout } = await defaultLedger.cli([
      "queue",
      first.file,
      "--json",
      spaced,
    ]);
    expect({ code, stderr }).toStrictEqual({ code: 0, stderr: WARNING });
    expect(JSON.parse(stdout)).toMatchObject([
      { id: G, records: 3, sessions: 3, parentOrSelfSessions: 1, ready: true, rank: 9 },
    ]);
    await expect(defaultLedger.readRaw()).resolves.toBe(defaultBytes);
    const inherited = await defaultLedger.cli(["queue", "--all", "--json"]);
    expect(inherited).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(inherited.stdout)).toMatchObject([{ id: "7845e3ac192b" }]);
  });

  test("prints just saved reports, preserves JSON, and breaks timestamp ties by descending ID", async () => {
    const ledger = await createLedger();
    const other = await createLedger();
    await expect(ledger.cli(["reports"])).resolves.toStrictEqual(success("No reports.\n"));
    await expect(ledger.cli(["reports", "--json"])).resolves.toStrictEqual(success("[]\n"));
    const original = report(3, "a", { fingerprint: "read: ENOENT", summary: "Original" });
    const latest = report(4, "a", {
      at: rowAt(3),
      fingerprint: "read: ENOENT",
      summary: " \tNewest\r\nreport\u0007 ",
      impact: "blocked",
    });
    await ledger.writeRows([...OWNED, original, latest, resolve(5), signal(6, "c")]);
    await other.writeRows([latest]);
    await appendFile(other.file, "{broken\n");
    const files = [ledger.file, other.file];
    await expect(ledger.cli(["reports", "--json", ...files])).resolves.toStrictEqual({
      code: 0,
      stderr: WARNING,
      stdout: json([
        { ...latest, group: G },
        { ...original, group: G },
      ]),
    });
    const text = await ledger.cli(["reports", ...files]);
    expect(text).toMatchObject({ code: 0, stderr: WARNING });
    expect(text.stdout).not.toMatch(/[ \t]+\n/u);
    expect(
      text.stdout
        .trimEnd()
        .split("\n")
        .map((line) => line.split(/ {2,}/u)),
    ).toStrictEqual([
      ["AT", "GROUP", "SOURCE", "OWNER", "IMPACT", "SUMMARY"],
      [rowAt(3), G, "model", "pi-claude", "blocked", "Newest report"],
      [rowAt(3), G, "model", "pi-claude", "slowed", "Original"],
    ]);
  });

  test("lists linked and standalone user filings without inflating the failure group, even after compaction", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.start();
    await host.startRun();
    await host.failure("read", "read-1", "ENOENT: no such file or directory, open 'missing.txt'");
    ledger.clock.advance(1);
    await host.command("the read kept failing");
    await host.command("off");
    await host.startRun();
    ledger.clock.advance(1);
    await host.command("unlinked complaint");
    await host.shutdown();
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    const groups = deriveGroups(events);
    const listings = listReports(events);
    const readGroup = "a342c7c6a354";
    const userGroup = "4d22f636bfce";
    const linked = groups.find(({ id }) => id === readGroup);
    const standalone = groups.find(({ id }) => id === userGroup);
    expect(groups).toHaveLength(2);
    expect(linked).toMatchObject({
      records: 1,
      sessions: 1,
      linkedReports: [],
      userReports: [rowId(2)],
    });
    expect(standalone).toMatchObject({
      owner: "unattributed",
      records: 1,
      ready: false,
      userReports: [rowId(3)],
    });
    expect(listings).toMatchObject([
      { type: "user", id: rowId(3), reason: "unlinked complaint", group: userGroup },
      {
        type: "user",
        id: rowId(2),
        reason: "the read kept failing",
        group: readGroup,
        linkedGroups: [readGroup],
      },
    ]);
    const queue = await ledger.cli(["queue", "--json"]);
    expect(JSON.parse(queue.stdout)).toMatchObject([{ id: userGroup }, { id: readGroup }]);
    const text = await ledger.cli(["reports"]);
    expect(text).toMatchObject({ code: 0, stderr: "" });
    expect(
      text.stdout
        .trimEnd()
        .split("\n")
        .map((line) => line.split(/ {2,}/u)),
    ).toStrictEqual([
      ["AT", "GROUP", "SOURCE", "OWNER", "IMPACT", "SUMMARY"],
      [rowAt(3), userGroup, "user", "unattributed", "-", "unlinked complaint"],
      [rowAt(2), readGroup, "user", "unattributed", "-", "the read kept failing"],
    ]);
    await compactLedger(ledger.file, new Date("2027-06-01T00:00:00.000Z"), true);
    const compacted = await ledger.read();
    expect(deriveGroups(compacted.events)).toStrictEqual(groups);
    await expect(ledger.cli(["reports"])).resolves.toStrictEqual(text);
  });
});

describe("ledger writes", () => {
  test.each([
    ["resolve", "abc1234", "test"],
    ["dismiss", "reason"],
    ["reopen", "reason"],
  ])("rejects %s for an unknown group without changing bytes", async (command, ...rest) => {
    const ledger = await createLedger();
    await ledger.writeRows(OWNED);
    const prefix = await ledger.readRaw();
    await expect(ledger.cli([command, "0123456789ab", ...rest])).resolves.toStrictEqual(
      refused(1, `No group 0123456789ab in ${ledger.file}.\n`),
    );
    await expect(ledger.readRaw()).resolves.toBe(prefix);
  });

  test.each(["a".repeat(6), "a".repeat(41), "ABC1234", "not-a-commit"])(
    "rejects invalid commit %s on a known group without changing bytes",
    async (commit) => {
      const ledger = await createLedger();
      await ledger.writeRows(OWNED);
      const prefix = await ledger.readRaw();
      await expect(ledger.cli(["resolve", G, commit, "types"])).resolves.toStrictEqual(
        refused(2, "Not a valid resolve event for the feedback ledger.\n"),
      );
      await expect(ledger.readRaw()).resolves.toBe(prefix);
    },
  );

  test.each([
    ["abc1234", "types"],
    ["a".repeat(40), "architecture"],
    ["abc1234", "lint"],
    ["abc1234", "test"],
    ["abc1234", "docs"],
  ] as const)("appends a resolution for commit %s at layer %s", async (commit, layer) => {
    const ledger = await createLedger();
    await ledger.writeRows(OWNED);
    const prefix = await ledger.readRaw();
    freeze(rowAt(8));
    await expect(ledger.cli(["resolve", G, commit, layer])).resolves.toStrictEqual(
      success(`Resolved ${G} with ${commit} (${layer}).\n`),
    );
    const raw = await ledger.readRaw();
    expect(raw.slice(0, prefix.length)).toBe(prefix);
    expect(raw.slice(prefix.length).split("\n")).toHaveLength(2);
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toStrictEqual([
      ...OWNED,
      expect.objectContaining({ type: "resolve", group: G, commit, layer, at: rowAt(8) }),
    ]);
    expect(events.at(-1)?.id).toMatch(/^[\da-f-]{36}$/u);
    expect(new Set(events.map(({ id }) => id)).size).toBe(3);
    expect(JSON.parse(raw.slice(prefix.length))).toStrictEqual({
      type: "resolve",
      group: G,
      commit,
      layer,
      at: rowAt(8),
      id: events[2]?.id,
    });
    expect(raw.endsWith("\n")).toBe(true);
  });

  test("resolves just the requested group when several groups exist and hides it from default review", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([...OWNED, MCP]);
    await expect(ledger.cli(["resolve", G, "abc1234", "types"])).resolves.toStrictEqual(
      success(`Resolved ${G} with abc1234 (types).\n`),
    );
    await expect(ledger.cli(["queue", "--json"])).resolves.toStrictEqual(success("[]\n"));
    const full = await ledger.cli(["queue", "--all", "--json"]);
    expect(full).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(full.stdout)).toStrictEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: G, status: "resolved" }),
        expect.objectContaining({ id: "7845e3ac192b", status: "open" }),
      ]),
    );
  });

  test("appends dismiss and reopen reasons with fresh stamps and preserves interior spaces", async () => {
    const ledger = await createLedger();
    await ledger.writeRows(OWNED);
    const prefix = await ledger.readRaw();
    freeze(rowAt(8));
    await expect(ledger.cli(["dismiss", G, "not", "a", "bug"])).resolves.toStrictEqual(
      success(`Dismissed ${G}.\n`),
    );
    const dismissed = await ledger.readRaw();
    expect(dismissed.slice(0, prefix.length)).toBe(prefix);
    expect(dismissed.slice(prefix.length).split("\n")).toHaveLength(2);
    await expect(ledger.cli(["queue", "--json"])).resolves.toStrictEqual(success("[]\n"));
    const closed = await ledger.cli(["queue", "--all", "--json"]);
    expect(JSON.parse(closed.stdout)).toMatchObject([
      { id: G, status: "dismissed", dismissal: { at: rowAt(8), reason: "not a bug" } },
    ]);
    vi.setSystemTime(new Date(rowAt(9)));
    await expect(ledger.cli(["reopen", G, "still  happens after restart"])).resolves.toStrictEqual(
      success(`Reopened ${G}.\n`),
    );
    const raw = await ledger.readRaw();
    expect(raw.slice(0, dismissed.length)).toBe(dismissed);
    expect(raw.slice(dismissed.length).split("\n")).toHaveLength(2);
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toStrictEqual([
      ...OWNED,
      expect.objectContaining({ type: "dismiss", group: G, at: rowAt(8), reason: "not a bug" }),
      expect.objectContaining({
        type: "reopen",
        group: G,
        at: rowAt(9),
        reason: "still  happens after restart",
      }),
    ]);
    expect(JSON.parse(dismissed.slice(prefix.length))).toStrictEqual({
      type: "dismiss",
      group: G,
      at: rowAt(8),
      reason: "not a bug",
      id: events[2]?.id,
    });
    expect(JSON.parse(raw.slice(dismissed.length))).toStrictEqual({
      type: "reopen",
      group: G,
      at: rowAt(9),
      reason: "still  happens after restart",
      id: events[3]?.id,
    });
    expect(new Set(events.map(({ id }) => id))).toHaveProperty("size", 4);
    const queue = await ledger.cli(["queue", "--json"]);
    expect(JSON.parse(queue.stdout)).toMatchObject([{ id: G, status: "reopened", records: 0 }]);
  });

  test("forces compaction now and keeps both distinct rows", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([...OWNED, signal(1, "a")]);
    await writeFile(`${ledger.file}.compacted`, "");
    const now = new Date(rowAt(10));
    await utimes(`${ledger.file}.compacted`, now, now);
    freeze(rowAt(10));
    await expect(ledger.cli(["compact"])).resolves.toStrictEqual(
      success("Kept 2 rows, removed 1, shortened 0.\n"),
    );
    await expect(ledger.readRaw()).resolves.toBe(
      OWNED.map((row) => `${JSON.stringify(row)}\n`).join(""),
    );
  });
});
