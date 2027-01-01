import { getEventListeners } from "node:events";
import { Effect } from "effect";
import { describe, expect, test, vi } from "vitest";
import { ownQuery } from "../../sdk/query-lifetime";
import { nextEventLoopTurn } from "../turn-fixture";

async function turnMarker(label: string) {
  await nextEventLoopTurn();
  return label;
}

const done = { done: true, value: undefined } as const;

function transport(next: () => Promise<IteratorResult<unknown>>, close = async () => done) {
  return { [Symbol.asyncIterator]: () => ({ next, return: close }) };
}

describe("SDK query lifetime", () => {
  test("honors an already-aborted parent before acquiring an iterator", async () => {
    const reason = new Error("session has closed");
    const parent = AbortSignal.abort(reason);
    const next = vi.fn<() => Promise<IteratorResult<unknown>>>(async () => done);
    const ending = vi.fn<() => Promise<typeof done>>(async () => done);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const query = yield* ownQuery(parent);
          expect(query.controller.signal.reason).toBe(reason);
          yield* Effect.promise(async () => {
            await expect(query.next()).resolves.toBeUndefined();
          });
          query.open(transport(next, ending));
          yield* Effect.promise(async () => {
            await expect(query.next()).resolves.toBeUndefined();
          });
          expect(next).not.toHaveBeenCalled();
        }),
      ),
    );
    expect(ending).toHaveBeenCalledTimes(1);
    expect(getEventListeners(parent, "abort")).toStrictEqual([]);
  });

  test("does not read transport before it has been opened", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const query = yield* ownQuery(undefined);
          const frame = yield* Effect.promise(async () => query.next());
          expect(frame).toBeUndefined();
        }),
      ),
    );
  });

  test("settles an interrupted pull even if the SDK aborts synchronously from next()", async () => {
    const parent = new AbortController();
    const pending = Promise.withResolvers<typeof done>();
    const interruption = new Error("query was interrupted");
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const query = yield* ownQuery(parent.signal);
          query.open(
            transport(async () => {
              parent.abort(interruption);
              return pending.promise;
            }),
          );
          yield* Effect.promise(async () => {
            const outcome = await Promise.race([query.next(), turnMarker("not settled")]);
            expect(outcome).toBeUndefined();
          });
          expect(query.controller.signal.reason).toBe(interruption);
          expect(getEventListeners(query.controller.signal, "abort")).toStrictEqual([]);
          expect(getEventListeners(parent.signal, "abort")).toStrictEqual([]);
        }),
      ),
    ).finally(() => {
      pending.resolve(done);
    });
  });

  test("cancels an outstanding read and does not wait for its transport return to settle", async () => {
    const parent = new AbortController();
    const pending = Promise.withResolvers<typeof done>();
    const closing = Promise.withResolvers<typeof done>();
    const close = vi.fn<() => Promise<typeof done>>(async () => closing.promise);
    const released = Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const query = yield* ownQuery(parent.signal);
          query.open(transport(async () => pending.promise, close));
          const read = query.next();
          parent.abort();
          yield* Effect.promise(async () => {
            await expect(Promise.race([read, turnMarker("not settled")])).resolves.toBeUndefined();
          });
        }),
      ),
    );
    try {
      await expect(Promise.race([released, turnMarker("not released")])).resolves.toBeUndefined();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      pending.resolve(done);
      closing.resolve(done);
      await Promise.allSettled([released]);
    }
  });

  test("detaches a still-live parent if the SDK stops its own lease before scope exit", async () => {
    const parent = new AbortController();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const query = yield* ownQuery(parent.signal);
          expect(getEventListeners(parent.signal, "abort")).toHaveLength(1);
          query.controller.abort(new Error("SDK stopped its lease"));
          expect(parent.signal.aborted).toBe(false);
          expect(getEventListeners(parent.signal, "abort")).toStrictEqual([]);
        }),
      ),
    );
  });

  test.each([
    [
      "synchronous throw",
      () => {
        throw new Error("transport closed");
      },
    ],
    [
      "rejection",
      async () => {
        throw new Error("transport closed");
      },
    ],
  ] as const)(
    "a transport return with a %s cannot replace a completed read",
    async (_name, failure) => {
      const close = vi.fn<() => Promise<typeof done>>(failure);
      const received = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const query = yield* ownQuery(undefined);
            query.open(transport(async () => ({ done: false, value: "SDK frame" }), close));
            return yield* Effect.promise(async () => query.next());
          }),
        ),
      );
      expect(received).toStrictEqual({ done: false, value: "SDK frame" });
      expect(close).toHaveBeenCalledTimes(1);
    },
  );
});
