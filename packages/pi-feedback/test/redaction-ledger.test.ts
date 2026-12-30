import { describe, expect, test } from "vitest";
import { appendEvent, cleanLedgerText } from "../ledger.ts";
import type { EventDraft, LedgerEvent } from "../ledger.ts";
import { G, createLedger, dismiss, reopen, report, signal, user } from "./support/index.ts";

const fields = [
  {
    field: "error",
    row: signal(1, "session-a"),
    draft: {
      type: "signal",
      session: "session-a",
      owner: "pi-claude",
      fingerprint: "read: ENOENT",
      tool: "read",
      error: "",
    },
  },
  {
    field: "fingerprint",
    row: signal(1, "session-a"),
    draft: {
      type: "signal",
      session: "session-a",
      owner: "pi-claude",
      fingerprint: "",
      tool: "read",
      error: "ENOENT: no such file",
    },
  },
  {
    field: "actual",
    row: report(1, "session-a"),
    draft: {
      type: "report",
      session: "session-a",
      owner: "pi-claude",
      fingerprint: "pi-claude/workaround",
      kind: "workaround",
      component: "pi-claude",
      summary: "Scratch path changed between turns",
      expected: "One scratch path per session",
      actual: "",
      impact: "slowed",
    },
  },
  { field: "reason", row: reopen(1), draft: { type: "reopen", group: G, reason: "" } },
] as const satisfies ReadonlyArray<{ field: string; row: object; draft: EventDraft }>;

const lengths = [
  { length: 1999, astral: "", padding: 1984, expected: `${".".repeat(1984)} key <secret>\nZ` },
  { length: 2000, astral: "🌱", padding: 1983, expected: `🌱${".".repeat(1983)} key <secret>\nZ` },
  {
    length: 2001,
    astral: "🌱🌱",
    padding: 1982,
    expected: `🌱🌱${".".repeat(1675)}…${".".repeat(305)} key <secret>\nZ`,
  },
];

describe("Redaction in ledger rows", () => {
  test.each(fields.flatMap((field) => lengths.map((length) => ({ ...field, ...length }))))(
    "masks $field before clipping a cleaned length of $length and stores the exact row",
    async ({ field, row, draft, astral, padding, expected }) => {
      const ledger = await createLedger();
      const raw = `${astral}${".".repeat(padding)} key sk-SYNTHETIC${"X".repeat(25)}\nZ`;
      const expectedRow = { ...row, [field]: expected };
      await expect(
        appendEvent(ledger.file, { ...draft, [field]: raw }, ledger.clock),
      ).resolves.toStrictEqual(expectedRow);
      await expect(ledger.readRaw()).resolves.toBe(`${JSON.stringify(expectedRow)}\n`);
      await expect(ledger.read()).resolves.toStrictEqual({ events: [expectedRow], skipped: 0 });
    },
  );

  test("stores only masked text across reports, signals, user reports and status changes", async () => {
    const ledger = await createLedger();
    const synthetic = `sk-${"a".repeat(24)}`;
    const reason = [
      "reopened with password=fx24z",
      "  bearer\tZ!\r\nnext",
      "--password 'FAKE\tZ' next",
      "Bearer tokens are required",
      String.raw`echo\n${synthetic}\r${synthetic}\t${synthetic}`,
      `echo\n${synthetic}\t${synthetic}`,
      String.raw`\nsk-short`,
    ].join("\n");
    const drafts = [
      {
        type: "report",
        session: "report password=fx01z",
        owner: "pi-claude",
        ownerDir: "/synthetic/password=fx02z",
        fingerprint: "report fingerprint password=fx03z",
        model: "synthetic/password=fx04z",
        piVersion: "pi password=fx05z",
        kind: "workaround",
        area: "area password=fx06z",
        component: "component password=fx07z",
        summary: "summary password=fx08z",
        expected: "expected password=fx09z",
        actual: "actual password=fx10z",
        workaround: "workaround password=fx11z",
        impact: "slowed",
      },
      {
        type: "signal",
        session: "signal password=fx12z",
        owner: "pi-claude",
        ownerDir: "/synthetic/password=fx13z",
        fingerprint: "signal fingerprint password=fx14z",
        model: "synthetic/password=fx15z",
        piVersion: "pi password=fx16z",
        tool: "read",
        error: "error password=fx17z",
      },
      {
        type: "user",
        session: "user password=fx18z",
        owner: "unattributed",
        fingerprint: "user fingerprint password=fx19z",
        model: "synthetic/password=fx20z",
        piVersion: "pi password=fx21z",
        reason: "user reason password=fx22z",
      },
      { type: "dismiss", group: G, reason: "dismissed with password=fx23z" },
      { type: "reopen", group: G, reason },
    ] as const satisfies ReadonlyArray<EventDraft>;
    const rows = [
      report(1, "report password=<secret>", {
        ownerDir: "/synthetic/password=<secret>",
        fingerprint: "report fingerprint password=<secret>",
        model: "synthetic/password=<secret>",
        piVersion: "pi password=<secret>",
        area: "area password=<secret>",
        component: "component password=<secret>",
        summary: "summary password=<secret>",
        expected: "expected password=<secret>",
        actual: "actual password=<secret>",
        workaround: "workaround password=<secret>",
      }),
      signal(2, "signal password=<secret>", {
        ownerDir: "/synthetic/password=<secret>",
        fingerprint: "signal fingerprint password=<secret>",
        model: "synthetic/password=<secret>",
        piVersion: "pi password=<secret>",
        error: "error password=<secret>",
      }),
      user(3, "user password=<secret>", {
        fingerprint: "user fingerprint password=<secret>",
        model: "synthetic/password=<secret>",
        piVersion: "pi password=<secret>",
        reason: "user reason password=<secret>",
      }),
      dismiss(4, G, { reason: "dismissed with password=<secret>" }),
      reopen(5, G, {
        reason:
          "reopened with password=<secret>\n  bearer\t<secret>!\r\nnext\n--password '<secret>' next\nBearer tokens are required\necho\\n<secret>\\r<secret>\\t<secret>\necho\n<secret>\t<secret>\n\\nsk-short",
      }),
    ];
    const appended: Array<LedgerEvent> = [];
    for (const draft of drafts) {
      appended.push(await appendEvent(ledger.file, draft, ledger.clock));
      ledger.clock.advance(1);
    }
    const raw = await ledger.readRaw();
    expect(raw).not.toMatch(/fx[0-9]{2}z|sk-SYNTHETIC|FAKE|Bearer\\tZ!/iu);
    expect(raw.endsWith("\n")).toBe(true);
    const diskRows: Array<unknown> = [];
    for (const line of raw.slice(0, -1).split("\n")) {
      const row: unknown = JSON.parse(line);
      diskRows.push(row);
    }
    expect(diskRows).toStrictEqual(rows);
    expect(appended).toStrictEqual(rows);
    await expect(ledger.read()).resolves.toStrictEqual({ events: rows, skipped: 0 });
  });

  test("repairs lone surrogates without altering valid pairs in uncut ledger text", () => {
    expect(cleanLedgerText("a\ud800b 🌱 c\udfffz")).toBe("a�b 🌱 c�z");
  });
});
