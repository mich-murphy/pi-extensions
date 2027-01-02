import { chmod, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, expect, test } from "vitest";
import { groupId } from "../fingerprint.ts";
import { appendEvent, canRecordSessionId, ledgerPath } from "../ledger.ts";
import type { EventDraft, LedgerEvent } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import {
  calls,
  createClock,
  createLedger,
  report,
  resolve,
  rowAt,
  rowId,
  legacySearchOutcome,
  signal,
  triage,
  user,
} from "./support/index.ts";

const json = (value: unknown) => JSON.stringify(value);

async function readText(text: string) {
  const ledger = await createLedger();
  await ledger.writeRaw(text);
  return ledger.read();
}

const secret = `sk-SYNTHETIC${"X".repeat(25)}`;

const badDrafts: ReadonlyArray<{ name: string; draft: EventDraft; id?: () => string }> = [
  { name: "short commit", draft: resolve(2, undefined, { commit: "a".repeat(6) }) },
  { name: "long commit", draft: resolve(2, undefined, { commit: "a".repeat(41) }) },
  { name: "uppercase commit", draft: resolve(2, undefined, { commit: "Abc1234" }) },
  { name: "unknown layer", draft: invalidField(resolve(2), "layer", "comments") },
  { name: "long group", draft: resolve(2, "a".repeat(13)) },
  { name: "long tool", draft: signal(2, "s", { tool: "t".repeat(129) }) },
  { name: "tool path", draft: signal(2, "s", { tool: "read/child" }) },
  { name: "long owner", draft: signal(2, "s", { owner: "a".repeat(215) }) },
  { name: "invalid stamped ID", draft: signal(2, "s"), id: () => "not-a-uuid" },
  {
    name: "unknown impact",
    draft: invalidField(report(2, "s"), "impact", "unknown"),
  },
];

const bmpHead = `${"h".repeat(1678)}\uFFFF`;
const bmpTail = `\uFFFF${"t".repeat(319)}`;
const statuses = [
  "Command exited with code 1",
  "Command timed out after 10 seconds",
  "Command aborted",
];
const clipping = [
  {
    label: "BMP noncharacters adjacent to both cuts",
    error: `${bmpHead}${"m".repeat(318)}\uFFFF${bmpTail}`,
    accepted: `${bmpHead}…${bmpTail}`,
  },
  {
    label: "the lone surrogate regression",
    error: `${"x".repeat(1998)}🌱\ud800\n\nCommand exited with code 1`,
    accepted: `${"x".repeat(1679)}…${"x".repeat(289)}🌱�\n\nCommand exited with code 1`,
  },
  ...statuses.map((status, i) => {
    const pair = ["🌱", "𐍈", "🛠"][i];
    const tail = `${"t".repeat(317 - status.length)}\n\n${status}`;
    return {
      label: `both split pairs with ${status}`,
      error: `${"h".repeat(1678)}${pair}${"m".repeat(318 + i)}${pair}${tail}`,
      accepted: `${"h".repeat(1678)}…${tail}`,
    };
  }),
  ...[
    { length: 1999, head: "h".repeat(1679) },
    { length: 2000, head: "h".repeat(1680) },
    { length: 2001, head: `${"h".repeat(1679)}…` },
  ].map(({ length, head }) => ({
    label: `${length} code units at the limit`,
    error: `${"h".repeat(length - 320)}${"t".repeat(320)}`,
    accepted: `${head}${"t".repeat(320)}`,
  })),
  {
    label: "Unicode line and paragraph separators",
    error: "a\u2028b\u2029c",
    accepted: "a\u2028b\u2029c",
  },
];

const maxId = "Z".repeat(256);
const invalidLinks = [secret, "", "a b", "é", "\u007f", "Z".repeat(257)];

async function modeOf(file: string) {
  const { mode } = await stat(file);
  return mode & 0o777;
}

function invalidField(draft: EventDraft, key: string, value: string) {
  Reflect.set(draft, key, value);
  return draft;
}

function callsEntries(event: LedgerEvent) {
  if (event.type !== "calls") {
    return event;
  }
  return { ...event, tools: Object.entries(event.tools) };
}
describe("ledger format", () => {
  test("resolves the feedback ledger below the explicit agent root", () => {
    expect(ledgerPath("/agent")).toBe("/agent/harness-feedback/ledger.jsonl");
  });

  test("creates a private ledger and tightens a pre-existing file on append", async () => {
    const ledger = await createLedger();
    await appendEvent(ledger.file, signal(1, "first"), createClock());
    await expect(modeOf(dirname(ledger.file))).resolves.toBe(0o700);
    await expect(modeOf(ledger.file)).resolves.toBe(0o600);
    await chmod(ledger.file, 0o644);
    await appendEvent(ledger.file, signal(2, "second"), createClock(2));
    await expect(modeOf(ledger.file)).resolves.toBe(0o600);
    await expect(ledger.read()).resolves.toStrictEqual({
      events: [signal(1, "first"), signal(2, "second")],
      skipped: 0,
    });
  });

  test("reads legacy lineage unchanged and skips a path at EOF", async () => {
    const legacy = signal(1, "s");
    const child = signal(2, "child", { parentOrSelf: "parent_id" });
    const path = { ...legacy, parentOrSelf: "/private/sessions/session.jsonl" };
    await expect(
      readText([legacy, child, path].map((row) => json(row)).join("\n")),
    ).resolves.toStrictEqual({
      events: [legacy, child],
      skipped: 1,
    });
  });

  test("accepts the lineage boundaries and rejects malformed lineage IDs", async () => {
    const valid = ["A", "a.B_c-9", "a".repeat(2000)].map((parentOrSelf, i) =>
      signal(i + 1, "s", { parentOrSelf }),
    );
    const invalid = ["", "a".repeat(2001), "-bad", "bad_", "a b", "a/b"].map((parentOrSelf, i) =>
      signal(i + 4, "s", { parentOrSelf }),
    );
    await expect(
      readText([...valid, ...invalid].map((row) => json(row)).join("\n")),
    ).resolves.toStrictEqual({
      events: valid,
      skipped: 6,
    });
  });

  test("does not accept a secret-shaped string as a lineage identifier", () => {
    expect(canRecordSessionId(secret)).toBe(false);
    expect(canRecordSessionId(rowId(1))).toBe(true);
  });

  test("rejects embedded stamps, invalid scoped owners and malformed Search outcome rows", async () => {
    const stable = legacySearchOutcome(1, {
      piVersion: "21.34.56-beta.1-rc",
      withOtherMaterial: 1,
    });
    const later = signal(30, "valid", { owner: "@team-1/qa_tools" });
    const badStamps = [
      { id: `prefix-${rowId(2)}` },
      { id: `${rowId(3)}-trailing` },
      { at: `prefix-${rowAt(4)}` },
      { at: `${rowAt(5)}-trailing` },
      { owner: "@scope//name" },
      { owner: "not/@team/package" },
    ].map((fields, i) => ({ ...signal(i + 2, `broken-${i}`), ...fields }));
    const badOutcomes = [
      { build: `prefix${stable.build}` },
      { build: `${stable.build}extra` },
      { piVersion: "version-21.34.56" },
      { piVersion: "21.34.56 rc" },
      { piVersion: "21x34.56" },
      { piVersion: "21.34x56" },
      { piVersion: "21.34.56-/" },
      { withOtherMaterial: 2, unknown: 3 },
    ].map((fields, i) => legacySearchOutcome(i + 10, fields));
    const input = [stable, ...badStamps, ...badOutcomes, later].map((row) => json(row)).join("\n");
    await expect(readText(input)).resolves.toStrictEqual({ events: [stable, later], skipped: 14 });
  });

  test("accepts saved legacy verdicts but rejects a fix without bounded file evidence", async () => {
    const valid = [
      triage(1, undefined, {
        verdict: { decision: "not-ours", belongsTo: "user-project", reason: "Source failure" },
      }),
      triage(2, undefined, { verdict: { decision: "duplicate", of: "0123456789ab" } }),
      triage(3, undefined, {
        verdict: {
          decision: "upstream",
          package: "@oss/tools",
          title: "Read fails",
          body: "Input is missing",
        },
      }),
      triage(4, undefined, { outcome: "invalid-verdict" }),
    ];
    const event = triage(5);
    const fix = { decision: "fix", layer: "test", summary: "Handle missing input" };
    const invalid = [
      { ...event, verdict: { ...fix, files: [] } },
      { ...event, verdict: { ...fix, files: Array.from({ length: 51 }, (_, i) => `src/${i}.ts`) } },
      { ...event, promptVersion: `x${event.promptVersion}` },
      { ...event, promptVersion: `${event.promptVersion}x` },
      { ...event, ledgerDigest: `x${event.ledgerDigest}` },
      { ...event, ledgerDigest: `${event.ledgerDigest}x` },
    ];
    await expect(
      readText([...valid, ...invalid].map((row) => json(row)).join("\n")),
    ).resolves.toStrictEqual({
      events: valid,
      skipped: 6,
    });
  });

  test("ignores retired classifier rows without changing the mixed export groups", async () => {
    const text = `{"type": "signal", "id": "00000000-0000-4000-8000-000000000001", "at": "2026-11-25T00:00:00.001Z", "session": "a", "owner": "pi-external-web", "fingerprint": "webfetch: Request failed (<n> Not Found).", "tool": "webfetch", "error": "Request failed (404 Not Found)."}
{"type": "verdict", "id": "00000000-0000-4000-8000-000000000002", "at": "2026-11-25T00:00:00.002Z", "fingerprint": "webfetch: Request failed (<n> Not Found).", "model": "typesafe/jev-1.14.0", "harnessPath": 0.05, "pathExisted": 0.9, "outsideService": 0.96}
{"type": "signal", "id": "00000000-0000-4000-8000-000000000003", "at": "2026-11-25T00:00:00.003Z", "session": "a", "owner": "pi-claude", "fingerprint": "read: ENOENT", "tool": "read", "error": "ENOENT: no such file"}
{"type": "signal", "id": "00000000-0000-4000-8000-000000000004", "at": "2026-11-25T00:00:00.004Z", "session": "b", "owner": "pi-claude", "fingerprint": "read: other", "tool": "read", "error": "ENOENT: no such file"}
{"type": "same_cause", "id": "00000000-0000-4000-8000-000000000005", "at": "2026-11-25T00:00:00.005Z", "owner": "pi-claude", "a": "read: ENOENT", "b": "read: other", "model": "typesafe/jev-1.14.0", "sameCause": 0.95}
{"type": "report", "id": "00000000-0000-4000-8000-000000000006", "at": "2026-11-25T00:00:00.006Z", "session": "a", "owner": "unattributed", "fingerprint": "the search tool/tool_error", "kind": "tool_error", "component": "the search tool", "summary": "Search fails", "expected": "Results", "actual": "All search providers failed", "impact": "slowed"}
{"type": "owner", "id": "00000000-0000-4000-8000-000000000007", "at": "2026-11-25T00:00:00.007Z", "fingerprint": "the search tool/tool_error", "owner": "pi-external-web", "model": "typesafe/jev-1.14.0", "probability": 0.97}`;
    const { events, skipped } = await readText(text);
    expect(skipped).toBe(3);
    expect(events).toStrictEqual([
      signal(1, "a", {
        owner: "pi-external-web",
        fingerprint: "webfetch: Request failed (<n> Not Found).",
        tool: "webfetch",
        error: "Request failed (404 Not Found).",
      }),
      signal(3, "a"),
      signal(4, "b", { fingerprint: "read: other" }),
      report(6, "a", {
        owner: "unattributed",
        fingerprint: "the search tool/tool_error",
        kind: "tool_error",
        component: "the search tool",
        summary: "Search fails",
        expected: "Results",
        actual: "All search providers failed",
      }),
    ]);
    expect(
      deriveGroups(events).map(({ owner, fingerprint, excluded }) => [
        owner,
        fingerprint,
        excluded,
      ]),
    ).toStrictEqual([
      ["unattributed", "the search tool/tool_error", 0],
      ["pi-claude", "read: other", 0],
      ["pi-claude", "read: ENOENT", 0],
      ["pi-external-web", "webfetch: Request failed (<n> Not Found).", 1],
    ]);
  });

  test.each([
    {
      name: "LF",
      ending: "\n",
      damage: [json(signal(2, "torn")).slice(0, -1), json({ ...signal(3, "type"), type: "other" })],
      blank: "",
    },
    {
      name: "CRLF",
      ending: "\r\n",
      damage: [json({ ...signal(2, "bad date"), at: "yesterday" }), "null"],
      blank: " \t",
    },
  ])(
    "reads later valid records through damaged $name input and blank lines",
    async ({ ending, damage, blank }) => {
      const anchor = signal(1, "anchor");
      const first = report(10, "session-0");
      const last = report(11, "session-1");
      const text = [json(anchor), damage[0], blank, json(first), damage[1], blank, json(last)].join(
        ending,
      );
      await expect(readText(text)).resolves.toStrictEqual({
        events: [anchor, first, last],
        skipped: 2,
      });
    },
  );

  test.each(badDrafts)(
    "rejects $name without changing existing ledger bytes",
    async ({ draft, id = createClock(3).id }) => {
      const ledger = await createLedger();
      const old = `${json(resolve(1))}\n${json(resolve(2, undefined, { commit: "a".repeat(40) }))}\n`;
      await ledger.writeRaw(old);
      await expect(
        appendEvent(ledger.file, draft, { now: createClock(3).now, id }),
      ).rejects.toThrow(new TypeError(`Not a valid ${draft.type} event for the feedback ledger.`));
      await expect(ledger.readRaw()).resolves.toBe(old);
    },
  );

  test("accepts valid commit, group, tool, owner and impact boundaries on append", async () => {
    const ledger = await createLedger();
    const rows = [
      resolve(1, "abcdef012345"),
      resolve(2, undefined, { commit: "a".repeat(40), layer: "docs" }),
      signal(3, "s", { tool: `t${"a_.:-".repeat(25)}z9`, owner: `@s/${"a".repeat(211)}` }),
      signal(4, "s", { tool: "t" }),
      report(5, "s", { impact: "blocked" }),
      report(6, "s"),
    ];
    for (const [i, row] of rows.entries()) {
      await expect(appendEvent(ledger.file, row, createClock(i + 1))).resolves.toStrictEqual(row);
    }
    await expect(ledger.read()).resolves.toStrictEqual({ events: rows, skipped: 0 });
  });

  test.each(clipping)(
    "stores exact well-formed diagnostic text for $label",
    async ({ error, accepted }) => {
      const ledger = await createLedger();
      const expected = signal(1, "s", { tool: "bash", error: accepted });
      await expect(
        appendEvent(ledger.file, { ...expected, error }, createClock()),
      ).resolves.toStrictEqual(expected);
      await expect(ledger.readRaw()).resolves.toBe(`${json(expected)}\n`);
      await expect(ledger.read()).resolves.toStrictEqual({ events: [expected], skipped: 0 });
    },
  );

  test("reads verdict-free historical triage at zero cost but rejects negative and infinite cost", async () => {
    const historical = triage(1, "0123456789ab", {
      model: "test-model",
      ledgerDigest: "0".repeat(64),
      trace: "trace-1",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: 0 },
    });
    const row = json(historical);
    await expect(
      readText(
        [
          row,
          row.replace('"cost":0', '"cost":-0.01'),
          row.replace('"cost":0', '"cost":1e400'),
        ].join("\n"),
      ),
    ).resolves.toStrictEqual({ events: [historical], skipped: 2 });
  });

  test("keeps legacy malformed UTF-16 on read and cleans display text without changing group identity", async () => {
    const saved = signal(1, "s", { error: "bad \ud800", fingerprint: "read: bad \ud800" });
    const good = signal(2, "t", { error: "well 🌱", fingerprint: "read: well 🌱" });
    const result = await readText(`${json(saved)}\n${json(good)}`);
    expect(result).toStrictEqual({ events: [saved, good], skipped: 0 });
    expect(
      deriveGroups(result.events).map(({ id, example, fingerprint, fingerprints }) => ({
        id,
        example,
        fingerprint,
        fingerprints,
      })),
    ).toStrictEqual([
      {
        id: groupId("pi-claude", "read: well 🌱"),
        example: "well 🌱",
        fingerprint: "read: well 🌱",
        fingerprints: ["read: well 🌱"],
      },
      {
        id: groupId("pi-claude", "read: bad \ud800"),
        example: "bad �",
        fingerprint: "read: bad �",
        fingerprints: ["read: bad �"],
      },
    ]);
  });

  test("rejects a retired calls draft before creating the ledger", async () => {
    const ledger = await createLedger();
    const draft = signal(1, "s");
    Object.assign(draft, calls(1, "s"));
    await expect(appendEvent(ledger.file, draft, ledger.clock)).rejects.toThrow(
      new TypeError("Not a valid calls event for the feedback ledger."),
    );
    await expect(stat(ledger.file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("reads all calls-map keys and rejects invalid counts without losing valid batches", async () => {
    const keys = ["_lookup", "__proto__", "constructor", "", "工具🔎", "x".repeat(129)];
    const tools = Object.fromEntries(keys.map((key) => [key, { calls: 1, failures: 0 }]));
    const valid = [
      calls(1, "a", { tools }),
      calls(2, "b"),
      calls(3, "c", {
        tools: { read: { calls: 0, failures: 0 }, bash: { calls: 1, failures: 1 } },
      }),
    ];
    const invalid = [
      { calls: 0, failures: 1 },
      { calls: -1, failures: 0 },
      { calls: 1, failures: -1 },
      { calls: 1.5, failures: 0 },
      { calls: 1, failures: 0.5 },
    ].map((counts, i) => calls(i + 4, "a", { tools: { read: counts } }));
    const read = await readText([...valid, ...invalid].map((row) => json(row)).join("\n"));
    expect(read.skipped).toBe(5);
    expect(read.events.map((event) => callsEntries(event))).toStrictEqual(
      valid.map((event) => callsEntries(event)),
    );
  });

  test("keeps exact printable call IDs at stamping and drops unsafe IDs instead of rewriting them", async () => {
    const ledger = await createLedger();
    const append = async (draft: EventDraft) => appendEvent(ledger.file, draft, createClock());
    const bare = signal(1, "s");
    for (const toolCallId of invalidLinks) {
      await expect(append({ ...bare, toolCallId })).resolves.toStrictEqual(bare);
    }
    for (const toolCallId of ["!", "~", maxId]) {
      await expect(append({ ...bare, toolCallId })).resolves.toStrictEqual({ ...bare, toolCallId });
    }
    await expect(append({ ...user(1, "s"), toolCallIds: invalidLinks })).resolves.toStrictEqual(
      user(1, "s"),
    );
    await expect(
      append({ ...report(1, "s"), toolCallIds: ["good", maxId, "good", ...invalidLinks] }),
    ).resolves.toStrictEqual({ ...report(1, "s"), toolCallIds: ["good", maxId] });
  });

  test("exports only the last 64 distinct safe report links and does not re-redact old rows", async () => {
    const ledger = await createLedger();
    const ids = Array.from({ length: 65 }, (_, i) => `read-${i}`);
    const exported = { ...report(1, "s"), toolCallIds: ids.slice(1) };
    await expect(
      appendEvent(
        ledger.file,
        { ...report(1, "s"), toolCallIds: [...ids, "read-0", ...invalidLinks] },
        createClock(),
      ),
    ).resolves.toStrictEqual(exported);
    await expect(ledger.readRaw()).resolves.toBe(`${json(exported)}\n`);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [exported], skipped: 0 });
    const historicalSignal = signal(2, "s", { toolCallId: secret });
    const historicalUser = user(3, "s", { toolCallIds: [secret, maxId] });
    await expect(
      readText(
        [
          historicalSignal,
          historicalUser,
          { ...exported, toolCallIds: ids },
          { ...historicalUser, toolCallIds: [] },
          { ...historicalSignal, toolCallId: "x x" },
        ]
          .map((row) => json(row))
          .join("\n"),
      ),
    ).resolves.toStrictEqual({ events: [historicalSignal, historicalUser], skipped: 3 });
  });
});
