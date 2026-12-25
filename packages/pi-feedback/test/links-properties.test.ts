import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import { propertySettings } from "../../../test-support/hegel-settings.ts";
import { groupId } from "../fingerprint.ts";
import type { LedgerEvent, Report, UserReport } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import type { Group } from "../queue.ts";
import type { Rate } from "../rates.ts";
import { report, resolveEvent, signal } from "./events.ts";
import type { SignalOptions } from "./events.ts";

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

const LINK_OWNERS = ["pi-claude", "pi-skills"] as const;
const LINK_FINGERPRINTS = ["read: ENOENT", "bash: timeout"] as const;
const LINK_CALLS = ["call-1", "call-2", "call-3", "call-4"] as const;
const linkCases = [
  "links two groups",
  "user report linked",
  "model report linked",
  "reopened by a linked report",
  "linked report in a close's millisecond",
  "group resolved after the link",
] as const;

function drawLinkIds(
  tc: TestCase,
  earlier: ReadonlyArray<LedgerEvent>,
  session: string,
): Array<string> | undefined {
  const written = earlier.flatMap((event) =>
    event.type === "signal" && event.session === session && event.toolCallId !== undefined
      ? [event.toolCallId]
      : [],
  );
  const ids = tc.draw(
    arrays(sampledFrom([...new Set(written), "call-unknown"]), { maxSize: 3 }),
    "linked calls",
  );

  return ids.length === 0 ? undefined : [...new Set(ids)];
}

function drawLinkedReport(
  tc: TestCase,
  n: number,
  session: string,
  earlier: ReadonlyArray<LedgerEvent>,
): Report | UserReport {
  const toolCallIds = drawLinkIds(tc, earlier, session);
  const owner = tc.draw(sampledFrom([...LINK_OWNERS, "unattributed"]), "report owner");
  const base: Report | UserReport = tc.draw(booleans(), "user report")
    ? {
        type: "user",
        id: report({ n, session }).id,
        at: report({ n, session }).at,
        session,
        owner,
        fingerprint: "user/it broke",
        reason: "it broke",
      }
    : report({ n, session, owner, impact: tc.draw(booleans(), "blocked") ? "blocked" : "slowed" });

  return toolCallIds === undefined ? base : { ...base, toolCallIds };
}

function drawLinkedSignal(
  tc: TestCase,
  options: SignalOptions,
  earlier: ReadonlyArray<LedgerEvent>,
): LedgerEvent {
  const used = new Set(
    earlier.flatMap((event) =>
      event.type === "signal" && event.session === options.session && event.toolCallId !== undefined
        ? [event.toolCallId]
        : [],
    ),
  );
  const free = LINK_CALLS.filter((id) => !used.has(id));
  const toolCallId =
    free.length === 0 ? `call-${String(options.n)}` : tc.draw(sampledFrom(free), "call id");
  const excluded = tc.draw(booleans(), "excluded");

  return {
    ...signal(excluded ? { ...options, cause: "parallel-batch" } : options),
    toolCallId,
  };
}

function drawLinkEvents(tc: TestCase): Array<LedgerEvent> {
  const count = tc.draw(integers({ minValue: 0, maxValue: 14 }), "count");
  const events: Array<LedgerEvent> = [];
  let time = 1;

  for (let n = 1; n <= count; n += 1) {
    time += Number(!tc.draw(booleans(), "same millisecond"));
    const { at } = signal({ n: time, session: "a" });
    const session = tc.draw(sampledFrom([...SESSIONS]), "session");
    const owner = tc.draw(sampledFrom([...LINK_OWNERS]), "owner");
    const fingerprint = tc.draw(sampledFrom([...LINK_FINGERPRINTS]), "fingerprint");
    const shape = tc.draw(integers({ minValue: 0, maxValue: 3 }), "shape");

    if (shape === 0) {
      events.push({ ...drawLinkedSignal(tc, { n, session, owner, fingerprint }, events), at });
    } else if (shape === 1 || shape === 2) {
      events.push({ ...drawLinkedReport(tc, n, session, events), at });
    } else {
      events.push({ ...resolveEvent(n, groupId(owner, fingerprint)), at });
    }
  }

  return events;
}

function linkedGroupsOf(
  event: Report | UserReport,
  events: ReadonlyArray<LedgerEvent>,
): Set<string> {
  const ids = new Set(event.toolCallIds);

  return new Set(
    events.flatMap((other) =>
      other.type === "signal" &&
      other.session === event.session &&
      other.toolCallId !== undefined &&
      ids.has(other.toolCallId)
        ? [groupId(other.owner, other.fingerprint)]
        : [],
    ),
  );
}

function counts(events: ReadonlyArray<LedgerEvent>) {
  return deriveGroups(events)
    .map(
      ({ linkedReports: _linked, userReports: _users, blocked: _blocked, rank: _rank, ...rest }) =>
        rest,
    )
    .toSorted((a, b) => Number(a.id > b.id) - Number(a.id < b.id));
}

function reopenedByReport(
  { id, status, resolution }: Pick<Group, "id" | "status" | "resolution">,
  linked: ReadonlyArray<Report | UserReport>,
  events: ReadonlyArray<LedgerEvent>,
): boolean {
  return (
    status === "resolved" &&
    linked.some(
      (event) => event.at >= (resolution?.at ?? "") && linkedGroupsOf(event, events).has(id),
    )
  );
}

function resolvedAfter(
  group: string,
  event: Report | UserReport,
  events: ReadonlyArray<LedgerEvent>,
): boolean {
  return events.some(
    (other) => other.type === "resolve" && other.group === group && other.at > event.at,
  );
}

function checkMembership(
  event: Report | UserReport,
  events: ReadonlyArray<LedgerEvent>,
  hit: (label: (typeof linkCases)[number]) => void,
): void {
  const groups = new Map(deriveGroups(events).map((group) => [group.id, group]));

  for (const id of linkedGroupsOf(event, events)) {
    const group = groups.get(id);
    assert.ok(group !== undefined, id);
    const own = event.type === "user" ? group.userReports : group.linkedReports;
    const other = event.type === "user" ? group.linkedReports : group.userReports;
    const cleared = resolvedAfter(id, event, events);

    assert.equal(own.includes(event.id), !cleared, `${event.id} in ${id}`);
    assert.ok(!other.includes(event.id), `${event.id} in the other list of ${id}`);

    if (cleared) {
      hit("group resolved after the link");
    }
  }
}

function checkNotRecord(tc: TestCase, hit: (label: (typeof linkCases)[number]) => void): void {
  const events = drawLinkEvents(tc);
  const linked = events.filter(
    (event): event is Report | UserReport =>
      (event.type === "report" || event.type === "user") && linkedGroupsOf(event, events).size > 0,
  );
  const unlinked = new Set(linked.map((event) => event.id));

  const alone = counts(events.filter((event) => !unlinked.has(event.id)));

  assert.deepEqual(
    counts(events),
    alone.map((group) => {
      const reopened = reopenedByReport(group, linked, events);

      return reopened ? { ...group, status: "reopened" } : group;
    }),
  );

  if (alone.some((group) => reopenedByReport(group, linked, events))) {
    hit("reopened by a linked report");
  }

  for (const event of linked) {
    checkMembership(event, events, hit);
    hit(event.type === "user" ? "user report linked" : "model report linked");

    if (
      alone.some(
        ({ id, resolution }) =>
          resolution?.at === event.at && linkedGroupsOf(event, events).has(id),
      )
    ) {
      hit("linked report in a close's millisecond");
    }

    if (linkedGroupsOf(event, events).size > 1) {
      hit("links two groups");
    }
  }
}

describe("linked report properties", () => {
  test("linking moves reports into their failure's group without changing signal occurrences", async () =>
    reachRun(propertySettings(), scenarios.slice(0, 2), checkLinking));

  test("linked model and user reports never add to any group's records or sessions, reopen it unless written before it was resolved, and are listed in every group they link to until it is resolved, including a report that links two groups", async () =>
    reachRun(propertySettings(1000), linkCases, checkNotRecord));

  test("rates are null without call counts and otherwise between 0 and 1", async () =>
    reachRun(propertySettings(), scenarios.slice(2), checkRates));
});
