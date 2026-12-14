import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import { propertySettings } from "../../../test-support/hegel-settings.ts";
import { groupId } from "../fingerprint.ts";
import type { LedgerEvent } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import type { Rate } from "../rates.ts";
import { report, resolveEvent, signal } from "./events.ts";

const SESSIONS = ["a", "b"] as const;
const CALL_IDS = ["call-1", "call-2", "call-3"] as const;
const scenarios = ["linked report", "unlinked report", "known rate", "resolved"] as const;

type Drawn = { readonly events: Array<LedgerEvent>; readonly withResolve: boolean };

function drawEvents(tc: TestCase, allowResolve: boolean): Drawn {
  const count = tc.draw(integers({ minValue: 0, maxValue: 12 }), "count");
  const events: Array<LedgerEvent> = [];
  let withResolve = false;

  for (let n = 1; n <= count; n += 1) {
    const session = tc.draw(sampledFrom([...SESSIONS]), "session");
    const toolCallId = tc.draw(sampledFrom([...CALL_IDS]), "call id");
    const shape = tc.draw(integers({ minValue: 0, maxValue: allowResolve ? 4 : 3 }), "shape");

    if (shape === 0) {
      events.push({ ...signal({ n, session }), toolCallId });
    } else if (shape === 1) {
      const linked = tc.draw(booleans(), "linked");
      const base = report({
        n,
        session,
        impact: tc.draw(booleans(), "blocked") ? "blocked" : "slowed",
      });
      events.push(linked ? { ...base, toolCallIds: [toolCallId] } : base);
    } else if (shape === 2 || shape === 3) {
      const calls = tc.draw(integers({ minValue: 0, maxValue: 5 }), "calls");
      const failures = tc.draw(integers({ minValue: 0, maxValue: calls }), "failures");
      events.push({
        type: "calls",
        id: report({ n, session }).id,
        at: report({ n, session }).at,
        session,
        tools: { read: { calls, failures } },
      });
    } else {
      withResolve = true;
      events.push(resolveEvent(n, groupId("pi-claude", "read: ENOENT")));
    }
  }

  return { events, withResolve };
}

function withoutLinks(events: ReadonlyArray<LedgerEvent>): Array<LedgerEvent> {
  return events.map((event) => {
    if (event.type !== "report") {
      return event;
    }

    const { toolCallIds: _links, ...rest } = event;

    return rest;
  });
}

function assertRate(rate: Rate | null): void {
  if (rate === null) {
    return;
  }

  assert.ok(rate.records <= rate.calls || rate.calls === 0, JSON.stringify(rate));
  assert.equal(rate.rate === null, rate.calls === 0);
  assert.ok(rate.rate === null || (rate.rate >= 0 && rate.rate <= 1), JSON.stringify(rate));
}

function checkLinking(tc: TestCase, hit: (label: (typeof scenarios)[number]) => void): void {
  const { events } = drawEvents(tc, false);
  const linked = deriveGroups(events);
  const unlinked = deriveGroups(withoutLinks(events));
  const signals = events.filter((event) => event.type === "signal").length;
  const signalGroup = groupId("pi-claude", "read: ENOENT");
  const recordsOf = (groups: typeof linked) =>
    groups.find((group) => group.id === signalGroup)?.records ?? 0;
  const attached = linked.reduce((total, group) => total + group.linkedReports.length, 0);
  const total = (groups: typeof linked) => groups.reduce((sum, group) => sum + group.records, 0);

  assert.equal(recordsOf(linked), signals);
  assert.equal(recordsOf(unlinked), signals);
  assert.equal(total(linked) + attached, total(unlinked));
  assert.ok(linked.every((group) => group.records > 0 || group.linkedReports.length > 0));
  hit(attached > 0 ? "linked report" : "unlinked report");
}

function checkRates(tc: TestCase, hit: (label: (typeof scenarios)[number]) => void): void {
  const { events, withResolve } = drawEvents(tc, true);

  for (const group of deriveGroups(events)) {
    assertRate(group.rate);
    assertRate(group.rateBeforeResolve);
    assert.equal(
      group.rateBeforeResolve === null,
      group.tool === null || group.resolution === undefined,
    );

    if (group.rate !== null && group.rate.rate !== null) {
      hit("known rate");
    }
  }

  if (withResolve) {
    hit("resolved");
  }
}

describe("linked report properties", () => {
  test("linking moves reports into their failure's group without changing signal occurrences", async () =>
    reachRun(propertySettings(), scenarios.slice(0, 2), checkLinking));

  test("rates are null without call counts and otherwise between 0 and 1", async () =>
    reachRun(propertySettings(), scenarios.slice(2), checkRates));
});
