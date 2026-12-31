import assert from "node:assert/strict";

export function journal<T>() {
  const items: Array<T> = [];
  const waiting = new Map<number, PromiseWithResolvers<T>>();
  const filters = new Set<{
    readonly matches: (item: T) => boolean;
    readonly reply: PromiseWithResolvers<T>;
  }>();

  let failure: Error | undefined;

  return {
    items: items as ReadonlyArray<T>,
    fail: (error: Error): void => {
      failure ??= error;
      for (const pending of waiting.values()) {
        pending.reject(error);
      }
      waiting.clear();
      for (const filter of filters) {
        filter.reply.reject(error);
      }
      filters.clear();
    },
    record: (item: T): void => {
      const index = items.length;
      items.push(item);
      waiting.get(index)?.resolve(item);
      waiting.delete(index);
      for (const filter of filters) {
        try {
          if (filter.matches(item)) {
            filters.delete(filter);
            filter.reply.resolve(item);
          }
        } catch (error) {
          filters.delete(filter);
          filter.reply.reject(error);
        }
      }
    },
    at: async (index: number): Promise<T> => {
      assert(Number.isSafeInteger(index) && index >= 0);
      for (const item of items.slice(index, index + 1)) {
        return item;
      }
      if (failure !== undefined) {
        throw failure;
      }
      const pending = waiting.get(index) ?? Promise.withResolvers<T>();
      waiting.set(index, pending);

      return pending.promise;
    },
    matching: async (matches: (item: T) => boolean, from = 0): Promise<T> => {
      assert(Number.isSafeInteger(from) && from >= 0);
      for (const item of items.slice(from)) {
        if (matches(item)) {
          return item;
        }
      }
      if (failure !== undefined) {
        throw failure;
      }
      const reply = Promise.withResolvers<T>();
      filters.add({ matches: (next) => items.length > from && matches(next), reply });

      return reply.promise;
    },
  };
}
