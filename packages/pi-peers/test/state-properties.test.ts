import assert from "node:assert/strict";
import { Hegel } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { integers, oneOf, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { MAX_BUDGET_MS } from "../protocol/schema.js";
import { createState } from "../state/core.js";
import type { SessionState } from "../state/core.js";
import type { AdmitInput, AdmissionOutcome, Delivery } from "../state/types.js";
import { inboxFixture, wireDelivery } from "./inbox-session-fixture.js";

const receiver = { machineId: "beta", sessionId: "receiver", runtimeNonce: "b".repeat(32) };
const sender = { machineId: "alpha", sessionId: "sender", runtimeNonce: "a".repeat(32) };
const settings = propertySettings(200);

type Step = {
  action: number;
  id: number;
  body: number;
  advance: number;
  size: number;
  resend: number;
};

type ModelReceipt = {
  body: string;
  admittedAt: number;
  active: boolean;
  key: string;
  bytes: number;
};

type Model = {
  now: number;
  authorized: boolean;
  queue: boolean;
  offers: number;
  entries: Map<number, ModelReceipt>;
};

function expire(model: Model): void {
  for (const [id, receipt] of model.entries) {
    if (!receipt.active && model.now >= receipt.admittedAt + 600_000) {
      model.entries.delete(id);
    }
  }
}

function activeBytes(model: Model): number {
  return [...model.entries.values()]
    .filter((receipt) => receipt.active)
    .reduce((sum, receipt) => sum + receipt.bytes, 0);
}

const INBOX_BYTES = 1300;

function contentFor(model: Model, step: Step): string {
  const prior = model.entries.get(step.id);

  return prior !== undefined && step.resend === 0
    ? prior.body
    : `value:${step.body}:${"x".repeat(step.size)}`;
}

function inputFor(id: number, content: string) {
  return {
    from: sender,
    to: receiver,
    scopeId: "team",
    message: { id: id.toString(16).padStart(32, "0"), kind: "update", format: "text", content },
  } as const;
}

function deliveryBytes(id: number, content: string): number {
  return (
    Buffer.byteLength(
      JSON.stringify({
        v: 2,
        op: "deliver",
        rid: "0".repeat(32),
        budgetMs: MAX_BUDGET_MS,
        ...inputFor(id, content),
      }),
    ) + 4
  );
}

const baseBytes = deliveryBytes(0, "value:0:");

function expectedAdmission(model: Model, step: Step, bytes: number, content: string): string {
  if (!model.authorized) {
    return "forbidden";
  }

  const prior = model.entries.get(step.id);

  if (prior !== undefined) {
    return prior.body === content ? "admitted" : "id_conflict";
  }

  if (model.entries.size === 5) {
    return "receipts";
  }

  const active = [...model.entries.values()].filter((entry) => entry.active).length;

  return active >= 3 || activeBytes(model) + bytes > INBOX_BYTES || !model.queue
    ? "inbox"
    : "admitted";
}

function applySend(state: SessionState, model: Model, step: Step): void {
  const content = contentFor(model, step);
  const input = inputFor(step.id, content);
  const bytes = deliveryBytes(step.id, content);
  const expected = expectedAdmission(model, step, bytes, content);
  const actual = state.admit(input);
  const decision = actual.tag === "admitted" ? "admitted" : actual.code;

  const reason =
    actual.tag === "not_admitted" && actual.code === "overloaded" ? actual.resource : decision;

  assert.equal(reason, expected);

  if (expected === "admitted" && !model.entries.has(step.id)) {
    model.entries.set(step.id, {
      body: content,
      admittedAt: model.now,
      active: true,
      key: JSON.stringify([
        sender.machineId,
        sender.sessionId,
        sender.runtimeNonce,
        receiver.machineId,
        receiver.sessionId,
        receiver.runtimeNonce,
        "team",
        input.message.id,
      ]),
      bytes,
    });
    model.offers++;
  }
}

function applyPayloadControl(state: SessionState, model: Model, step: Step): void {
  const known = [...model.entries.values()];
  const entry = model.entries.get(step.id) ?? known[step.id % Math.max(1, known.length)];

  if (entry === undefined) {
    return;
  }

  if (step.action === 2) {
    state.retire(entry.key);
    entry.active = false;
  } else {
    state.take(entry.key);
  }
}

function applyEnvironmentControl(model: Model, step: Step): void {
  switch (step.action) {
    case 4: {
      model.now += step.advance;
      break;
    }

    case 5: {
      model.authorized = !model.authorized;
      break;
    }

    case 6: {
      model.queue = !model.queue;
      break;
    }

    default: {
      throw new Error("Invalid generated environment action");
    }
  }
}

function applyStep(state: SessionState, model: Model, step: Step): void {
  expire(model);

  if (step.action === 2 || step.action === 3) {
    applyPayloadControl(state, model, step);
  } else if (step.action >= 4 && step.action <= 6) {
    applyEnvironmentControl(model, step);
  } else {
    applySend(state, model, step);
  }

  expire(model);
  const stats = state.stats();
  assert.equal(stats.receipts, model.entries.size);
  assert.equal(
    stats.inboxMessages,
    [...model.entries.values()].filter((receipt) => receipt.active).length,
  );
  assert.equal(stats.inboxBytes, activeBytes(model));
}

function assertAdmissionTrace(steps: ReadonlyArray<Step>): void {
  const model: Model = { now: 0, authorized: true, queue: true, offers: 0, entries: new Map() };
  const offers: Array<Delivery> = [];

  const state = createState({
    peer: receiver,
    scopeIds: ["team"],
    clock: () => model.now,
    authorize: () => model.authorized,
    offer: (delivery) => {
      if (!model.queue) {
        return false;
      }

      offers.push(delivery);

      return true;
    },
    limits: { inboxMessages: 3, inboxBytes: INBOX_BYTES, receipts: 5 },
  });

  for (const step of steps) {
    applyStep(state, model, step);
    assert.equal(offers.length, model.offers);
  }
}

const sizeGenerator = oneOf(
  integers({ minValue: 0, maxValue: INBOX_BYTES + 100 }),
  integers({ minValue: 0, maxValue: 32 }),
  sampledFrom(
    [1, 2].flatMap((count) =>
      [-1, 0, 1].map((delta) => Math.max(0, Math.floor(INBOX_BYTES / count) - baseBytes + delta)),
    ),
  ),
);

function assertSingleDelivery(size: number, unit: string): void {
  const content = unit.repeat(size) || "x";

  const state = createState({
    peer: receiver,
    scopeIds: ["team"],
    clock: () => 0,
    authorize: () => true,
    offer: () => true,
    limits: { inboxMessages: 3, inboxBytes: INBOX_BYTES, receipts: 5 },
  });

  const bytes = deliveryBytes(1, content);
  const actual = state.admit(inputFor(1, content));

  if (bytes <= INBOX_BYTES) {
    assert.equal(actual.tag, "admitted");
    assert.equal(state.stats().inboxBytes, bytes);
  } else {
    assert.deepStrictEqual(
      actual.tag === "not_admitted" && actual.code === "overloaded"
        ? [actual.code, actual.resource]
        : actual.tag,
      ["overloaded", "inbox"],
    );
    assert.equal(state.stats().inboxBytes, 0);
  }
}

const actionGenerator = oneOf(integers({ minValue: 0, maxValue: 7 }), sampledFrom([0, 2]));

const advanceGenerator = oneOf(
  integers({ minValue: 0, maxValue: 700_000 }),
  sampledFrom([1, 299_999, 300_000, 300_001, 599_999, 600_000]),
);

describe("Hegel bounded state/fault traces against independent models", () => {
  test(
    "admission, lost ACK retries, queue failure, retirement and expiry model",
    { timeout: propertyTimeout(30_000) },
    () => {
      new Hegel((tc) => {
        const count = tc.draw(integers({ minValue: 0, maxValue: 40 }), "length");
        const steps: Array<Step> = [];

        for (let index = 0; index < count; index++) {
          steps.push({
            action: tc.draw(actionGenerator, `action${index}`),
            id: tc.draw(integers({ minValue: 0, maxValue: 7 }), `id${index}`),
            body: tc.draw(integers({ minValue: 0, maxValue: 3 }), `body${index}`),
            advance: tc.draw(advanceGenerator, `advance${index}`),
            size: tc.draw(sizeGenerator, `size${index}`),
            resend: tc.draw(integers({ minValue: 0, maxValue: 2 }), `resend${index}`),
          });
        }

        assertAdmissionTrace(steps);
      })
        .settings(settings)
        .runSync();
    },
  );

  test("single delivery admission flips exactly at the inbox byte limit", () => {
    new Hegel((tc) => {
      const unit = tc.draw(sampledFrom(["x", "é", "界", "😀"]), "unit");
      const width = Buffer.byteLength(unit);
      const edge = Math.floor((INBOX_BYTES - baseBytes + 8) / width);

      const size = tc.draw(
        oneOf(
          sampledFrom([edge - 2, edge - 1, edge, edge + 1, edge + 2]),
          integers({ minValue: 1, maxValue: 2 * edge }),
        ),
        "size",
      );

      assertSingleDelivery(size, unit);
    })
      .settings(settings)
      .runSync();
  });
});

const relationLifetime = 86_400_000;
const otherNonce = { ...sender, runtimeNonce: "c".repeat(32) };
const scopes = ["team", "other"];

function admissionFixture(peer = receiver, limits?: Parameters<typeof createState>[0]["limits"]) {
  const env = { now: 0, available: true };
  const offered: Array<Delivery> = [];
  const options = {
    peer,
    scopeIds: scopes,
    clock: () => env.now,
    authorize: () => true,
    offer: (delivery: Delivery) => {
      offered.push(delivery);
      return env.available;
    },
  };
  const state = createState(limits === undefined ? options : { ...options, limits });
  return { env, offered, state };
}

const scopedLabels = [
  "scope",
  "nonce",
  "machine",
  "session",
  "status",
  "format",
  "repeat at full",
] as const;

function scopedVariant(base: AdmitInput, axis: (typeof scopedLabels)[number]): AdmitInput {
  const { from, message } = base;
  const variants: Record<(typeof scopedLabels)[number], AdmitInput> = {
    scope: { ...base, scopeId: "other" },
    nonce: { ...base, from: otherNonce },
    machine: { ...base, from: { ...from, machineId: "gamma" } },
    session: { ...base, from: { ...from, sessionId: "alternate" } },
    status: { ...base, message: { ...message, status: "blocked" } },
    format: { ...base, message: { ...message, format: "markdown" } },
    "repeat at full": { ...base },
  };
  return variants[axis];
}

function admissionDecision(outcome: AdmissionOutcome): string {
  if (outcome.tag === "admitted") {
    return outcome.correlation;
  }
  return outcome.code === "overloaded" ? outcome.resource : outcome.code;
}

function scopedTrace(tc: TestCase, hit: (axis: (typeof scopedLabels)[number]) => void): void {
  const axis = tc.draw(sampledFrom(scopedLabels), "same-id difference");
  const id = tc.draw(integers({ minValue: 0, maxValue: 32 }), "id");
  const suffix = tc.draw(integers({ minValue: 0, maxValue: 99 }), "body suffix");
  const to = tc.draw(
    sampledFrom([receiver, { ...receiver, runtimeNonce: "d".repeat(32) }]),
    "receiver",
  );
  const base = { ...inputFor(id, `first ${suffix}`), to };
  const variant = scopedVariant(base, axis);
  tc.note(`Initial tuple ${JSON.stringify(base)}; axis ${axis}`);
  const separate = !sameAddress(base, variant);
  const fixture = admissionFixture(to, { inboxMessages: separate ? 2 : 1 });
  const original = fixture.state.admit(base);
  assert.equal(admissionDecision(original), "none");
  const repeated = fixture.state.admit(variant);
  assert.equal(
    admissionDecision(repeated),
    separate || axis === "repeat at full" ? "none" : "id_conflict",
  );
  assert.deepStrictEqual(fixture.state.admit(base), original);
  assert.equal(
    admissionDecision(
      fixture.state.admit({ ...base, message: { ...base.message, id: "f".repeat(32) } }),
    ),
    "inbox",
  );
  const expected = separate ? [base, variant] : [base];
  assert.equal(fixture.offered.length, expected.length);
  for (const payload of expected) {
    const taken = fixture.state.take();
    assert.ok(taken);
    const { from, to: recipient, scopeId, message } = taken;
    assert.deepStrictEqual({ from, to: recipient, scopeId, message }, payload);
  }
  assert.equal(fixture.state.take(), undefined);
  hit(axis);
}

function sameAddress(left: AdmitInput, right: AdmitInput): boolean {
  return left.scopeId === right.scopeId && JSON.stringify(left.from) === JSON.stringify(right.from);
}

const replyLabels = [
  "verified",
  "wrong nonce",
  "wrong scope",
  "expired unknown",
  "original after expiry",
] as const;

function replyActions(tc: TestCase) {
  const before = tc.draw(integers({ minValue: 0, maxValue: 1 }), "ms before deadline");
  const after = tc.draw(integers({ minValue: 0, maxValue: 1 }), "ms after deadline");
  const scopeId = tc.draw(sampledFrom(scopes), "request scope");
  const other = scopeId === "team" ? "other" : "team";
  const reissue = tc.draw(sampledFrom([false, true]), "remember again");
  const request = { ...inputFor(0, "work").message, kind: "request" } as const;
  const first = {
    ...inputFor(1, "progress"),
    scopeId,
    message: {
      ...inputFor(1, "progress").message,
      kind: "reply",
      replyTo: { sender: receiver, messageId: request.id },
    },
  } satisfies AdmitInput;
  return { before, after, scopeId, other, reissue, request, first };
}

function replyTrace(tc: TestCase, hit: (label: (typeof replyLabels)[number]) => void): void {
  const { before, after, scopeId, other, reissue, request, first } = replyActions(tc);
  tc.note(`A request to ${sender.runtimeNonce} in ${scopeId} expires at ${relationLifetime}`);
  const { state, env, offered } = admissionFixture();
  assert.equal(state.rememberOutgoing({ to: sender, scopeId, message: request }).tag, "ok");
  env.now = relationLifetime - 1 - before;
  const active = [
    [first, "verified", "verified"],
    [{ ...first, from: otherNonce }, "invalid_correlation", "wrong nonce"],
    [{ ...first, scopeId: other }, "invalid_correlation", "wrong scope"],
  ] as const;
  for (const [input, expected, label] of active) {
    assert.equal(admissionDecision(state.admit(input)), expected, label);
    hit(label);
  }
  env.now = relationLifetime + after;
  const late = { ...first, message: { ...first.message, id: "f".repeat(32) } };
  assert.equal(admissionDecision(state.admit(late)), "unresolved");
  hit("expired unknown");
  assert.equal(admissionDecision(state.admit(first)), "verified");
  hit("original after expiry");
  if (reissue) {
    assert.equal(state.rememberOutgoing({ to: sender, scopeId, message: request }).tag, "ok");
    assert.equal(admissionDecision(state.admit(late)), "unresolved");
    assert.equal(
      admissionDecision(
        state.admit({ ...first, message: { ...first.message, id: "e".repeat(32) } }),
      ),
      "verified",
    );
  }
  assert.deepStrictEqual(
    offered.map(({ correlation }) => correlation),
    reissue ? ["verified", "unresolved", "verified"] : ["verified", "unresolved"],
  );
}

const fanoutLabels = [
  "cap",
  "same requester",
  "independent scope",
  "independent work",
  "offer refusal",
  "default cap",
  "expired capacity",
] as const;

function fanoutRequest(id: number, requester: number, scopeId: string, workId: number) {
  const base = inputFor(id, `request ${id}`);
  const work = {
    kind: "request",
    origin: receiver,
    requestId: inputFor(workId, "root").message.id,
  } as const;
  return {
    ...base,
    from: { ...sender, runtimeNonce: (requester + 1).toString(16).repeat(32) },
    scopeId,
    message: { ...base.message, kind: "request", work },
  } satisfies AdmitInput;
}

type FanoutRequest = ReturnType<typeof fanoutRequest>;

function fanoutModel(cap: number) {
  const ledger: Array<{ input: FanoutRequest; expiry: number }> = [];
  const fixture = admissionFixture(receiver, cap === 8 ? undefined : { recipientsPerWork: cap });
  const { state, env, offered } = fixture;
  function send(input: FanoutRequest, available = true): string {
    const before = state.stats();
    const matching = ledger.filter(
      ({ input: other, expiry }) =>
        expiry > env.now &&
        other.scopeId === input.scopeId &&
        other.message.work.requestId === input.message.work.requestId,
    );
    const requesters = new Set(matching.map(({ input: other }) => other.from.runtimeNonce));
    const allowed = requesters.has(input.from.runtimeNonce) || requesters.size < cap;
    const offerDecision = available ? "none" : "inbox";
    const expected = allowed ? offerDecision : "relations";
    const offers = offered.length;
    env.available = available;
    assert.equal(admissionDecision(state.admit(input)), expected, JSON.stringify(input));
    assert.equal(offered.length - offers, Number(allowed));
    if (expected === "none") {
      ledger.push({ input, expiry: env.now + relationLifetime });
      assert.equal(state.stats().relations, before.relations + 1);
    } else {
      assert.deepStrictEqual(state.stats(), before);
    }
    return expected;
  }
  return { env, send };
}

function fanoutTrace(tc: TestCase, hit: (label: (typeof fanoutLabels)[number]) => void): void {
  const cap = tc.draw(sampledFrom([1, 2, 3, 8]), "distinct requester cap");
  const repeated = tc.draw(integers({ minValue: 0, maxValue: cap - 1 }), "existing requester");
  const primary = tc.draw(sampledFrom(scopes), "primary scope");
  const secondary = primary === "team" ? "other" : "team";
  tc.note(`Fill ${primary} with ${cap} distinct nonces, then retry a refused nonce after expiry`);
  const { send, env } = fanoutModel(cap);
  const request = (id: number, requester: number) => fanoutRequest(id, requester, primary, 0);
  for (let index = 0; index < cap; index++) {
    assert.equal(send(request(index, index)), "none");
  }
  assert.equal(send(request(8, cap)), "relations");
  hit("cap");
  if (cap === 8) {
    hit("default cap");
  }
  assert.equal(send(request(9, repeated)), "none");
  hit("same requester");
  const separate = fanoutRequest(10, cap, secondary, 0);
  assert.equal(send(separate, false), "inbox");
  assert.equal(send(separate), "none");
  hit("offer refusal");
  hit("independent scope");
  assert.equal(send(fanoutRequest(11, cap, primary, 1)), "none");
  hit("independent work");
  env.now = relationLifetime;
  assert.equal(send(request(8, cap)), "none");
  hit("expired capacity");
}

async function assertScopedReplies(index: number, scopeId: string): Promise<void> {
  const fixture = inboxFixture();
  const other = scopeId === "team" ? "other" : "team";
  const delivery = wireDelivery(index);

  try {
    fixture.register();
    assert.equal(fixture.deliver({ ...delivery, scopeId }).tag, "admitted");
    assert.equal(fixture.deliver({ ...delivery, scopeId: other }).tag, "admitted");
    const {
      details: { value },
    } = await fixture.tool.run("peers_take", { limit: 2 });
    assert.ok("messages" in value);
    const [first, second] = value.messages;
    assert.ok(first && second);
    assert.notEqual(first.id, second.id);
    const args = { to: first.from, kind: "reply", content: "answer" };
    const raw = await fixture.tool.run("peers_send", { ...args, replyTo: first.messageId });
    const wrong = await fixture.tool.run("peers_send", {
      ...args,
      replyTo: first.id,
      scope: other,
    });
    assert.equal(raw.isError, true);
    assert.equal(wrong.isError, true);
    assert.equal(fixture.sends.length, 0);
    await fixture.tool.run("peers_send", { ...args, replyTo: first.id });
    await fixture.tool.run("peers_send", { ...args, replyTo: second.id, scope: other });
    assert.deepStrictEqual(
      fixture.sends.map((send) => [send.scopeId, send.message.replyTo]),
      [
        [scopeId, { sender: delivery.from, messageId: delivery.message.id }],
        [other, { sender: delivery.from, messageId: delivery.message.id }],
      ],
    );
  } finally {
    fixture.session.close();
  }
}

describe("scoped admission and request relations", () => {
  test("only an exact scoped identity reuses the first immutable payload and receipt", async () =>
    reachRun(propertySettings(), scopedLabels, scopedTrace));

  test("responses match exact live outgoing relations without reclassifying retained receipts", async () =>
    reachRun(propertySettings(), replyLabels, replyTrace));

  test("request fanout counts distinct requesters per scoped work and commits only accepted offers", async () =>
    reachRun(propertySettings(), fanoutLabels, fanoutTrace));

  test("scoped taken aliases route both replies and reject ambiguous wire ids or mismatched scopes", async () => {
    await new Hegel(async (tc) => {
      const index = tc.draw(integers({ minValue: 0, maxValue: 99_999 }), "message id");
      const scopeId = tc.draw(sampledFrom(scopes), "first delivery scope");
      await assertScopedReplies(index, scopeId);
    })
      .settings(propertySettings())
      .run();
  });

  test("reply to a taken message never silently routes to a later message's scope", async () => {
    const fixture = inboxFixture();
    try {
      fixture.register();
      const first = wireDelivery(0);
      const later = { ...first, scopeId: "other", message: { ...first.message, content: "later" } };
      assert.equal(fixture.deliver(first).tag, "admitted");
      assert.equal(fixture.deliver(later).tag, "admitted");
      const result = await fixture.tool.run("peers_take", { limit: 2 });
      const taken = result.details.value;
      assert.ok("messages" in taken);
      const [original, collision] = taken.messages;
      assert.ok(original);
      assert.ok(collision);
      assert.equal(original.scopeId, "team");
      assert.equal(collision.scopeId, "other");
      await fixture.tool.run("peers_send", {
        to: original.from,
        kind: "reply",
        replyTo: original.id,
        content: "answer to the first message",
      });
      assert.deepStrictEqual(
        fixture.sends
          .filter(({ scopeId }) => scopeId !== original.scopeId)
          .map(({ scopeId }) => scopeId),
        [],
      );
    } finally {
      fixture.session.close();
    }
  });
});
