import { describe, expect, test, vi } from "vitest";
import { validateBoundReply } from "../adapter/replies.js";
import { ConnectionFailureError } from "../adapter/transport.js";
import { waitFor } from "../adapter/wait.js";
import { testClock } from "./support/clock.js";
import { message, peer, remotePeer, result, sendFrame } from "./support/frames.js";

const RID = "b".repeat(32);
const ID = "1".repeat(32);
const self = peer({ machineId: "local", sessionId: "session" });
const registration = {
  v: 2,
  op: "register",
  rid: RID,
  sessionId: self.sessionId,
  runtimeNonce: self.runtimeNonce,
  scopeIds: ["team", "other"],
  label: "Pi",
} as const;
const discovery = {
  v: 2,
  op: "discover",
  rid: RID,
  scopeIds: ["team", "other"],
  watch: true,
} as const;

function expectClean(
  watcher: ReturnType<typeof watchedSignal>,
  clock: ReturnType<typeof testClock>,
) {
  const { add, remove } = watcher;
  expect(add).toHaveBeenCalledExactlyOnceWith("abort", expect.any(Function), { once: true });
  expect(remove).toHaveBeenCalledExactlyOnceWith("abort", add.mock.calls[0]?.[1]);
  expect(clock.timerCount()).toBe(0);
}

function watchedSignal(aborted = false) {
  const controller = new AbortController();
  if (aborted) {
    controller.abort();
  }
  const add = vi.spyOn(controller.signal, "addEventListener");
  const remove = vi.spyOn(controller.signal, "removeEventListener");
  return { controller, signal: controller.signal, add, remove };
}

function bind(...args: Parameters<typeof validateBoundReply>) {
  return () => {
    validateBoundReply(...args);
  };
}

async function expectConnectionFailure<T>(pending: Promise<T>, code: "unavailable" | "cancelled") {
  await expect(pending).rejects.toBeInstanceOf(ConnectionFailureError);
  await expect(pending).rejects.toMatchObject({ code, possible: false });
}

describe("Gateway reply binding", () => {
  test("accepts restart success only for the restart operation", () => {
    const request = { v: 2, op: "gateway.restart", rid: RID, expectedMachineId: "local" } as const;
    expect(
      bind(request, result("gateway.restart", RID, { tag: "ok", value: {} }), self),
    ).not.toThrow();
    expect(bind(request, result("close", RID, { tag: "ok", value: {} }), self)).toThrow(
      "Operation binding mismatch",
    );
  });

  test.each([
    { tag: "admitted", correlation: "none", durable: false },
    { tag: "unknown", code: "unavailable" },
    { tag: "not_admitted", code: "forbidden" },
  ] as const)("requires the original message ID for an outcome tagged $tag", (outcome) => {
    const request = sendFrame({ rid: RID, message: message({ id: ID }) });
    expect(bind(request, result("send", RID, { ...outcome, messageId: ID }), self)).not.toThrow();
    expect(
      bind(request, result("send", RID, { ...outcome, messageId: "2".repeat(32) }), self),
    ).toThrow("Message binding mismatch");
  });

  test.each([
    ["machine", { ...self, machineId: "another" }],
    ["session", { ...self, sessionId: "another" }],
    ["nonce", { ...self, runtimeNonce: "c".repeat(32) }],
  ] as const)("rejects registration with only the %s changed", (_part, identity) => {
    const reply = result("register", RID, {
      tag: "ok",
      value: { peer: identity, scopeIds: ["team"] },
    });
    expect(bind(registration, reply, self)).toThrow("Registration identity mismatch");
  });

  test("allows a registration scope subset or gateway refusal but rejects an unrequested scope", () => {
    expect(
      bind(
        registration,
        result("register", RID, { tag: "ok", value: { peer: self, scopeIds: ["other"] } }),
        self,
      ),
    ).not.toThrow();
    expect(
      bind(
        registration,
        result("register", RID, { tag: "ok", value: { peer: self, scopeIds: ["team", "ops"] } }),
        self,
      ),
    ).toThrow("Registration scope mismatch");
    expect(
      bind(registration, result("register", RID, { tag: "error", code: "forbidden" }), self),
    ).not.toThrow();
  });

  test.each([false, true])(
    "accepts a discovery subset or refusal but binds requested watch=%s and every scope",
    (watch) => {
      const request = { ...discovery, watch };
      const descriptor = { peer: remotePeer(), label: "Peer", scopeIds: ["team"] };
      expect(
        bind(
          request,
          result("discover", RID, { tag: "ok", value: { peers: [descriptor], watching: watch } }),
          self,
        ),
      ).not.toThrow();
      expect(
        bind(
          request,
          result("discover", RID, { tag: "ok", value: { peers: [descriptor], watching: !watch } }),
          self,
        ),
      ).toThrow("Watch binding mismatch");
      expect(
        bind(
          request,
          result("discover", RID, {
            tag: "ok",
            value: {
              peers: [descriptor, { ...descriptor, scopeIds: ["team", "ops"] }],
              watching: watch,
            },
          }),
          self,
        ),
      ).toThrow("Discovery scope mismatch");
      expect(
        bind(request, result("discover", RID, { tag: "error", code: "forbidden" }), self),
      ).not.toThrow();
    },
  );
});

describe("Private waits on shared connection setup", () => {
  test.each([
    [true, 1000, "cancelled"],
    [true, 0, "cancelled"],
    [false, -1, "unavailable"],
    [false, 0, "unavailable"],
  ] as const)(
    "refuses a resolved producer if already aborted=%s or time left is %i ms",
    async (aborted, budget, code) => {
      const clock = testClock();
      const controller = watchedSignal(aborted);
      await expectConnectionFailure(
        waitFor(Promise.resolve("ready"), clock.now() + budget, controller.signal),
        code,
      );
      expect(controller.add).not.toHaveBeenCalled();
      expect(clock.timerCount()).toBe(0);
    },
  );

  test("forwards a ready value within a positive fraction of a millisecond and cleans up", async () => {
    const clock = testClock();
    const watcher = watchedSignal();
    const { signal } = watcher;
    await expect(waitFor(Promise.resolve("ready"), clock.now() + 0.5, signal)).resolves.toBe(
      "ready",
    );
    expectClean(watcher, clock);
  });

  test("timing out one wait and aborting another cannot settle the producer or stop a live waiter", async () => {
    const clock = testClock();
    const producer = Promise.withResolvers<string>();
    const timeout = watchedSignal();
    const abort = watchedSignal();
    const live = watchedSignal();
    const onTimeout = vi.fn<(value: unknown) => void>();
    const onAbort = vi.fn<(value: unknown) => void>();
    const onLive = vi.fn<(value: unknown) => void>();
    const short = waitFor(producer.promise, 1100, timeout.signal);
    const cancelled = waitFor(producer.promise, 1800, abort.signal);
    const long = waitFor(producer.promise, 2000, live.signal);
    void short.then(onTimeout, onTimeout);
    void cancelled.then(onAbort, onAbort);
    void long.then(onLive, onLive);
    await clock.advance(99);
    expect(clock.timerCount()).toBe(3);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(onAbort).not.toHaveBeenCalled();
    expect(onLive).not.toHaveBeenCalled();
    await clock.advance(1);
    expect(timeout.remove).toHaveBeenCalledExactlyOnceWith("abort", timeout.add.mock.calls[0]?.[1]);
    await expectConnectionFailure(short, "unavailable");
    expect(clock.timerCount()).toBe(2);
    abort.controller.abort();
    await expectConnectionFailure(cancelled, "cancelled");
    expect(abort.remove).toHaveBeenCalledExactlyOnceWith("abort", abort.add.mock.calls[0]?.[1]);
    expect(clock.timerCount()).toBe(1);
    expect(onLive).not.toHaveBeenCalled();
    producer.resolve("ready");
    await expect(producer.promise).resolves.toBe("ready");
    await expect(long).resolves.toBe("ready");
    expect(onLive).toHaveBeenCalledExactlyOnceWith("ready");
    expect(onTimeout).toHaveBeenCalledOnce();
    expect(onAbort).toHaveBeenCalledOnce();
    expectClean(live, clock);
    expectClean(timeout, clock);
    expectClean(abort, clock);
  });

  test("rejects readiness observed after the monotonic deadline even before the timer fires", async () => {
    const clock = testClock();
    const watcher = watchedSignal();
    const producer = Promise.withResolvers<string>();
    const pending = waitFor(producer.promise, 1100, watcher.signal);
    clock.jumpMonotonic(101);
    expect(clock.timerCount()).toBe(1);
    producer.resolve("late readiness");
    await expectConnectionFailure(pending, "unavailable");
    expectClean(watcher, clock);
  });

  test("does not repeat cleanup when shared setup rejects after private cancellation", async () => {
    const clock = testClock();
    const watcher = watchedSignal();
    const producer = Promise.withResolvers<string>();
    const pending = waitFor(producer.promise, 1100, watcher.signal);
    watcher.controller.abort();
    await expectConnectionFailure(pending, "cancelled");
    producer.reject(new Error("late setup failure"));
    await expect(producer.promise).rejects.toThrow("late setup failure");
    expectClean(watcher, clock);
  });

  test("keeps the original producer error object and cleans up the wait", async () => {
    const clock = testClock();
    const watcher = watchedSignal();
    const { signal } = watcher;
    const error = new Error("opaque");
    await expect(waitFor(Promise.reject(error), 2000, signal)).rejects.toBe(error);
    expectClean(watcher, clock);
  });

  test("wraps a non-Error rejection while retaining its cause and cleaning up", async () => {
    const clock = testClock();
    const watcher = watchedSignal();
    const { signal } = watcher;
    const producer = Promise.withResolvers<string>();
    const pending = waitFor(producer.promise, 2000, signal);
    producer.reject("opaque");
    await expect(pending).rejects.toBeInstanceOf(Error);
    await expect(pending).rejects.toMatchObject({
      message: "Connection setup failed",
      cause: "opaque",
    });
    expectClean(watcher, clock);
  });
});
