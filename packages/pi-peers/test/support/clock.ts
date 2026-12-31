import assert from "node:assert/strict";
import { onTestFinished, vi } from "vitest";
import type { Delay } from "../../adapter/send.js";

const delay: Delay = async (milliseconds, signal) => {
  signal?.throwIfAborted();
  const done = Promise.withResolvers<undefined>();
  const timer = globalThis.setTimeout(done.resolve, milliseconds, undefined);
  const cancel = () => {
    done.reject(signal?.reason);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    await done.promise;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
};

export function testClock(start = 1000) {
  assert(!vi.isFakeTimers(), "Only one Peers test clock can be installed per test");
  vi.useFakeTimers({
    now: start,
    toFake: ["Date", "setTimeout", "clearTimeout", "setImmediate", "clearImmediate"],
  });
  let offset = 0;
  const now = () => (vi.getMockedSystemTime()?.getTime() ?? start) + offset;
  const monotonic = vi.spyOn(performance, "now").mockImplementation(now);
  onTestFinished(() => {
    monotonic.mockRestore();
    vi.useRealTimers();
  });
  return {
    now,
    delay,
    advance: async (milliseconds: number) => vi.advanceTimersByTimeAsync(milliseconds),
    jumpMonotonic: (milliseconds: number) => {
      assert(milliseconds >= 0);
      offset += milliseconds;
    },
    timerCount: () => vi.getTimerCount(),
  };
}
