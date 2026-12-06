import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { env } from "node:process";

export function trackCaffeinate(): void {
  const path = env.COFFEE_CHILDREN;
  if (path === undefined) {
    throw new Error("Missing owned PID record path");
  }
  const spawn = childProcess.spawn;
  childProcess.spawn = new Proxy(spawn, {
    apply(target, _receiver: unknown, args: Parameters<typeof spawn>) {
      const child = target(...args);
      if (args[0] === "/usr/bin/caffeinate" && child.pid !== undefined) {
        appendFileSync(path, `${child.pid}\n`);
      }
      return child;
    },
  });
  syncBuiltinESMExports();
}
