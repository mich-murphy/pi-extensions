import assert from "node:assert/strict";
import { describe, expect, test } from "vitest";
import {
  createHost,
  createLedger,
  createSession,
  report,
  rowAt,
  rowId,
  user,
} from "./support/index.ts";
import type { TemporaryLedger } from "./support/index.ts";

const reportParams = {
  kind: "workaround",
  area: "pi-claude",
  component: "pi-claude",
  expected: "Stable output",
  actual: "Output changed",
  impact: "slowed",
  summary: "Synthetic report",
} as const;

function reportHost(ledger: TemporaryLedger) {
  const host = createHost(ledger, { session: createSession("session-a", { header: null }) });
  host.registerTool({
    name: "claude_helper",
    sourceInfo: { path: `${ledger.dir}/packages/pi-claude/index.ts`, source: "extension" },
  });
  return host;
}

function reportNote(n: number, group: string, owner: string, summary: string) {
  return {
    type: "custom",
    id: `entry-${n}`,
    parentId: n === 1 ? null : `entry-${n - 1}`,
    timestamp: rowAt(n),
    customType: "feedback-report",
    data: { group, owner, summary },
  };
}

describe("Redaction in feedback reports", () => {
  test.each([
    {
      style: "an assignment",
      secret: "abc123secretvalue",
      original: [
        "Token=abc123secretvalue broke at line 12",
        "token=abc123secretvalue  broke at LINE 40",
      ],
      saved: ["Token=<secret> broke at line 12", "token=<secret>  broke at LINE 40"],
      fingerprint: "user/token=<secret> broke at line <n>",
      group: "99481f1e1a76",
    },
    {
      style: "a case-sensitive token",
      secret: "AKIAABCDEFGHIJKLMNOP",
      original: [
        "Failure AKIAABCDEFGHIJKLMNOP at line 12",
        "failure AKIAABCDEFGHIJKLMNOP  at LINE 40",
      ],
      saved: ["Failure <secret> at line 12", "failure <secret>  at LINE 40"],
      fingerprint: "user/failure <secret> at line <n>",
      group: "2a3a00bce09f",
    },
  ] as const)(
    "records both user repeats and groups them after redacting $style",
    async ({ original, saved: [first, second], secret, fingerprint, group }) => {
      const ledger = await createLedger();
      const host = createHost(ledger, { session: createSession("session-a", { header: null }) });
      await host.start();
      await host.command(original[0]);
      await host.command(original[1]);
      const rows = [
        user(1, "session-a", { fingerprint, reason: first, piVersion: "1.10.0" }),
        user(2, "session-a", { at: rowAt(1), fingerprint, reason: second, piVersion: "1.10.0" }),
      ];
      await expect(ledger.read()).resolves.toStrictEqual({ events: rows, skipped: 0 });
      await expect(ledger.readRaw()).resolves.not.toContain(secret);
      expect(host.session().getEntries()).toStrictEqual([
        reportNote(1, group, "unattributed", first),
        reportNote(2, group, "unattributed", second),
      ]);
      const queue = await ledger.cli(["queue", "--json"]);
      expect(queue).toMatchObject({ code: 0, stderr: "" });
      const groups: unknown = JSON.parse(queue.stdout);
      expect(groups).toMatchObject([
        {
          id: group,
          owner: "unattributed",
          fingerprint,
          fingerprints: [fingerprint],
          records: 2,
          sessions: 1,
          userReports: [rowId(1), rowId(2)],
        },
      ]);
    },
  );

  test("stores only the masked report summary and session note", async () => {
    const ledger = await createLedger();
    const host = reportHost(ledger);
    await host.start();
    const summary = "Report 1: password=<secret>";
    const result = await host.dispatch({
      ...reportParams,
      expected: "Success",
      actual: "Failure",
      summary: "Report 1: password=FAKEN!",
    });
    expect(result.details).toStrictEqual({
      status: "recorded",
      group: "7d9e3a368f94",
      owner: "pi-claude",
    });
    const expected = report(1, "session-a", {
      area: "pi-claude",
      fingerprint: "pi-claude: pi-claude/workaround",
      expected: "Success",
      actual: "Failure",
      summary,
      piVersion: "1.10.0",
    });
    await expect(ledger.read()).resolves.toStrictEqual({ events: [expected], skipped: 0 });
    await expect(ledger.readRaw()).resolves.not.toContain("FAKEN!");
    expect(host.session().getEntries()).toStrictEqual([
      reportNote(1, "7d9e3a368f94", "pi-claude", summary),
    ]);
  });

  test.each([
    {
      component: "password=Z",
      savedComponent: "password=<secret>",
      fingerprint: "pi-claude: password=<secret>",
      group: "e01fd03e1a1e",
    },
    {
      component: "renderer",
      savedComponent: "renderer",
      fingerprint: "pi-claude: renderer/workaround",
      group: "f8023ca60bb8",
    },
  ])(
    "uses the persisted group for a standalone report and resolution of $component",
    async ({ component, savedComponent, fingerprint, group }) => {
      const ledger = await createLedger();
      const host = reportHost(ledger);
      await host.start();
      const result = await host.dispatch({ ...reportParams, component });
      expect(result.details).toStrictEqual({ status: "recorded", group, owner: "pi-claude" });
      const expected = report(1, "session-a", {
        area: "pi-claude",
        component: savedComponent,
        fingerprint,
        summary: "Synthetic report",
        expected: "Stable output",
        actual: "Output changed",
        piVersion: "1.10.0",
      });
      await expect(ledger.read()).resolves.toStrictEqual({ events: [expected], skipped: 0 });
      expect(host.session().getEntries()).toStrictEqual([
        reportNote(1, group, "pi-claude", "Synthetic report"),
      ]);
      await expect(ledger.readRaw()).resolves.not.toContain("password=Z");
      const listing = await ledger.cli(["reports", "--json"]);
      expect(listing).toMatchObject({ code: 0, stderr: "" });
      expect(JSON.parse(listing.stdout)).toStrictEqual([{ ...expected, group }]);
      const queue = await ledger.cli(["queue", "--json"]);
      expect(queue).toMatchObject({ code: 0, stderr: "" });
      expect(JSON.parse(queue.stdout)).toMatchObject([
        {
          id: group,
          owner: "pi-claude",
          fingerprint,
          fingerprints: [fingerprint],
          records: 1,
          sessions: 1,
          status: "open",
        },
      ]);
      assert.equal(result.details.status, "recorded");
      await expect(
        ledger.cli(["resolve", result.details.group, "abc1234", "test"]),
      ).resolves.toStrictEqual({
        code: 0,
        stderr: "",
        stdout: `Resolved ${group} with abc1234 (test).\n`,
      });
      await expect(ledger.read()).resolves.toMatchObject({
        events: [
          expected,
          {
            type: "resolve",
            group,
            commit: "abc1234",
            layer: "test",
          },
        ],
        skipped: 0,
      });
    },
  );
});
