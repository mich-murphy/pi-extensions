import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { integers, permutations, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import { propertySettings } from "../../../test-support/hegel-settings.ts";
import { groupId } from "../fingerprint.ts";
import { listReports } from "../queue.ts";
import { report, resolveEvent, signal } from "./events.ts";

const scenarios = ["reports present", "no reports"] as const;

function drawReportHistory(tc: TestCase, scenario: (typeof scenarios)[number]) {
  if (scenario === "no reports") {
    return [];
  }
  const count = tc.draw(integers({ minValue: 0, maxValue: 6 }), "extra reports");
  const marked = report({ n: 10, session: "first" });
  const details = {
    parentOrSelf: "ancestor",
    model: "test-model",
    piVersion: "test",
    evidence: "pi-path",
    pathExisted: true,
    workaround: "Repeat with a local fixture",
  } as const;
  const reports = [
    { ...marked, ...details },
    { ...marked, ...details, id: report({ n: 11, session: "first" }).id },
    ...Array.from({ length: count }, (_, i) => report({ n: 12 + i, session: `extra-${i}` })),
  ];
  return reports;
}

describe("explicit report projection", () => {
  test("preserves saved fields of distinct reports and orders tied copies after resolution", async () =>
    reachRun(propertySettings(), scenarios, (tc, hit) => {
      const scenario = tc.draw(sampledFrom(scenarios), "scenario");
      const reports = drawReportHistory(tc, scenario);
      const group = groupId("pi-claude", "pi-claude/workaround");
      const noise = [signal({ n: 2, session: "signal" }), resolveEvent(90, group)];
      const copies = reports.slice(0, tc.draw(integers({ minValue: 1, maxValue: 2 }), "copies"));
      const history = tc.draw(permutations([...reports, ...noise, ...copies]), "read order");
      assert.deepEqual(
        listReports(history),
        reports.toReversed().map((saved) => ({ ...saved, group })),
      );
      hit(scenario);
    }));
});
