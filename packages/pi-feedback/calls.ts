import { appendEvent } from "./ledger.ts";
import type { Clock, EventDraft } from "./ledger.ts";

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
  let flushing = Promise.resolve();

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

  const writeOne = async (entry: Pending): Promise<void> => {
    try {
      await appendEvent(ledger, draftOf(entry, piVersion), clock);
    } catch {
      for (const [tool, counts] of entry.tools) {
        add(entry.origin, tool, counts);
      }
    }
  };

  const write = async (batch: ReadonlyArray<Pending>): Promise<void> => {
    const [entry, ...rest] = batch;

    if (entry === undefined) {
      return;
    }

    await writeOne(entry);
    await write(rest);
  };

  const count = (origin: CallOrigin, tool: string, failed: boolean): void => {
    add(origin, tool, { calls: 1, failures: Number(failed) });
  };

  const flush = async (): Promise<void> => {
    const batch = [...pending.values()];
    pending = new Map();
    flushing = flushing.then(async () => write(batch));
    await flushing;
  };

  return { count, flush };
}
