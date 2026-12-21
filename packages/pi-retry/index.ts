import process from "node:process";
import { formatLocalTime } from "../shared/usage-limit";
import type { RetryRegistration } from "./retry";
import { registerRetry } from "./retry";

export default function retry(pi: RetryRegistration): void {
  registerRetry(pi, {
    now: Date.now,
    monotonicNow: () => performance.now(),
    every: (intervalMs, tick) => {
      const timer = setInterval(tick, intervalMs);

      return () => {
        clearInterval(timer);
      };
    },
    after: (delayMs, fire) => {
      const timer = setTimeout(fire, Math.ceil(delayMs));

      return () => {
        clearTimeout(timer);
      };
    },
    random: Math.random,
    formatTime: formatLocalTime,
    writeStderr: (line) => {
      process.stderr.write(`${line}\n`);
    },
  });
}
