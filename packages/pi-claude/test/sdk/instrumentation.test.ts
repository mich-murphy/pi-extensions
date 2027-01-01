import { getEventListeners } from "node:events";
import { Effect, Schema } from "effect";
import { assert, describe, expect, test, vi } from "vitest";
import { instrumentEvent, instrumentRequest } from "../../sdk/instrumentation";
import { requestFixture, sonnet } from "../fixtures";
import { nextEventLoopTurn } from "../turn-fixture";

describe("Claude request instrumentation", () => {
  test.each([1, 2, 200])(
    "rejects replacement breakpoint %j outside a single-block prompt",
    async (breakpoint) => {
      const request = requestFixture();
      const replacement = { promptBlocks: request.promptBlocks, cacheBreakpoints: [breakpoint] };
      const observer = vi.fn<() => typeof replacement>(() => replacement);
      const result = Effect.runPromise(
        instrumentRequest(request, sonnet, { onPayload: observer }, new AbortController().signal),
      );
      await expect(result).rejects.toMatchObject({
        _tag: "SdkInstrumentationError",
        operation: "replacement",
      });
      expect(observer).toHaveBeenCalledTimes(1);
    },
  );

  test("does not invoke an event observer after a pre-existing cancellation", async () => {
    const notify = vi.fn<() => Promise<void>>(async () => undefined);
    const result = Effect.runPromise(instrumentEvent(AbortSignal.abort(), notify));
    const settled = Promise.race([result, nextEventLoopTurn()]);
    await expect(settled).rejects.toMatchObject({
      operation: "iterate",
      reason: { _tag: "Cancelled" },
    });
    expect(notify).not.toHaveBeenCalled();
  });

  test("does not start a callback when a cancellation wins before its microtask runs", async () => {
    const caller = new AbortController();
    const notify = vi.fn<() => Promise<void>>(async () => undefined);
    const result = Effect.runPromise(instrumentEvent(caller.signal, notify));
    caller.abort();
    await expect(result).rejects.toMatchObject({
      operation: "iterate",
      reason: { _tag: "Cancelled" },
    });
    expect(notify).not.toHaveBeenCalled();
  });

  test.each([
    ["completed", "fulfilled"],
    ["rejected", "rejected"],
  ] as const)(
    "detaches the callback listener after an observer has %s",
    async (outcome, status) => {
      const caller = new AbortController();
      const gate = Promise.withResolvers<undefined>();
      const entered = Promise.withResolvers<undefined>();
      const combine = vi.spyOn(AbortSignal, "any");
      const request = Effect.runPromise(
        instrumentEvent(caller.signal, async () => {
          entered.resolve(undefined);
          return gate.promise;
        }),
      );
      try {
        await entered.promise;
        const combined: unknown = combine.mock.results[0]?.value;
        assert(Schema.is(Schema.instanceOf(AbortSignal))(combined));
        expect(getEventListeners(combined, "abort")).toHaveLength(1);
        const settlements = {
          completed: () => {
            gate.resolve(undefined);
          },
          rejected: () => {
            gate.reject(new Error("offline observer rejection"));
          },
        };
        settlements[outcome]();
        const [result] = await Promise.allSettled([request]);
        expect(result?.status).toBe(status);
        expect(getEventListeners(combined, "abort")).toStrictEqual([]);
        expect(caller.signal.aborted).toBe(false);
      } finally {
        combine.mockRestore();
        gate.resolve(undefined);
        await Promise.allSettled([request]);
      }
    },
  );

  test("classifies an observer rejection differently from cancellation", async () => {
    const caller = new AbortController();
    const result = Effect.runPromise(
      instrumentEvent(caller.signal, async () => {
        throw new Error("private observer failure");
      }),
    );
    await expect(result).rejects.toMatchObject({
      _tag: "SdkInstrumentationError",
      operation: "event",
    });
    expect(caller.signal.aborted).toBe(false);
  });
});
