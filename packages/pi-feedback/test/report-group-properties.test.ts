import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { runCli } from "../commands.ts";
import { registerFeedback } from "../feedback.ts";
import { ledgerPath, readLedger } from "../ledger.ts";
import { deriveGroups, listReports } from "../queue.ts";
import { fakeClock } from "./events.ts";
import { fakePi } from "./fake-pi.ts";
import { FEEDBACK_NOTE_TYPE } from "./names.ts";

async function recordedLink(component: string, summary: string, resolve = false) {
  const root = await mkdtemp(join(tmpdir(), "pi-feedback-report-link-"));
  try {
    const pi = fakePi(root, root);
    const ledger = ledgerPath(root);
    registerFeedback(pi.pi, {
      ledger,
      packagesDir: root,
      ownPackages: ["pi-claude"],
      agentDir: root,
      home: root,
      piVersion: "test",
      clock: fakeClock(),
    });
    const { structuredContent } = await pi.call({
      kind: "workaround",
      area: "pi-claude",
      component,
      summary,
      expected: "Stable output",
      actual: "Output changed",
      impact: "slowed",
    });
    const { events } = await readLedger(ledger);
    const groups = deriveGroups(events);
    const reports = listReports(events);
    const [report] = reports;
    if (structuredContent.status !== "recorded" || report?.type !== "report") {
      throw new Error("Expected a recorded report for group-link verification");
    }
    const resolution = resolve
      ? await runCli(["resolve", structuredContent.group, "abc1234", "test"], {
          ledger,
          out: () => undefined,
          err: () => undefined,
        })
      : undefined;
    return {
      structuredContent,
      notes: pi.notes,
      report,
      groupIds: groups.map((group) => group.id),
      resolution,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("saved report links", () => {
  test("links the result and note to the resolvable group after fingerprint redaction", async () => {
    const { structuredContent, notes, report, groupIds, resolution } = await recordedLink(
      "password=Z",
      "Synthetic report",
      true,
    );
    expect(report.fingerprint).toBe("pi-claude: password=<secret>");
    expect({ result: structuredContent.group, notes, groupIds, resolution }).toStrictEqual({
      result: report.group,
      notes: [
        {
          customType: FEEDBACK_NOTE_TYPE,
          data: { group: report.group, owner: report.owner, summary: report.summary },
        },
      ],
      groupIds: [report.group],
      resolution: 0,
    });
  });
});
