import { stampEvent, writeEvent } from "./ledger.ts";
import type { Clock, EventDraft, LedgerEvent } from "./ledger.ts";

export type CallOrigin = {
  readonly session: string;
  readonly parentOrSelf?: string;
  readonly model?: string;
};

type Counts = { readonly calls: number; readonly failures: number };

type Pending = { readonly origin: CallOrigin; readonly tools: Map<string, Counts> };

type CallsDraft = Extract<EventDraft, { type: "calls" }>;

function draftOf(entry: Pending, piVersion: string): CallsDraft {
  const tools = Object.fromEntries(
    [...entry.tools.entries()].toSorted(([a], [b]) => Number(a > b) - Number(a < b)),
  );

  return { type: "calls", ...entry.origin, piVersion, tools };
}

export function createCallCounter(ledger: string, piVersion: string, clock: Clock | undefined) {
  let pending = new Map<string, Pending>();
  let flushing = Promise.resolve(0);

  const add = (origin: CallOrigin, tool: string, counts: Counts): void => {
    const key = JSON.stringify([origin.session, origin.parentOrSelf ?? "", origin.model ?? ""]);
    const entry = pending.get(key) ?? { origin, tools: new Map<string, Counts>() };
    const known = entry.tools.get(tool) ?? { calls: 0, failures: 0 };

    entry.tools.set(tool, {
      calls: known.calls + counts.calls,
      failures: known.failures + counts.failures,
    });
    pending.set(key, entry);
  };

  let unsent: Array<LedgerEvent> = [];

  const stamped = (entry: Pending): ReadonlyArray<LedgerEvent> => {
    try {
      return [stampEvent(draftOf(entry, piVersion), clock)];
    } catch {
      return [];
    }
  };

  const send = async (events: ReadonlyArray<LedgerEvent>): Promise<void> => {
    const [event, ...rest] = events;

    if (event === undefined) {
      return;
    }

    try {
      await writeEvent(ledger, event);
    } catch {
      unsent.push(event);
    }

    await send(rest);
  };

  const write = async (batch: ReadonlyArray<Pending>): Promise<void> => {
    const retries = unsent;
    unsent = [];
    await send([...retries, ...batch.flatMap((entry) => stamped(entry))]);
  };

  const count = (origin: CallOrigin, tool: string, failed: boolean): void => {
    add(origin, tool, { calls: 1, failures: Number(failed) });
  };

  const flush = async (mode: "run" | "shutdown" = "run"): Promise<number> => {
    const batch = [...pending.values()];
    pending = new Map();
    flushing = flushing.then(async () => {
      await write(batch);
      if (mode === "shutdown" && unsent.length > 0) {
        await write([]);
      }
      return unsent.length;
    });
    return flushing;
  };

  return { count, flush };
}
