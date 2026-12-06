import assert from "node:assert/strict";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Schema } from "effect";
import { beforeAll, describe, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import {
  PEERS_REPLY_CHANNEL,
  PEERS_REQUEST_CHANNEL,
  PeersRequest,
  peersClient,
} from "../peers-channel";
import type { PeersEvents, PeersReply, PeersSend } from "../peers-channel";

const TIMEOUT = 10;
const ABORTED = "The request was aborted before pi-peers answered.";
const NO_ANSWER =
  "pi-peers did not answer: it is not loaded, not set up or not connected in this session.";
const MISMATCH = "pi-peers answered with a reply of the wrong kind.";
const to = { machineId: "test", sessionId: "peer", runtimeNonce: "a".repeat(32) };
const decodeRequest = Schema.decodeUnknownSync(PeersRequest, { onExcessProperty: "error" });

function failure(id: string, note: string, code = "unavailable"): PeersReply {
  return { id, ok: false, code, note };
}

function listed(id: string, suffix = "sync"): PeersReply {
  return { id, ok: true, peers: [{ peer: to, scopeId: "team", label: suffix, self: false }] };
}

function harness() {
  const bus = createEventBus();
  const requests: Array<PeersRequest> = [];
  let listeners = 0;
  const reply = (data: unknown) => {
    bus.emit(PEERS_REPLY_CHANNEL, data);
  };
  bus.on(PEERS_REQUEST_CHANNEL, (data) => {
    const request = decodeRequest(data);
    requests.push(request);
    if (request.op === "list" && request.scope === "sync") {
      reply(listed(request.id));
    }
  });
  const events: PeersEvents = {
    emit: (channel, data) => {
      bus.emit(channel, data);
    },
    on: (channel, handler) => {
      const stop = bus.on(channel, handler);
      listeners++;
      return () => {
        listeners--;
        stop();
      };
    },
  };
  const assertPending = (expected: number) => {
    assert.equal(listeners, expected, "live reply subscriptions");
    assert.equal(vi.getTimerCount(), expected, "live response timers");
  };
  return { client: peersClient(events, { timeoutMs: TIMEOUT }), requests, reply, assertPending };
}

type Driver = ReturnType<typeof harness>;

async function withClock<T>(body: (driver: Driver) => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    return await body(harness());
  } finally {
    vi.useRealTimers();
  }
}

function sentRequest(h: Driver, index: number) {
  const request = h.requests[index];
  assert.ok(
    request?.op === "send" && request.messageId !== undefined,
    "send emitted with a wire ID",
  );
  return { ...request, messageId: request.messageId };
}

function listRequest(h: Driver, index: number) {
  const request = h.requests[index];
  assert.ok(request?.op === "list", "list emitted");
  return request;
}

function sendInput(n: number, explicit: boolean): PeersSend {
  const input: PeersSend = {
    to,
    scope: `team-${String(n)}`,
    message: { kind: "update", content: `test ${String(n)}` },
  };
  return explicit ? { ...input, messageId: n.toString(16).padStart(32, "0") } : input;
}

const outcomes = [
  { tag: "admitted" },
  { tag: "not_admitted", code: "denied" },
  { tag: "unknown", code: "uncertain" },
] as const;
const listPlans = ["listed", "list-got-send", "failure"] as const;
const sendPlans = ["admitted", "not_admitted", "unknown", "send-got-list", "failure"] as const;
const correlationLabels = [
  "reverse-correlation",
  "malformed-own-id",
  "list-got-send",
  "send-got-list",
  "admitted",
  "not_admitted",
  "unknown",
] as const;

function emitPair(h: Driver, replies: ReadonlyArray<PeersReply>) {
  for (const reply of replies) {
    h.reply({ id: reply.id, ok: true, peers: "malformed" });
  }
  h.reply(failure("foreign", "A different request"));
  h.assertPending(2);
  for (const [index, reply] of replies.entries()) {
    h.reply(reply);
    h.reply(failure(reply.id, "Duplicate must lose"));
    h.assertPending(replies.length - index - 1);
  }
}

async function assertCorrelation(
  tc: TestCase,
  hit: Hit<(typeof correlationLabels)[number]>,
  h: Driver,
): Promise<void> {
  const n = tc.draw(integers({ minValue: 0, maxValue: 100_000 }));
  const listPlan = tc.draw(sampledFrom(listPlans));
  const sendPlan = tc.draw(sampledFrom(sendPlans));
  const reverse = tc.draw(booleans());
  tc.note(`${listPlan}, ${sendPlan}, reverse=${String(reverse)}`);
  const list = h.client.list("team");
  const send = h.client.send(sendInput(n, false));
  const { id: listId } = listRequest(h, 0);
  const { id: sendId, messageId } = sentRequest(h, 1);
  assert.notEqual(listId, sendId);
  const listDelivery = {
    listed: listed(listId, `label ${String(n)}`),
    "list-got-send": { id: listId, ok: true, messageId, outcome: outcomes[0] } satisfies PeersReply,
    failure: failure(listId, "Scope refused", "forbidden"),
  }[listPlan];
  const sendDelivery = {
    admitted: { id: sendId, ok: true, messageId, outcome: outcomes[0] },
    not_admitted: { id: sendId, ok: true, messageId, outcome: outcomes[1] },
    unknown: { id: sendId, ok: true, messageId, outcome: outcomes[2] },
    "send-got-list": listed(sendId, `other ${String(n)}`),
    failure: failure(sendId, "Recipient refused", "forbidden"),
  } satisfies Record<(typeof sendPlans)[number], PeersReply>;
  const deliveries = [listDelivery, sendDelivery[sendPlan]];
  emitPair(h, reverse ? deliveries.toReversed() : deliveries);
  assert.deepStrictEqual(
    await list,
    listPlan === "list-got-send" ? failure(listId, MISMATCH) : listDelivery,
  );
  assert.deepStrictEqual(
    await send,
    sendPlan === "send-got-list" ? failure(sendId, MISMATCH) : sendDelivery[sendPlan],
  );
  if (reverse) {
    hit("reverse-correlation");
  }
  if (listPlan === "list-got-send") {
    hit(listPlan);
  }
  if (sendPlan !== "failure") {
    hit(sendPlan);
  }
  hit("malformed-own-id");
}

function watchedSignal() {
  const controller = new AbortController();
  const signal = controller.signal;
  const add = vi.spyOn(signal, "addEventListener");
  const remove = vi.spyOn(signal, "removeEventListener");
  return {
    controller,
    signal,
    assertReleased: () => {
      assert.equal(add.mock.calls.length, 1);
      assert.deepStrictEqual(remove.mock.calls, [["abort", add.mock.calls[0]?.[1]]]);
      add.mockRestore();
      remove.mockRestore();
    },
  };
}

async function assertPreAbortAndSync(h: Driver): Promise<void> {
  const stopped = AbortSignal.abort();
  const before = h.requests.length;
  const cancelled = await h.client.list("pre", stopped);
  assert.ok(!cancelled.ok && cancelled.code === "cancelled");
  assert.equal(h.requests.length, before, "pre-abort emits nothing");
  const { signal, assertReleased } = watchedSignal();
  const recovered = h.client.list("sync", signal);
  h.assertPending(1);
  assert.deepStrictEqual(await recovered, listed(listRequest(h, before).id));
  assertReleased();
}

const races = ["reply-wins-abort", "timeout-wins-late-reply", "abort-after-emit"] as const;
const cleanupLabels = [...races, "pre-abort-no-send", "sync-reply-clean"] as const;

async function assertCleanup(
  tc: TestCase,
  hit: Hit<(typeof cleanupLabels)[number]>,
  h: Driver,
): Promise<void> {
  const winner = tc.draw(sampledFrom(races));
  const gap = tc.draw(integers({ minValue: 1, maxValue: TIMEOUT - 1 }));
  tc.note(`${winner}; overlapping calls started ${String(gap)}ms apart`);
  const older = watchedSignal();
  const pending = h.client.list("old", older.signal);
  vi.advanceTimersByTime(gap);
  await assertPreAbortAndSync(h);
  hit("pre-abort-no-send");
  hit("sync-reply-clean");
  const newer = watchedSignal();
  const other = h.client.list("new", newer.signal);
  const { id } = listRequest(h, 0);
  const response = listed(id, "older");
  const otherResponse = listed(listRequest(h, 2).id, "newer");
  h.assertPending(2);
  const actions = {
    "reply-wins-abort": () => {
      h.reply(response);
      return response;
    },
    "timeout-wins-late-reply": () => {
      vi.advanceTimersByTime(TIMEOUT - gap);
      return failure(id, NO_ANSWER);
    },
    "abort-after-emit": () => {
      older.controller.abort();
      return failure(id, ABORTED);
    },
  };
  const expected = actions[winner]();
  h.assertPending(1);
  h.reply(listed(id, "late"));
  older.controller.abort();
  older.assertReleased();
  assert.deepStrictEqual(await pending, expected);
  h.reply(otherResponse);
  newer.controller.abort();
  assert.deepStrictEqual(await other, otherResponse);
  newer.assertReleased();
  h.assertPending(0);
  hit(winner);
}

const uncertaintyLabels = [
  "post-abort-id",
  "timeout-id",
  "pre-abort-no-id",
  "explicit-replay",
  "fresh-for-independent-send",
  "service-failure-unchanged",
] as const;

async function assertReplay(
  h: Driver,
  original: ReturnType<typeof sentRequest>,
  reportedId: string,
) {
  const { id: previousId, op: _op, ...payload } = original;
  const pending = h.client.send({ ...payload, messageId: reportedId });
  const { id: retryId, ...replay } = sentRequest(h, 1);
  assert.notEqual(retryId, previousId);
  assert.deepStrictEqual(replay, { op: "send", ...payload });
  const acknowledged = { id: retryId, ok: true, messageId: reportedId, outcome: outcomes[0] };
  h.reply(acknowledged);
  assert.deepStrictEqual(await pending, acknowledged);
  h.assertPending(0);
}

async function assertUncertainty(
  tc: TestCase,
  hit: Hit<(typeof uncertaintyLabels)[number]>,
  h: Driver,
): Promise<void> {
  const mode = tc.draw(sampledFrom(["pre-abort", "post-abort", "timeout", "service"] as const));
  const input = sendInput(
    tc.draw(integers({ minValue: 0, maxValue: 100_000 })),
    tc.draw(booleans()),
  );
  tc.note(`${mode}: ${JSON.stringify(input)}`);
  if (mode === "pre-abort") {
    const result = await h.client.send(input, AbortSignal.abort());
    assert.ok(!result.ok && result.code === "cancelled" && result.messageId === undefined);
    assert.equal(h.requests.length, 0);
    h.assertPending(0);
    hit("pre-abort-no-id");
    return;
  }
  const controller = new AbortController();
  const pending = h.client.send(input, controller.signal);
  const request = sentRequest(h, 0);
  assert.match(request.messageId, /^[0-9a-f]{32}$/u);
  assert.equal(request.messageId, input.messageId ?? request.messageId);
  if (mode === "service") {
    const denied = failure(request.id, "Service declined the send", "forbidden");
    h.reply(denied);
    assert.deepStrictEqual(await pending, denied);
    hit("service-failure-unchanged");
    return;
  }
  if (mode === "post-abort") {
    controller.abort();
  } else {
    vi.advanceTimersByTime(TIMEOUT);
  }
  await assertLocalUncertainty(h, await pending, request);
  hit(mode === "post-abort" ? "post-abort-id" : "timeout-id");
  hit("explicit-replay");
  if (input.messageId === undefined) {
    await assertFreshId(h, input, request.messageId);
    hit("fresh-for-independent-send");
  }
}

async function assertLocalUncertainty(
  h: Driver,
  result: PeersReply,
  request: ReturnType<typeof sentRequest>,
) {
  h.assertPending(0);
  assert.ok(!result.ok && result.code === "unavailable");
  assert.equal(result.id, request.id);
  assert.ok(result.messageId !== undefined, "uncertain send keeps its wire ID");
  assert.equal(result.messageId, request.messageId);
  assert.match(result.note, /send again with this messageId and the same to, scope and message/u);
  assert.equal(h.requests.length, 1, "no automatic resend");
  await assertReplay(h, request, result.messageId);
}

async function assertFreshId(h: Driver, input: PeersSend, previousId: string) {
  const pending = h.client.send(input);
  const { id, messageId } = sentRequest(h, 2);
  assert.match(messageId, /^[0-9a-f]{32}$/u);
  assert.notEqual(messageId, previousId, "a distinct send without a caller ID needs a fresh ID");
  const response = failure(id, "Fixture refused the independent send", "forbidden");
  h.reply(response);
  assert.deepStrictEqual(await pending, response);
  h.assertPending(0);
}

async function serviceFailure(note: string) {
  return withClock(async (h) => {
    const pending = h.client.send(sendInput(0, true));
    const expected = failure(sentRequest(h, 0).id, note);
    h.reply(expected);
    h.assertPending(0);
    return { actual: await pending, expected };
  });
}

describe("Peers event client", () => {
  test("SH06 correlates overlapping calls and classifies only valid replies", async () => {
    await reachRun(propertySettings(75), correlationLabels, async (tc, hit) =>
      withClock(async (h) => assertCorrelation(tc, hit, h)),
    );
  });
  test("SH07 first settlement wins and releases its resources without touching another call", async () => {
    await reachRun(propertySettings(75), cleanupLabels, async (tc, hit) =>
      withClock(async (h) => assertCleanup(tc, hit, h)),
    );
  });
  test("SH08 returns an uncertain send's wire ID for explicit replay only", async () => {
    await reachRun(propertySettings(75), uncertaintyLabels, async (tc, hit) =>
      withClock(async (h) => assertUncertainty(tc, hit, h)),
    );
  });
  describe("service failures with local uncertainty wording", () => {
    let timeoutCollision: Awaited<ReturnType<typeof serviceFailure>>;
    let abortCollision: Awaited<ReturnType<typeof serviceFailure>>;
    beforeAll(async () => {
      timeoutCollision = await serviceFailure(NO_ANSWER);
      abortCollision = await serviceFailure(ABORTED);
    });
    test.fails("SH06/SH08 preserves a real service failure with the local timeout note", () => {
      assert.deepStrictEqual(timeoutCollision.actual, timeoutCollision.expected);
    });
    test.fails("SH06/SH08 preserves a real service failure with the local abort note", () => {
      assert.deepStrictEqual(abortCollision.actual, abortCollision.expected);
    });
  });
});
