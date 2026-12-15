import { setInterval as ticks } from "node:timers/promises";

const intervalMs = 30_000;

async function httpsHead(url: string, stop: AbortSignal): Promise<boolean> {
  try {
    await fetch(url, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.any([stop, AbortSignal.timeout(5000)]),
    });
    return true;
  } catch {
    stop.throwIfAborted();
    return false;
  }
}

export function networkGate(url: string, log: (line: string) => void, probe = httpsHead) {
  let waiting: Promise<void> | undefined;
  const online = async (stop: AbortSignal) => probe(url, stop);

  async function waitUntilOnline(stop: AbortSignal): Promise<void> {
    if (await online(stop)) {
      return;
    }
    log(`Network probe unreachable (${url}); waiting to retry every 30s`);
    for await (const _ of ticks(intervalMs, undefined, { signal: stop })) {
      if (await online(stop)) {
        log(`Network probe reachable (${url}); resuming trials`);
        return;
      }
    }
  }

  function watch(stop: AbortSignal) {
    const done = new AbortController();
    const signal = AbortSignal.any([stop, done.signal]);
    let down = false;
    async function sample() {
      const reachable = await online(signal).catch(() => undefined);
      down ||= reachable === false;
    }
    const timer = setInterval(() => {
      void sample();
    }, intervalMs);
    return {
      wasDown: () => down,
      close: () => {
        clearInterval(timer);
        done.abort();
      },
    };
  }

  return {
    online,
    watch,
    wait: async (stop: AbortSignal) => {
      waiting ??= waitUntilOnline(stop).finally(() => {
        waiting = undefined;
      });
      return waiting;
    },
  };
}
