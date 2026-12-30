import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, integers, oneOf, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings.js";
import { createState } from "../state/core.js";
import type { AdmissionOutcome, Delivery } from "../state/types.js";
import { hexId, message, peer, remotePeer } from "./support/frames.js";

const from = peer({ sessionId: "sender" });
const to = remotePeer({ sessionId: "receiver" });
const scopeId = "team";
const limits = { inboxMessages: 3, inboxBytes: 1300, receipts: 5 };
const payload = (id: number, version: number, size: number) =>
  message({ id: hexId(id), content: `value:${version}:${"x".repeat(size)}` });
const key = (id: number) =>
  JSON.stringify([
    "alpha",
    "sender",
    "a".repeat(32),
    "beta",
    "receiver",
    "b".repeat(32),
    "team",
    hexId(id),
  ]);

function bytes(id: number, content: string) {
  return (
    4 +
    Buffer.byteLength(
      JSON.stringify({
        v: 2,
        op: "deliver",
        rid: "0".repeat(32),
        from,
        to,
        scopeId,
        budgetMs: 60_000,
        message: { id: hexId(id), kind: "update", format: "text", content },
      }),
    )
  );
}

const overhead = bytes(0, "value:0:");

type Row = {
  id: number;
  version: number;
  size: number;
  at: number;
  stage: "unread" | "taken" | "retired";
};
type Step =
  | { kind: "send" | "retry"; id: number; version: number; size: number }
  | { kind: "take" | "retire"; id: number }
  | { kind: "advance"; ms: number }
  | { kind: "togglePolicy" | "toggleOffer" };

function verdict(
  tag: "admitted" | "id_conflict" | "forbidden" | "receipts" | "inbox",
  id: number,
): AdmissionOutcome {
  const messageId = hexId(id);
  if (tag === "admitted") {
    return { tag, messageId, correlation: "none", durable: false };
  }
  if (tag === "inbox" || tag === "receipts") {
    return { tag: "not_admitted", messageId, code: "overloaded", resource: tag };
  }
  return { tag: "not_admitted", messageId, code: tag };
}

function delivery(id: number, version: number, size: number): Delivery {
  return {
    from,
    to,
    scopeId,
    message: payload(id, version, size),
    key: key(id),
    correlation: "none",
    bytes: overhead + size,
  };
}

function assertTrace(steps: ReadonlyArray<Step>) {
  let rows: Array<Row> = [];
  let now = 0;
  let allow = true;
  let open = true;
  let expectedOffers = 0;
  let actualOffers = 0;
  const core = createState({
    peer: to,
    scopeIds: [scopeId],
    limits,
    clock: () => now,
    authorize: () => allow,
    offer: () => {
      actualOffers++;
      return open;
    },
  });

  function counters() {
    const held = rows.filter(({ stage }) => stage !== "retired");
    return {
      inboxMessages: held.length,
      inboxBytes: held.length * overhead + held.reduce((sum, row) => sum + row.size, 0),
      receipts: rows.length,
      relations: 0,
    };
  }

  function send(id: number, version: number, size: number, prior?: Row) {
    if (!allow) {
      return verdict("forbidden", id);
    }
    if (prior !== undefined) {
      return verdict(
        prior.size === size && prior.version === version ? "admitted" : "id_conflict",
        id,
      );
    }
    const used = counters();
    if (used.receipts === 5) {
      return verdict("receipts", id);
    }
    if (used.inboxMessages === 3 || used.inboxBytes + overhead + size > 1300) {
      return verdict("inbox", id);
    }
    expectedOffers++;
    if (!open) {
      return verdict("inbox", id);
    }
    rows.push({ id, version, size, at: now, stage: "unread" });
    return verdict("admitted", id);
  }

  function apply(step: Step) {
    switch (step.kind) {
      case "togglePolicy": {
        allow = !allow;
        break;
      }
      case "toggleOffer": {
        open = !open;
        break;
      }
      case "advance": {
        now += step.ms;
        break;
      }
      case "send":
      case "retry":
      case "take":
      case "retire": {
        break;
      }
    }
    rows = rows.filter(({ at, stage }) => stage !== "retired" || now - at < 600_000);
    switch (step.kind) {
      case "send":
      case "retry": {
        const { id } = step;
        const prior = rows.find((row) => row.id === id);
        const { version, size } = step.kind === "retry" ? (prior ?? step) : step;
        assert.deepEqual(
          core.admit({ from, to, scopeId, message: payload(id, version, size) }),
          send(id, version, size, prior),
        );
        break;
      }
      case "take": {
        const unread = rows.find(({ id, stage }) => id === step.id && stage === "unread");
        assert.deepEqual(
          core.take(key(step.id)),
          unread === undefined ? undefined : delivery(unread.id, unread.version, unread.size),
        );
        if (unread !== undefined) {
          unread.stage = "taken";
        }
        break;
      }
      case "retire": {
        const held = rows.find(({ id, stage }) => id === step.id && stage !== "retired");
        assert.equal(core.retire(key(step.id)), held !== undefined);
        if (held !== undefined) {
          held.stage = "retired";
        }
        break;
      }
      case "togglePolicy":
      case "toggleOffer":
      case "advance": {
        break;
      }
    }
  }

  for (const step of steps) {
    apply(step);
    rows = rows.filter(({ at, stage }) => stage !== "retired" || now - at < 600_000);
    assert.deepEqual(core.stats(), counters(), JSON.stringify(step));
    assert.equal(actualOffers, expectedOffers, JSON.stringify(step));
  }
}

const ids = integers({ minValue: 0, maxValue: 7 });
const sizes = oneOf(
  integers({ minValue: 0, maxValue: 32 }),
  integers({ minValue: 0, maxValue: 1400 }),
  sampledFrom([
    ...[-1, 0, 1].map((n) => 1300 - overhead + n),
    ...[-1, 0, 1].map((n) => 650 - overhead + n),
  ]),
);
const time = oneOf(
  integers({ minValue: 0, maxValue: 700_000 }),
  sampledFrom([1, 299_999, 300_000, 300_001, 599_999, 600_000]),
);
const kinds = sampledFrom([
  "send",
  "send",
  "send",
  "retry",
  "retry",
  "take",
  "retire",
  "retire",
  "advance",
  "togglePolicy",
  "toggleOffer",
] as const);
const send = (id: number): Step => ({ kind: "send", id, version: 0, size: 0 });
const retire = (id: number): Step => ({ kind: "retire", id });

function drawTrace(tc: TestCase) {
  const drawn = tc.draw(arrays(kinds, { maxSize: 40 }));
  let current = tc.draw(ids);
  return drawn.map((kind): Step => {
    switch (kind) {
      case "send": {
        current = tc.draw(ids);
        return {
          kind,
          id: current,
          version: tc.draw(integers({ minValue: 0, maxValue: 3 })),
          size: tc.draw(sizes),
        };
      }
      case "retry": {
        return { kind, id: current, version: 0, size: 0 };
      }
      case "take":
      case "retire": {
        return { kind, id: tc.draw(oneOf(sampledFrom([current]), ids)) };
      }
      case "advance": {
        return { kind, ms: tc.draw(time) };
      }
      case "togglePolicy":
      case "toggleOffer": {
        return { kind };
      }
    }
    throw new Error("Unexpected trace step");
  });
}

describe("receiving state against an independent update ledger", () => {
  test("retains five retired receipts with an empty inbox and refuses a sixth until expiry", () => {
    assertTrace([
      ...[0, 1, 2, 3, 4].flatMap((id) => [send(id), retire(id)]),
      send(5),
      { kind: "retry", id: 4, version: 2, size: 10 },
      { kind: "advance", ms: 599_999 },
      send(5),
      { kind: "advance", ms: 1 },
      send(5),
    ]);
  });

  test("keeps taken bytes charged and replays a receipt while both limits are full", () => {
    assertTrace([
      ...[0, 1, 2].flatMap((id) => [send(id), retire(id)]),
      { kind: "toggleOffer" },
      send(3),
      { kind: "toggleOffer" },
      { kind: "send", id: 3, version: 0, size: 650 - overhead },
      { kind: "take", id: 3 },
      { kind: "send", id: 4, version: 0, size: 650 - overhead },
      { kind: "retry", id: 3, version: 0, size: 0 },
      send(5),
      { kind: "togglePolicy" },
      { kind: "retry", id: 3, version: 0, size: 0 },
      { kind: "togglePolicy" },
      { kind: "send", id: 3, version: 1, size: 650 - overhead },
      { kind: "advance", ms: 600_000 },
      send(5),
      retire(3),
      send(5),
    ]);
  });

  test("matches decisions, accounting and offer count after each mixed operation", () => {
    assertHegel(propertySettings(100), (tc) => {
      assertTrace(drawTrace(tc));
    });
  });
});
