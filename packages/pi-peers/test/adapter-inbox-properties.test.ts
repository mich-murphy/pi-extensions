import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import type { Message } from "../protocol/schema.js";
import { inboxFixture, wireDelivery } from "./inbox-session-fixture.js";
import type { WireDelivery } from "./inbox-session-fixture.js";

type Fixture = ReturnType<typeof inboxFixture>;

async function withInbox(run: (fixture: Fixture) => Promise<void>, fixture = inboxFixture()) {
  vi.useFakeTimers({
    toFake: ["performance", "setImmediate", "clearImmediate", "setTimeout", "clearTimeout"],
  });
  try {
    fixture.register();
    await run(fixture);
  } finally {
    fixture.session.close();
    vi.useRealTimers();
  }
}

const fifoLabels = [
  "64-full",
  "byte-full before 64",
  "partial batch",
  "offline drain",
  "duplicate after drain",
] as const;

function wireCharge(delivery: WireDelivery): number {
  return 4 + Buffer.byteLength(JSON.stringify(delivery));
}

function fifoOracle(fixture: Fixture) {
  const pending: Array<WireDelivery> = [];
  let bytes = 0;
  function send(delivery: WireDelivery) {
    const charge = wireCharge(delivery);
    const fits = pending.length < 64 && bytes + charge <= 1_048_576;
    const result = fixture.deliver(delivery);
    assert.equal(
      result.tag,
      fits ? "admitted" : "not_admitted",
      `inbox count ${pending.length}, bytes ${bytes}, next ${charge}`,
    );
    if (fits) {
      pending.push(delivery);
      bytes += charge;
    } else {
      assert.deepStrictEqual(result, {
        tag: "not_admitted",
        messageId: delivery.message.id,
        code: "overloaded",
        resource: "inbox",
      });
    }
    return fits;
  }
  async function take(limit: number) {
    const expected = pending.splice(0, limit);
    const result = await fixture.tool.run("peers_take", { limit });
    const { value } = result.details;
    assert.ok("messages" in value, JSON.stringify(value));
    const actual = value.messages.map(
      ({ sender, scopeId, messageId, kind, format, content, status }) => [
        sender,
        scopeId,
        messageId,
        kind,
        format,
        content,
        status,
      ],
    );
    assert.deepStrictEqual(
      actual,
      expected.map(({ from, scopeId, message: { id, kind, format, content, status } }) => [
        from,
        scopeId,
        id,
        kind,
        format,
        content,
        status,
      ]),
    );
    bytes -= expected.reduce((sum, delivery) => sum + wireCharge(delivery), 0);
    assert.equal(fixture.session.status().inboxMessages, pending.length);
    assert.equal(fixture.session.status().inboxBytes, bytes);
  }
  return { pending, send, take };
}

function drawBurst(tc: TestCase) {
  const mode = tc.draw(
    integers({ minValue: 0, maxValue: 9 }),
    "0=count bound; 1=byte bound; otherwise=mixed small burst",
  );
  const limit = tc.draw(integers({ minValue: 1, maxValue: 8 }), "batch limit");
  const unit = tc.draw(sampledFrom(["x", "é", "界", "😀"]), "character");
  const width = Buffer.byteLength(unit);
  const short = tc.draw(integers({ minValue: 1, maxValue: 36 }), "short body width");
  const count = mode < 2 ? 65 : limit + 2;
  const large = mode === 1 ? 23_900 : short * width;
  const burst = Array.from({ length: count }, (_, index) => {
    const content = `${index}: ${unit.repeat(Math.max(0, Math.floor(large / width) - (index % 3)))}`;
    const metadata: Partial<Message> =
      index % 2 === 0 ? { format: "markdown", status: "in_progress" } : { kind: "request" };
    return wireDelivery(index, { ...metadata, content });
  });
  tc.note(`Burst ${count}; UTF-8 max ${large} bytes; take limit ${limit}`);
  return { burst, limit };
}

async function fifoTrace(
  tc: TestCase,
  hit: (label: (typeof fifoLabels)[number]) => void,
  fixture: Fixture,
) {
  const { burst, limit } = drawBurst(tc);
  const recovery = vi.spyOn(fixture.session.client, "recoverForTool");
  const model = fifoOracle(fixture);
  const refused = burst.find((delivery) => !model.send(delivery));
  const oldest = model.pending[0];
  assert.ok(oldest);
  if (refused !== undefined) {
    hit(model.pending.length === 64 ? "64-full" : "byte-full before 64");
  }
  fixture.disconnect();
  await model.take(limit);
  assert.ok(model.pending.length > 0);
  hit("partial batch");
  hit("offline drain");
  fixture.register();
  if (refused !== undefined) {
    assert.equal(model.send(refused), true);
  }
  while (model.pending.length !== 0) {
    await model.take(limit);
  }
  const before = fixture.host.pumps;
  assert.equal(fixture.deliver(oldest).tag, "admitted");
  assert.equal(fixture.host.pumps, before);
  await model.take(limit);
  hit("duplicate after drain");
  assert.equal(recovery.mock.calls.length, 0);
}

const policyLabels = [
  "configured not effective",
  "wrong nonce existing id",
  "local denied",
  "remote delegated",
  "duplicate after scope loss",
] as const;

async function checkPolicy(
  fixture: Fixture,
  input: WireDelivery,
  expected: "admitted" | "no_route" | "forbidden" | "unavailable",
  enqueue: boolean,
) {
  const before = fixture.session.status();
  const pump = fixture.host.pumps;
  const sent = fixture.sends.length;
  const received = fixture.deliver(input);
  const expectedDelivery = expected === "unavailable" ? "forbidden" : expected;
  assert.equal(received.tag === "admitted" ? received.tag : received.code, expectedDelivery);
  assert.equal(fixture.host.pumps - pump, Number(enqueue));
  assert.equal(fixture.sends.length, sent);
  const after = fixture.session.status();
  assert.equal(after.inboxMessages - before.inboxMessages, Number(enqueue));
  assert.equal(after.receipts - before.receipts, Number(enqueue));
  assert.equal(after.inboxBytes - before.inboxBytes, enqueue ? wireCharge(input) : 0);
  await checkOutboundPolicy(fixture, input, expected === "no_route" ? "admitted" : expected);
}

async function checkOutboundPolicy(
  fixture: Fixture,
  input: WireDelivery,
  expected: "admitted" | "forbidden" | "unavailable",
) {
  const sent = fixture.sends.length;
  const outbound = await fixture.session.send(input.from, input.scopeId, input.message);
  const allowed = expected === "admitted";
  assert.equal(outbound.tag === "not_admitted" ? outbound.code : outbound.tag, expected);
  assert.equal(fixture.sends.length - sent, Number(allowed));
  if (allowed) {
    assert.deepStrictEqual(fixture.sends.at(-1)?.to, input.from);
  }
}

async function assertPolicyTrace(
  tc: TestCase,
  hit: (label: (typeof policyLabels)[number]) => void,
) {
  const kept = tc.draw(sampledFrom(["team", "other"]), "effective scope after narrowing");
  const removed = kept === "team" ? "other" : "team";
  const localPush = tc.draw(sampledFrom([false, true]), "local push grant");
  const remote = { ...wireDelivery(0), scopeId: kept };
  const local = { ...remote.from, machineId: remote.to.machineId };
  const policies = localPush
    ? [{ machineId: local.machineId, scopeId: kept, permissions: ["push" as const] }]
    : [];
  const fixture = inboxFixture(policies);
  tc.note(`The new registration drops ${removed}; local push in ${kept}: ${localPush}`);
  await withInbox(async () => {
    await checkPolicy(fixture, remote, "admitted", true);
    hit("remote delegated");
    await checkPolicy(
      fixture,
      { ...remote, to: { ...remote.to, runtimeNonce: "c".repeat(32) } },
      "no_route",
      false,
    );
    hit("wrong nonce existing id");
    await checkPolicy(
      fixture,
      { ...remote, from: local },
      localPush ? "admitted" : "forbidden",
      localPush,
    );
    if (!localPush) {
      hit("local denied");
    }
    const retained = { ...remote, scopeId: removed };
    await checkPolicy(fixture, retained, "admitted", true);
    fixture.disconnect();
    fixture.register([kept]);
    await checkPolicy(fixture, retained, "unavailable", false);
    hit("duplicate after scope loss");
    await checkPolicy(fixture, { ...wireDelivery(1), scopeId: removed }, "unavailable", false);
    await checkOutboundPolicy(fixture, { ...retained, from: local }, "unavailable");
    hit("configured not effective");
    await checkPolicy(fixture, remote, "admitted", false);
  }, fixture);
  assert.equal(fixture.notices.length, 0);
}

const wakeLabels = [
  "inactive idle",
  "inactive settle",
  "inactive compaction",
  "duplicate after abort",
  "exact re-arms",
  "foreign keeps outstanding",
  "partial take keeps pending",
] as const;

function checkNotice(content: unknown, count: number, sender: string) {
  assert.equal(typeof content, "string");
  assert.ok(String(content).startsWith(`${count} peer message`));
  assert.ok(String(content).includes(`on machine ${sender}`));
  assert.ok(!String(content).includes("[[PRIVATE BODY"));
}

function compact(fixture: Fixture) {
  fixture.session.afterCompaction();
  vi.runAllTimers();
}

function inactiveWake(fixture: Fixture, phase: "idle" | "settle" | "compaction") {
  fixture.host.active = false;
  fixture.host.idle = phase !== "settle";
  const probes = {
    idle: () => {
      fixture.session.pumpIdle();
    },
    settle: () => {
      assert.equal(fixture.session.beforeSettle({ entries: [], outcome: "completed" }), undefined);
    },
    compaction: () => {
      compact(fixture);
    },
  };
  probes[phase]();
  assert.equal(fixture.notices.length, 0);
  fixture.host.active = true;
  fixture.host.idle = true;
}

function firstWake(
  fixture: Fixture,
  hit: (label: (typeof wakeLabels)[number]) => void,
  index: number,
) {
  const delivery = wireDelivery(index);
  assert.equal(fixture.deliver(delivery).tag, "admitted");
  fixture.session.pumpIdle();
  const first = fixture.notices[0];
  assert.ok(first);
  assert.equal(first.customType, "peers-wake");
  assert.equal(first.display, false);
  checkNotice(first.content, 1, delivery.from.machineId);
  fixture.session.afterCompaction(true);
  assert.equal(fixture.deliver(delivery).tag, "admitted");
  fixture.session.observed({
    role: "custom",
    customType: first.customType,
    details: first.details,
  });
  fixture.session.pumpIdle();
  assert.equal(fixture.notices.length, 1);
  hit("duplicate after abort");
  return delivery;
}

function observeWake(
  fixture: Fixture,
  delivery: WireDelivery,
  partial: boolean,
  hit: (label: (typeof wakeLabels)[number]) => void,
) {
  const second = wireDelivery(101);
  fixture.deliver(second);
  fixture.session.pumpIdle();
  const previous = fixture.notices.at(-1);
  assert.ok(previous);
  assert.equal(fixture.notices.length, 2);
  fixture.deliver(wireDelivery(102));
  const count = partial ? 2 : 3;
  if (partial) {
    assert.equal(fixture.session.take(1).messages.length, 1);
    hit("partial take keeps pending");
  }
  fixture.session.observed({
    role: "custom",
    customType: "peers-wake",
    details: { noticeId: "foreign" },
  });
  compact(fixture);
  assert.equal(fixture.notices.length, 2);
  hit("foreign keeps outstanding");
  fixture.session.observed({ role: "custom", customType: "peers-wake", details: previous.details });
  compact(fixture);
  assert.equal(fixture.notices.length, 3);
  checkNotice(fixture.notices.at(-1)?.content, count, delivery.from.machineId);
  hit("exact re-arms");
}

async function assertWakeTrace(tc: TestCase, hit: (label: (typeof wakeLabels)[number]) => void) {
  const phase = tc.draw(sampledFrom(["idle", "settle", "compaction"] as const), "inactive phase");
  const index = tc.draw(integers({ minValue: 0, maxValue: 100 }), "first message id");
  const partial = tc.draw(sampledFrom([true, false]), "partially take before observing");
  tc.note(`No take tool at ${phase}; partial take before acknowledgement: ${partial}`);
  await withInbox(async (fixture) => {
    const original = firstWake(fixture, hit, index);
    fixture.session.take(1);
    const initialNotices = fixture.notices.splice(0);
    assert.equal(initialNotices.length, 1);
    fixture.deliver(wireDelivery(200));
    inactiveWake(fixture, phase);
    hit(`inactive ${phase}`);
    fixture.session.pumpIdle();
    assert.equal(fixture.notices.length, 1);
    const previous = fixture.notices[0];
    assert.ok(previous);
    fixture.session.observed({
      role: "custom",
      customType: "peers-wake",
      details: previous.details,
    });
    observeWake(fixture, original, partial, hit);
  });
}

const waitLabels = [
  "disconnect before mail",
  "mail before abort",
  "timeout before abort",
  "dispose while waiting",
  "renewed after cancel",
] as const;

async function waitTrace(
  tc: TestCase,
  hit: (label: (typeof waitLabels)[number]) => void,
  fixture: Fixture,
) {
  const first = tc.draw(
    sampledFrom(["disconnect", "mail", "timeout", "dispose", "abort"] as const),
    "first terminal event",
  );
  const seconds = tc.draw(integers({ minValue: 1, maxValue: 8 }), "wait duration");
  tc.note(`First completion: ${first} at the ${seconds}s deadline boundary`);
  const original = new AbortController();
  const waiting = fixture.session.waitForMessage(seconds, original.signal);
  assert.equal(fixture.session.status().waiting, true);
  assert.equal(await fixture.session.waitForMessage(seconds), "busy");
  vi.advanceTimersByTime(seconds * 1000 - 1);
  assert.equal(fixture.session.status().waiting, true);
  const delivery = wireDelivery(0);
  const actions = {
    disconnect: () => {
      fixture.disconnect();
    },
    mail: () => fixture.deliver(delivery),
    timeout: () => vi.advanceTimersByTime(1),
    dispose: () => {
      fixture.session.close();
    },
    abort: () => {
      original.abort();
    },
  };
  actions[first]();
  const outcomes = {
    disconnect: "disconnected",
    mail: "message",
    timeout: "timed_out",
    dispose: "closed",
    abort: "cancelled",
  };
  assert.equal(await waiting, outcomes[first]);
  assert.equal(fixture.session.status().waiting, false);
  assert.equal(vi.getTimerCount(), 0);
  await afterWait(fixture, first, original, delivery, hit);
}

async function afterWait(
  fixture: Fixture,
  first: "disconnect" | "mail" | "timeout" | "dispose" | "abort",
  original: AbortController,
  delivery: WireDelivery,
  hit: (label: (typeof waitLabels)[number]) => void,
) {
  if (first === "dispose") {
    assert.equal(await fixture.session.waitForMessage(1), "closed");
    hit("dispose while waiting");
    return;
  }
  if (first === "mail") {
    original.abort();
    assert.deepStrictEqual(
      fixture.session.take(1).messages.map(({ message }) => message),
      [delivery.message],
    );
    hit("mail before abort");
  }
  fixture.register();
  const next = fixture.session.waitForMessage(2);
  original.abort();
  assert.equal(fixture.session.status().waiting, true);
  const later = wireDelivery(1);
  assert.equal(fixture.deliver(later).tag, "admitted");
  assert.equal(await next, "message");
  assert.deepStrictEqual(
    fixture.session.take(1).messages.map(({ message }) => message),
    [later.message],
  );
  assert.equal(vi.getTimerCount(), 0);
  const labels = {
    disconnect: "disconnect before mail",
    timeout: "timeout before abort",
    abort: "renewed after cancel",
    mail: "mail before abort",
  } as const;
  hit(labels[first]);
}

describe("adapter inbox traces", () => {
  test(
    "public takes drain admitted payloads FIFO within both capacity limits, even offline",
    { timeout: propertyTimeout(5000, 80) },
    async () =>
      reachRun(propertySettings(80), fifoLabels, async (tc, hit) => {
        await withInbox(async (fixture) => {
          await fifoTrace(tc, hit, fixture);
          assert.equal(fixture.sends.length, 0);
        });
      }),
  );

  test("delivery and send authorization follow effective scopes before dedupe", async () =>
    reachRun(propertySettings(), policyLabels, assertPolicyTrace));

  test("only new mail wakes a usable take tool and unrelated observations do not acknowledge it", async () =>
    reachRun(propertySettings(), wakeLabels, assertWakeTrace));

  test("the first eligible waiter event wins and leaves no timer or stale slot", async () =>
    reachRun(propertySettings(), waitLabels, async (tc, hit) => {
      await withInbox(async (fixture) => {
        await waitTrace(tc, hit, fixture);
        assert.equal(fixture.session.status().waiting, false);
      });
    }));
});
