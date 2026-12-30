import { setTimeout } from "node:timers/promises";

type Job = { at: number; priority: number; run: () => void };

export function replayClock(scale: number | undefined) {
  const jobs: Array<Job> = [];
  let now = 0;
  const signal = new AbortController();
  return {
    now: () => now,
    schedule(at: number, run: () => void, priority = 1) {
      jobs.push({ at, priority, run });
    },
    async run(after: () => Promise<void>) {
      const origin = performance.now();
      while (jobs.length > 0 && !signal.signal.aborted) {
        jobs.sort((a, b) => a.at - b.at || a.priority - b.priority);
        const job = jobs.shift();
        if (job === undefined) {
          break;
        }
        if (scale !== undefined) {
          const delay = origin + job.at * scale - performance.now();
          if (delay > 0) {
            await setTimeout(delay, undefined, { signal: signal.signal });
          }
        }
        now = Math.max(now, job.at);
        job.run();
        await after();
      }
    },
    cancel: () => {
      signal.abort();
    },
  };
}
