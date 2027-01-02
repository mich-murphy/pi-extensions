import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import process from "node:process";
import { compactLedger } from "../../compact.ts";
import { appendEvent } from "../../ledger.ts";
import { COMPACT_TIME, createClock, signal } from "./rows.ts";

const [operation, ...args] = process.argv.slice(2);

async function onRelease() {
  return new Promise<undefined>((resolve) => {
    process.once("message", () => {
      resolve(undefined);
    });
  });
}

async function write(start: number, files: ReadonlyArray<string>) {
  for (const [phase, file] of files.entries()) {
    const release = onRelease();
    process.send?.(`ready-${phase}`);
    await release;
    for (let n = start; n < start + 16; n += 1) {
      await appendEvent(
        file,
        signal(n, `worker-${n}`, { error: `two lines\n${"界".repeat(1750)}\nend` }),
        createClock(n),
      );
    }
  }
  process.disconnect?.();
}

async function crash(file: string) {
  const open = fs.open;
  Object.assign(fs, {
    open: async (...arguments_: Parameters<typeof open>) => {
      const handle = await open(...arguments_);
      if (arguments_[0] === file && arguments_[1] === "a+") {
        const writeBack = handle.write.bind(handle);
        Object.assign(handle, {
          write: async (data: Buffer) => {
            const half = data.subarray(0, Math.floor(data.length / 2));
            const { bytesWritten } = await writeBack(half);
            if (bytesWritten !== half.length) {
              throw new Error("The simulated interruption did not land half the buffer");
            }
            await handle.sync();
            const held = onRelease();
            process.send?.("half-landed");
            await held;
            throw new Error("The interrupted compactor was not killed");
          },
        });
      }
      return handle;
    },
  });
  syncBuiltinESMExports();
  await compactLedger(file, new Date(COMPACT_TIME), true);
}

if (operation === "write") {
  await write(Number(args[0]), args.slice(1));
} else if (operation === "crash" && args[0] !== undefined) {
  await crash(args[0]);
} else {
  throw new Error("Unknown native ledger worker command");
}
