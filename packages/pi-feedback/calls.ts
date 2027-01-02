import { stampEvent, writeEvent } from "./ledger.ts";
import type { Clock, EventDraft, LedgerEvent } from "./ledger.ts";
import { compareText } from "./rates.ts";

export type CallOrigin = {
  readonly session: string;
  readonly parentOrSelf?: string;
  readonly model?: string;
};

type Counts = { readonly calls: number; readonly failures: number };

type Pending = { readonly origin: CallOrigin; readonly tools: Map<string, Counts> };

const FLUSH_BUDGET_MS = 1000;
const SHUTDOWN_ATTEMPTS = 2;

type CallsDraft = Extract<EventDraft, { type: "calls" }>;

function draftOf(entry: Pending, piVersion: string): CallsDraft {
  const tools = Object.fromEntries(
    [...entry.tools.entries()].toSorted(([a], [b]) => compareText(a, b)),
  );

  return { type: "calls", ...entry.origin, piVersion, tools };
}

async function awaitFlush(work: Promise<unknown>): Promise<void> {
  const deadline = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => {
    deadline.resolve(undefined);
  }, FLUSH_BUDGET_MS);
  try {
    await Promise.race([work, deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
}

export function createCallCounter(ledger: string, piVersion: string, clock: Clock | undefined) {
  const pending = new Map<string, Pending>();
  let flushing = Promise.resolve(0);
  let shutdown: Promise<void> | undefined;
  let closed = false;
  let unstamped = 0;
  const queued = new Set<LedgerEvent>();

  const add = (origin: CallOrigin, tool: string, counts: Counts): void => {
    const key = JSON.stringify([origin.session, origin.parentOrSelf, origin.model]);
    const entry = pending.get(key) ?? { origin, tools: new Map<string, Counts>() };
    const known = entry.tools.get(tool) ?? { calls: 0, failures: 0 };

    entry.tools.set(tool, {
      calls: known.calls + counts.calls,
      failures: known.failures + counts.failures,
    });
    pending.set(key, entry);
  };

  const collect = (): ReadonlyArray<LedgerEvent> => {
    for (const entry of pending.values()) {
      try {
        queued.add(stampEvent(draftOf(entry, piVersion), clock));
      } catch {
        unstamped += 1;
      }
    }
    pending.clear();
    return [...queued];
  };

  const send = async (events: ReadonlyArray<LedgerEvent>, index = 0): Promise<void> => {
    const event = events[index];
    if (closed || event === undefined) {
      return;
    }
    const confirmed = await writeEvent(ledger, event).then(
      () => true,
      () => false,
    );
    if (confirmed) {
      queued.delete(event);
    }
    await send(events, index + 1);
  };

  const unconfirmed = (): number => queued.size + pending.size + unstamped;

  const drain = async (attempts: Map<LedgerEvent, number>): Promise<void> => {
    if (closed) {
      return;
    }
    const ready = collect().filter((event) => attempts.get(event) !== SHUTDOWN_ATTEMPTS);
    if (ready.length === 0) {
      return;
    }
    for (const event of ready) {
      attempts.set(event, (attempts.get(event) ?? 0) + 1);
    }
    await send(ready);
    await drain(attempts);
  };

  const close = async (
    settle: () => Promise<void>,
    report: (batches: number) => void,
  ): Promise<void> => {
    const attempts = new Map<LedgerEvent, number>();
    const first = flushing.then(async () => drain(attempts));
    const complete = Promise.all([first, settle()]).then(async () => drain(attempts));
    try {
      await awaitFlush(complete);
    } finally {
      closed = true;
      report(unconfirmed());
    }
  };

  const count = (origin: CallOrigin, tool: string, failed: boolean): void => {
    add(origin, tool, { calls: 1, failures: Number(failed) });
  };

  const flush = async (settle: () => Promise<void>): Promise<number> => {
    if (shutdown === undefined) {
      flushing = flushing.then(async () => {
        if (!closed) {
          await send(collect());
        }
        return unconfirmed();
      });
      await awaitFlush(Promise.all([flushing, settle()]));
    }
    return unconfirmed();
  };

  const finish = async (
    settle: () => Promise<void>,
    report: (batches: number) => void,
  ): Promise<void> => {
    shutdown ??= Promise.resolve().then(async () => close(settle, report));
    await shutdown;
  };

  return { count, flush, finish };
}
