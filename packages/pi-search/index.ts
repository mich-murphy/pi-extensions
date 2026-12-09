import { performance } from "node:perf_hooks";
import { registerSearch } from "./search.ts";
import type { SearchRegistration } from "./search.ts";

export default function search(pi: SearchRegistration): void {
  registerSearch(pi, {
    now: () => performance.now(),
    defer: (task) => {
      setImmediate(task);
    },
  });
}
