import { Effect } from "effect";
import type { Scope } from "effect";

export type QueryLifetime = {
  readonly controller: AbortController;
  readonly open: (messages: AsyncIterable<unknown>) => void;
  readonly next: () => Promise<IteratorResult<unknown> | undefined>;
};

async function closeIterator(iterator: AsyncIterator<unknown> | undefined): Promise<void> {
  try {
    await iterator?.return?.();
  } catch {
    return undefined;
  }

  return undefined;
}

export function ownQuery(
  parent: AbortSignal | undefined,
): Effect.Effect<QueryLifetime, never, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const controller = new AbortController();
      const { signal } = controller;
      let iterator: AsyncIterator<unknown> | undefined;
      let cancelRead: (() => void) | undefined;

      const readSettled = () => {
        cancelRead = undefined;
      };
      const forward = () => {
        controller.abort(parent?.reason);
      };
      const detach = () => {
        parent?.removeEventListener("abort", forward);
      };
      signal.addEventListener(
        "abort",
        () => {
          detach();
          cancelRead?.();
        },
        { once: true },
      );
      parent?.addEventListener("abort", forward, { once: true });
      if (parent?.aborted === true) {
        forward();
      }

      const lease: QueryLifetime = {
        controller,
        open: (messages) => {
          iterator = messages[Symbol.asyncIterator]();
        },
        next: async () => {
          if (iterator === undefined || signal.aborted) {
            return undefined;
          }

          const read = Promise.resolve(iterator.next());
          const cancelled = new Promise<undefined>((resolve) => {
            cancelRead = () => {
              resolve(undefined);
            };
            if (signal.aborted) {
              queueMicrotask(cancelRead);
            }
          });
          const selected = Promise.race([read, cancelled]);
          void read.then(readSettled, readSettled);
          return selected;
        },
      };

      return {
        lease,
        close: async () => {
          detach();
          controller.abort();
          const closing = closeIterator(iterator);
          if (cancelRead === undefined) {
            await closing;
          }
        },
      };
    }),
    ({ close }) => Effect.promise(close),
  ).pipe(Effect.map(({ lease }) => lease));
}
