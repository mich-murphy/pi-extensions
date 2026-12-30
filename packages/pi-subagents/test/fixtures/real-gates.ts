import { existsSync } from "node:fs";
import { join } from "node:path";

export async function waitForGate(root: string, name: string, signal?: AbortSignal) {
  const path = join(root, name);
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      close();
      reject(new Error("Gate aborted", { cause: signal?.reason }));
    };
    const check = () => {
      if (existsSync(path)) {
        close();
        resolve();
      }
    };
    const timer = setInterval(check, 10);
    function close() {
      clearInterval(timer);
      signal?.removeEventListener("abort", abort);
    }
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted === true) {
      abort();
    } else {
      check();
    }
  });
}
