import assert from "node:assert/strict";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { failureHint, sendHint } from "../adapter/hints.js";
import { remainingBudget, sendWithRetries } from "../adapter/send.js";
import type { SendOptions } from "../adapter/send.js";
import { ConnectionFailureError } from "../adapter/transport.js";
import type { Reply } from "../adapter/transport.js";
import { memoryAdapterSession } from "./support/adapter-session.js";
import { testClock } from "./support/clock.js";
import { config, hexId, message, peer, remotePeer, result } from "./support/frames.js";

const ID = "1".repeat(32);
const self = peer();
const beta = remotePeer();
const authored = { id: ID, kind: "update", format: "text", content: "work" } as const;
const admitted = { tag: "admitted", messageId: ID, correlation: "none", durable: false } as const;
const forbidden = { tag: "not_admitted", messageId: ID, code: "forbidden" } as const;
const unknownUnavailable = { tag: "unknown", messageId: ID, code: "unavailable" } as const;
const unknownCancelled = { tag: "unknown", messageId: ID, code: "cancelled" } as const;
const unknownProtocol = { tag: "unknown", messageId: ID, code: "protocol_error" } as const;
const definitelyOverloaded = {
  tag: "not_admitted",
  messageId: ID,
  code: "overloaded",
  resource: "operations",
} as const;
const sent = (rid: string) => result("send", rid, admitted);
const denied = (rid: string) => result("send", rid, forbidden);
const lost = new ConnectionFailureError("unavailable", true);
const miss = new ConnectionFailureError("unavailable", false);
const cancelled = new ConnectionFailureError("cancelled", true);
const overloaded = new ConnectionFailureError("overloaded", false);
const broken = new ConnectionFailureError("protocol_error", false);

function random(value: number) {
  const spy = vi.spyOn(Math, "random").mockReturnValue(value);
  onTestFinished(() => {
    spy.mockRestore();
  });
}

function sendOptions(overrides: Partial<Omit<SendOptions, "request" | "prepare">> = {}) {
  return {
    sender: self,
    recipient: beta,
    scopeId: "team",
    message: authored,
    deadline: 16_000,
    prepare: vi.fn<NonNullable<SendOptions["prepare"]>>(),
    request: vi.fn<SendOptions["request"]>(async (rid) => sent(rid)),
    ...overrides,
  };
}

function expectAttempts(
  request: ReturnType<typeof vi.fn<SendOptions["request"]>>,
  count: number,
  deadline: number,
) {
  const rids = request.mock.calls.map(([rid]) => rid);
  expect(request).toHaveBeenCalledTimes(count);
  expect(new Set(rids).size).toBe(count);
  for (const [rid, at] of request.mock.calls) {
    expect(rid).toMatch(/^[0-9a-f]{32}$/u);
    expect(at).toBe(deadline);
  }
}

function respond(step: Error | ((rid: string) => Reply), rid: string): Reply {
  if (step instanceof Error) {
    throw step;
  }
  return step(rid);
}

const overloadHints = [
  [
    "inbox",
    "Their inbox is full. Do not retry in a loop; wait for them to reply or catch up, then send once.",
  ],
  ["receipts", "The receiver is tracking too many messages; try again later."],
  ["relations", "The receiver is tracking too many messages; try again later."],
  ["operations", "This session is busy with other peer requests; retry once."],
  [undefined, "This session is busy with other peer requests; retry once."],
  ["watch", "The receiver is overloaded; try again later."],
] as const;

const target = { machine: "dev-01", scopeId: "team", local: false, answer: false };

function noteFor(code: string, resource: string | undefined) {
  return sendHint(
    { tag: "not_admitted", code, ...(resource === undefined ? null : { resource }) },
    target,
  );
}

describe("Delivery hints", () => {
  test.each(overloadHints)("explains definite overload for resource %s", (resource, note) => {
    expect(noteFor("overloaded", resource)).toBe(`Not delivered. ${note}`);
  });

  test.each(["unavailable", "protocol_error", "cancelled"])(
    "never suggests replay after unknown %s",
    (code) => {
      expect(sendHint({ tag: "unknown", code }, target)).toBe(
        "It may have arrived. Do not send it again; ask the recipient whether it arrived.",
      );
    },
  );

  test.each([
    {
      ...target,
      local: true,
      machine: "alpha",
      forbidden:
        "This machine's peers configuration does not grant `push` in scope team. Do not retry; tell the user, who can turn it on under Permissions in `/peers setup`.",
    },
    {
      ...target,
      forbidden:
        "dev-01 refused it: the tailnet policy does not grant this machine `push` on dev-01 in scope team, so at most a reply to a message that session sent you can go through. Do not retry; tell the user, who can add `push` to the grant or pass the message on.",
    },
    {
      ...target,
      answer: true,
      forbidden:
        "dev-01 refused it: the tailnet policy does not grant this machine `push` on dev-01 in scope team, and either does not grant `reply` or the message it answers has no open reply window. The destination's reply window starts at the original send (2 hours by default). It allows one reply and up to 8 updates. Restarting the destination's gateway forgets open windows. Do not retry; tell the user.",
    },
  ])(
    "keeps definite refusals distinct from unknown (local=$local answer=$answer)",
    ({ forbidden: hint, ...destination }) => {
      const machine = destination.machine;
      const refusals: Array<[string, string]> = [
        ["forbidden", hint],
        [
          "unavailable",
          "Peers is not connected, or that scope is not available to this session. Ask the user to run `/peers status`.",
        ],
        [
          "no_route",
          "That session runtime is not reachable now: it may have restarted or closed. Call peers_list; if the session is listed again, use its entry. Sending again cannot duplicate it.",
        ],
        [
          "link_down",
          `The link to ${machine} is down; the session may still exist. Sending again cannot duplicate it; try later, or wait for replies with peers_take and waitSeconds.`,
        ],
        ["id_conflict", "Internal error: message id conflict. Report this to the user."],
        ["invalid_correlation", "replyTo does not match a message from that session runtime."],
        ["delivery_too_large", "The message is too large. Shorten it and send again."],
        [
          "protocol_error",
          "The peers gateway sent an invalid reply. Ask the user to run `/peers status`.",
        ],
        ["cancelled", "The request was cancelled."],
        ["overloaded", "This session is busy with other peer requests; retry once."],
      ];
      for (const [code, note] of refusals) {
        expect(sendHint({ tag: "not_admitted", code }, destination)).toBe(`Not delivered. ${note}`);
      }
      const expired = sendHint({ tag: "not_admitted", code: "expired" }, destination);
      expect(expired).toMatch(
        /^Not delivered\. .*dropped before reaching their inbox\. Try again once\. Sending again cannot duplicate it\.$/u,
      );
    },
  );
});

describe("Sending within the original delivery budget", () => {
  test.each([
    [-60_000, "expired", new AbortController().signal],
    [-1, "expired", new AbortController().signal],
    [0, "expired", new AbortController().signal],
    [0.999, "expired", new AbortController().signal],
    [0, "cancelled", AbortSignal.abort()],
    [15_000, "cancelled", AbortSignal.abort()],
  ] as const)(
    "refuses a budget of %f ms as %s before preparing or requesting",
    async (budget, code, signal) => {
      const clock = testClock();
      const options = sendOptions({ deadline: clock.now() + budget, signal });
      await expect(sendWithRetries(options)).resolves.toStrictEqual({
        tag: "not_admitted",
        messageId: ID,
        code,
      });
      expect(options.prepare).not.toHaveBeenCalled();
      expect(options.request).not.toHaveBeenCalled();
    },
  );

  test.each([
    [1, 1],
    [1.001, 1],
    [14_999.999, 14_999],
    [15_000, 15_000],
    [15_001, 15_000],
  ])("dispatches with %f ms remaining rounded or capped to %i", async (budget, remaining) => {
    const clock = testClock();
    const deadline = clock.now() + budget;
    const options = sendOptions({ deadline });
    expect(remainingBudget(deadline)).toBe(remaining);
    await expect(sendWithRetries(options)).resolves.toStrictEqual(admitted);
    expect(options.prepare).toHaveBeenCalledOnce();
    expectAttempts(options.request, 1, deadline);
    expect(options.prepare).toHaveBeenCalledBefore(options.request);
  });

  test.each([
    [
      "an unsubmitted refusal after two losses",
      [lost, miss, denied],
      [1017, 1120, 1623],
      [100, 500],
      unknownUnavailable,
    ],
    ["a refusal after a definite miss", [miss, denied], [1017, 1120], [100], forbidden],
    ["admission after a loss", [lost, sent], [1017, 1120], [100], admitted],
    [
      "an explicit unknown reply after a loss",
      [lost, (rid: string) => result("send", rid, unknownProtocol)],
      [1017, 1120],
      [100],
      unknownProtocol,
    ],
    ["three losses", [lost, lost, lost], [1017, 1120, 1623], [100, 500], unknownUnavailable],
    ["terminal cancellation", [cancelled], [1017], [], unknownCancelled],
    ["cancellation after loss", [lost, cancelled], [1017, 1120], [100], unknownCancelled],
    ["overload after loss", [lost, overloaded], [1017, 1120], [100], unknownUnavailable],
    ["protocol failure after loss", [lost, broken], [1017, 1120], [100], unknownProtocol],
    ["overload before possible delivery", [overloaded], [1017], [], definitelyOverloaded],
    [
      "overload with possible delivery",
      [new ConnectionFailureError("overloaded", true)],
      [1017],
      [],
      unknownUnavailable,
    ],
    [
      "a private generic error",
      [new Error("private diagnostic")],
      [1017],
      [],
      { tag: "not_admitted", messageId: ID, code: "protocol_error" },
    ],
    [
      "a close reply",
      [(rid: string) => result("close", rid, { tag: "ok", value: {} })],
      [1017],
      [],
      unknownProtocol,
    ],
    [
      "a typed failure with a misleading operation",
      [Object.assign(new ConnectionFailureError("unavailable", true), { op: "result" }), sent],
      [1017, 1120],
      [100],
      admitted,
    ],
  ] as const)(
    "uses sequential retries and preserves certainty for %s",
    async (_case, steps, times, pauses, expected) => {
      const clock = testClock();
      random(0);
      clock.jumpMonotonic(17);
      const attemptedAt: Array<number> = [];
      const delay = vi.fn<NonNullable<SendOptions["delay"]>>(async (ms) => {
        clock.jumpMonotonic(ms);
      });
      const options = sendOptions({ delay });
      options.request.mockImplementation(async (rid) => {
        const index = attemptedAt.length;
        attemptedAt.push(clock.now());
        clock.jumpMonotonic(3);
        const step = steps[index];
        assert(step, "Unexpected extra attempt");
        return respond(step, rid);
      });
      await expect(sendWithRetries(options)).resolves.toStrictEqual(expected);
      expect(attemptedAt).toStrictEqual(times);
      expectAttempts(options.request, times.length, 16_000);
      expect(delay.mock.calls.map(([ms]) => ms)).toStrictEqual(pauses);
      expect(options.prepare).toHaveBeenCalledOnce();
      expect(options.prepare).toHaveBeenCalledBefore(options.request);
    },
  );

  test.each([
    [14_900, 0, [15_900], [], [lost], unknownUnavailable],
    [14_900.001, 0, [15_900.001], [], [lost], unknownUnavailable],
    [14_899.999, 0, [15_899.999, 15_999.999], [100], [lost, sent], admitted],
    [14_950, 0, [15_950], [], [lost], unknownUnavailable],
    [14_400, 0, [15_400, 15_500], [100], [lost, lost], unknownUnavailable],
    [14_400.5, 0, [15_400.5, 15_500.5], [100], [lost, lost], unknownUnavailable],
    [14_399.5, 0, [15_399.5, 15_499.5, 15_999.5], [100, 500], [lost, lost, sent], admitted],
    [0, 0.999, [1000, 1150, 1700], [150, 550], [lost, lost, sent], admitted],
    [0, 0.5, [1000, 1125, 1650], [125, 525], [lost, lost, sent], admitted],
  ] as const)(
    "does not extend the deadline after late dispatch %f with jitter sample %f",
    async (elapsed, jitter, times, pauses, steps, expected) => {
      const clock = testClock();
      random(jitter);
      clock.jumpMonotonic(elapsed);
      const attemptedAt: Array<number> = [];
      const delay = vi.fn<NonNullable<SendOptions["delay"]>>(async (ms) => {
        clock.jumpMonotonic(ms);
      });
      const options = sendOptions({ delay });
      options.request.mockImplementation(async (rid) => {
        const step = steps[attemptedAt.length];
        assert(step, "Unexpected extra attempt");
        attemptedAt.push(clock.now());
        return respond(step, rid);
      });
      await expect(sendWithRetries(options)).resolves.toStrictEqual(expected);
      expect(attemptedAt).toStrictEqual(times);
      expectAttempts(options.request, times.length, 16_000);
      expect(delay.mock.calls.map(([ms]) => ms)).toStrictEqual(pauses);
    },
  );

  test("failure guidance distinguishes a down link from missing or unknown refusal details", () => {
    const destination = { machine: "beta", scopeId: "team", local: false, answer: false };
    expect(failureHint("link_down")).toMatch(/machine is down.*peers_take.*waitSeconds/u);
    expect(failureHint("future_reason")).toContain("future_reason");
    const absent = sendHint({ tag: "not_admitted" }, destination);
    expect(absent).toMatch(/Not delivered.*not connected.*\/peers status/u);
    expect(absent).not.toContain("cannot duplicate");
  });

  test("aborting during backoff returns unknown without a second request", async () => {
    const clock = testClock();
    random(0);
    const controller = new AbortController();
    const started = Promise.withResolvers<undefined>();
    const delay = vi.fn<NonNullable<SendOptions["delay"]>>(async (ms, signal) => {
      const waiting = clock.delay(ms, signal);
      started.resolve(undefined);
      await waiting;
    });
    const options = sendOptions({ signal: controller.signal, delay });
    options.request.mockRejectedValue(lost);
    const sending = sendWithRetries(options);
    await started.promise;
    expect(delay).toHaveBeenCalledExactlyOnceWith(100, controller.signal);
    await clock.advance(99);
    expect(options.request).toHaveBeenCalledOnce();
    controller.abort();
    await expect(sending).resolves.toStrictEqual(unknownCancelled);
    expectAttempts(options.request, 1, 16_000);
    expect(clock.timerCount()).toBe(0);
  });

  test("cancels the real backoff rather than leaving the timer subscribed", async () => {
    const clock = testClock();
    const controller = new AbortController();
    const subscribed = vi.spyOn(controller.signal, "addEventListener");
    const removed = vi.spyOn(controller.signal, "removeEventListener");
    const options = sendOptions({ signal: controller.signal });
    options.request.mockRejectedValue(lost);
    const sending = sendWithRetries(options);
    await clock.advance(0);
    controller.abort();
    await expect(sending).resolves.toStrictEqual(unknownCancelled);
    expect(subscribed).toHaveBeenCalledExactlyOnceWith(
      "abort",
      expect.any(Function),
      expect.anything(),
    );
    expect(removed).toHaveBeenCalledExactlyOnceWith("abort", subscribed.mock.calls[0]?.[1]);
    expectAttempts(options.request, 1, 16_000);
  });

  test("checks cancellation again when request preparation aborts synchronously", async () => {
    testClock();
    const controller = new AbortController();
    const options = sendOptions({ signal: controller.signal });
    options.prepare.mockImplementation(() => {
      controller.abort();
      return undefined;
    });
    await expect(sendWithRetries(options)).resolves.toStrictEqual({
      ...unknownCancelled,
      tag: "not_admitted",
    });
    expect(options.request).not.toHaveBeenCalled();
  });

  test.each([
    ["one byte below", "\\".repeat(16_189)],
    ["exactly the cap", `${"\\".repeat(16_189)}x`],
  ])("prepares and writes for an encoded delivery %s", async (_case, content) => {
    testClock();
    const options = sendOptions({ message: { ...authored, content } });
    await expect(sendWithRetries(options)).resolves.toStrictEqual(admitted);
    expect(options.prepare).toHaveBeenCalledOnce();
    expectAttempts(options.request, 1, 16_000);
    expect(options.prepare).toHaveBeenCalledBefore(options.request);
  });

  test.each([
    ["one byte above", "\\".repeat(16_190)],
    ["from JSON escaping alone", "\\".repeat(20_000)],
    ["with oversized authored text", "x".repeat(33_000)],
  ])("refuses an oversized delivery %s without preparing or writing", async (_case, content) => {
    testClock();
    const options = sendOptions({ message: { ...authored, content } });
    await expect(sendWithRetries(options)).resolves.toStrictEqual({
      tag: "not_admitted",
      messageId: ID,
      code: "delivery_too_large",
    });
    expect(options.prepare).not.toHaveBeenCalled();
    expect(options.request).not.toHaveBeenCalled();
  });

  test("does not request when relation preparation refuses", async () => {
    testClock();
    const options = sendOptions();
    options.prepare.mockReturnValue(definitelyOverloaded);
    await expect(sendWithRetries(options)).resolves.toStrictEqual(definitelyOverloaded);
    expect(options.prepare).toHaveBeenCalledOnce();
    expect(options.request).not.toHaveBeenCalled();
  });

  test("does not replay a possibly delivered frame after time runs out and the client reconnects", async () => {
    const clock = testClock();
    random(0);
    const fixture = memoryAdapterSession({ config: config({ scopeIds: ["team", "other"] }) });
    await fixture.register();
    const body = '🪁 report 512\nwith \\ and "';
    const outgoing = message({
      id: ID,
      kind: "update",
      format: "markdown",
      content: body,
      status: "in_progress",
      replyTo: { sender: beta, messageId: "2".repeat(32) },
    });
    fixture.responder.request = async () => {
      clock.jumpMonotonic(14_950);
      throw lost;
    };
    await expect(fixture.session.send(beta, "other", outgoing)).resolves.toStrictEqual(
      unknownUnavailable,
    );
    const frame = fixture.requests.items[1];
    expect(frame?.rid).toMatch(/^[0-9a-f]{32}$/u);
    expect(frame).toStrictEqual({
      v: 2,
      op: "send",
      rid: frame?.rid,
      to: { machineId: "beta", sessionId: "them", runtimeNonce: "b".repeat(32) },
      scopeId: "other",
      budgetMs: 15_000,
      message: {
        id: ID,
        kind: "update",
        format: "markdown",
        content: '🪁 report 512\nwith \\ and "',
        status: "in_progress",
        replyTo: {
          sender: { machineId: "beta", sessionId: "them", runtimeNonce: "b".repeat(32) },
          messageId: "2".repeat(32),
        },
      },
    });
    await fixture.register();
    await clock.advance(15_000);
    expect(fixture.requests.items.map(({ op }) => op)).toStrictEqual([
      "register",
      "send",
      "register",
    ]);
  });
  test("keeps the logical message, scope and recipient identical on all three request frames", async () => {
    vi.setConfig({ fakeTimers: { fakeNodeBuiltins: true } });
    const clock = testClock();
    onTestFinished(() => {
      vi.resetConfig();
    });
    random(0);
    const fixture = memoryAdapterSession({ config: config({ scopeIds: ["team", "other"] }) });
    await fixture.register();
    const firstReply = Promise.withResolvers<Reply>();
    const request = vi
      .fn<() => Promise<Reply>>()
      .mockImplementationOnce(async () => firstReply.promise)
      .mockRejectedValue(lost);
    fixture.responder.request = request;
    const sending = fixture.session.send(
      beta,
      "other",
      message({
        id: ID,
        kind: "update",
        format: "markdown",
        content: '🪁 report 512\nwith \\ and "',
        status: "in_progress",
        replyTo: { sender: beta, messageId: "2".repeat(32) },
      }),
    );
    await clock.advance(0);
    expect(request).toHaveBeenCalledOnce();
    await clock.advance(11);
    expect(request).toHaveBeenCalledOnce();
    firstReply.reject(lost);
    await clock.advance(0);
    expect(clock.timerCount()).toBe(1);
    await clock.advance(99);
    expect(request).toHaveBeenCalledOnce();
    await clock.advance(1);
    expect(request).toHaveBeenCalledTimes(2);
    await clock.advance(499);
    expect(request).toHaveBeenCalledTimes(2);
    await clock.advance(1);
    await expect(sending).resolves.toStrictEqual(unknownUnavailable);
    const frames = fixture.requests.items.slice(1);
    const rids = frames.map(({ rid }) => rid);
    expect(new Set(rids).size).toBe(3);
    for (const rid of rids) {
      expect(rid).toMatch(/^[0-9a-f]{32}$/u);
    }
    const recipient = { machineId: "beta", sessionId: "them", runtimeNonce: "b".repeat(32) };
    expect(frames).toStrictEqual(
      [15_000, 14_889, 14_389].map((budgetMs, index) => ({
        v: 2,
        op: "send",
        rid: rids[index],
        to: recipient,
        scopeId: "other",
        budgetMs,
        message: {
          id: ID,
          kind: "update",
          format: "markdown",
          content: '🪁 report 512\nwith \\ and "',
          status: "in_progress",
          replyTo: { sender: recipient, messageId: "2".repeat(32) },
        },
      })),
    );
  });

  test.each([
    [
      "the effective scope was removed",
      "unavailable",
      async (fixture: ReturnType<typeof memoryAdapterSession>, _permissions: Array<"push">) => {
        await fixture.register(["other"]);
      },
    ],
    [
      "local push permission was removed",
      "forbidden",
      async (_fixture: ReturnType<typeof memoryAdapterSession>, permissions: Array<"push">) => {
        permissions.pop();
      },
    ],
  ] as const)("rechecks a queued send at dispatch when %s", async (_case, code, change) => {
    const clock = testClock();
    const permissions: Array<"push"> = ["push"];
    const local = peer({ sessionId: "next", runtimeNonce: "d".repeat(32) });
    const fixture = memoryAdapterSession({
      config: config({
        scopeIds: ["team", "other"],
        policies: [{ machineId: "alpha", scopeId: "team", permissions }],
      }),
    });
    await fixture.register();
    const release = Promise.withResolvers<undefined>();
    onTestFinished(() => {
      release.resolve(undefined);
    });
    fixture.responder.request = async (frame) => {
      assert(frame.op === "send");
      await release.promise;
      return result("send", frame.rid, {
        tag: "admitted",
        messageId: frame.message.id,
        correlation: "none",
        durable: false,
      });
    };
    const ids = Array.from({ length: 8 }, (_, index) => hexId(index + 1));
    const active = ids.map(async (id) =>
      fixture.session.send(local, "team", message({ id, kind: "request", content: "active" })),
    );
    const queued = fixture.session.send(
      local,
      "team",
      message({ id: ID, kind: "request", content: "queued" }),
    );
    const sends = () =>
      fixture.requests.items
        .filter((frame) => frame.op === "send")
        .map((frame) => frame.message.id);
    await clock.advance(0);
    expect(sends()).toStrictEqual(ids);
    expect(fixture.session.status()).toMatchObject({ operations: 8, relations: 8 });
    await change(fixture, permissions);
    expect(sends()).toStrictEqual(ids);
    release.resolve(undefined);
    await expect(queued).resolves.toStrictEqual({ tag: "not_admitted", messageId: ID, code });
    await expect(Promise.all(active)).resolves.toStrictEqual(
      ids.map((messageId) => ({ tag: "admitted", messageId, correlation: "none", durable: false })),
    );
    expect(sends()).toStrictEqual(ids);
    expect(fixture.session.status()).toMatchObject({ operations: 0, relations: 8 });
    expect(clock.timerCount()).toBe(0);
  });
});
