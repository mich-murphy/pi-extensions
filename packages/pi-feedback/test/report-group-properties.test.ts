import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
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

const summaryKinds = ["unchanged", "redacted summary"] as const;

function summaryFor(kind: (typeof summaryKinds)[number], n: number): string {
  return kind === "unchanged" ? `Report ${n}` : `Report ${n}: password=FAKE${n}`;
}

describe("saved report links", () => {
  test(
    "links returned and noted IDs to the saved group when only the summary can change",
    async () =>
      reachRun(propertySettings(), summaryKinds, async (tc, hit) => {
        const kind = tc.draw(sampledFrom(summaryKinds), "summary case");
        const n = tc.draw(integers({ minValue: 1, maxValue: 50 }), "report variant");
        const component = tc.draw(
          sampledFrom(["pi-claude", "pi-claude adapter", " PI-CLAUDE "]),
          "component",
        );
        const { structuredContent, notes, report, groupIds } = await recordedLink(
          component,
          summaryFor(kind, n),
        );
        expect(groupIds).toStrictEqual([report.group]);
        expect(structuredContent.group).toBe(report.group);
        expect(notes).toMatchObject([
          { customType: FEEDBACK_NOTE_TYPE, data: { group: report.group } },
        ]);
        hit(kind);
      }),
    propertyTimeout(5000),
  );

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
