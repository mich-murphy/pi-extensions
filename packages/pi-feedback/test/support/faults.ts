import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname } from "node:path";
import { onTestFinished } from "vitest";

export type Operation = "write" | "tail" | "read" | "list" | "rename" | "sync" | "close";
export type Hit = {
  readonly operation: Operation;
  readonly path: string;
  readonly args: ReadonlyArray<unknown>;
  readonly occurrence: number;
};

export type LedgerFault = {
  readonly operation: Operation;
  readonly nth?: number;
  readonly times?: number;
  readonly before?: (hit: Hit) => void | Promise<void>;
  readonly after?: (hit: Hit) => void | Promise<void>;
  readonly hold?: boolean;
  readonly fail?: "before" | "after";
  readonly shortBy?: number;
  readonly error?: Error;
};

let watching: string | undefined;

export function ledgerFaults(file: string, rules: ReadonlyArray<LedgerFault>) {
  if (watching !== undefined) {
    throw new Error(`Already watching ${watching}; restore those ledger faults first.`);
  }
  const planned = rules.map((rule) => {
    const nth = rule.nth ?? 1;
    const times = rule.times ?? 1;
    if (!Number.isSafeInteger(nth) || !Number.isSafeInteger(times) || nth < 1 || times < 1) {
      throw new Error("Fault nth and times must be positive safe integers.");
    }
    if (
      rule.shortBy !== undefined &&
      (rule.operation !== "write" || !Number.isSafeInteger(rule.shortBy) || rule.shortBy < 1)
    ) {
      throw new Error("shortBy must be a positive integer on a write fault.");
    }
    return {
      rule,
      nth,
      times,
      hits: 0,
      first: Promise.withResolvers<Hit>(),
      gate: Promise.withResolvers<undefined>(),
    };
  });
  watching = file;
  let restored = false;
  const counts = new Map<Operation, number>();
  const current = { open: fs.open, readdir: fs.readdir, rename: fs.rename, readFile: fs.readFile };
  const stagedPrefix = `${basename(file)}.compact-`;
  const matches = (path: unknown): path is string =>
    typeof path === "string" &&
    (path === file || (dirname(path) === dirname(file) && basename(path).startsWith(stagedPrefix)));
  const invoke = async <T>(
    operation: Operation,
    path: string,
    args: ReadonlyArray<unknown>,
    run: (shortBy: number) => Promise<T>,
  ) => {
    const occurrence = (counts.get(operation) ?? 0) + 1;
    counts.set(operation, occurrence);
    const hit = { operation, path, args, occurrence };
    const faults = planned.filter(
      ({ rule, nth, times }) =>
        rule.operation === operation && occurrence >= nth && occurrence < nth + times,
    );
    let shortBy = 0;
    for (const plan of faults) {
      const { rule } = plan;
      plan.hits += 1;
      plan.first.resolve(hit);
      await rule.before?.(hit);
      if (rule.hold === true) {
        await plan.gate.promise;
      }
      if (rule.fail === "before") {
        throw rule.error ?? new Error(`Synthetic ledger ${operation} failure before landing.`);
      }
      shortBy += rule.shortBy ?? 0;
    }
    const result = await run(shortBy);
    for (const { rule } of faults) {
      await rule.after?.(hit);
      if (rule.fail === "after") {
        throw rule.error ?? new Error(`Synthetic ledger ${operation} failure after landing.`);
      }
    }
    return result;
  };
  const wrapHandle = (handle: FileHandle, path: string) => {
    const write = handle.write.bind(handle);
    const read = handle.read.bind(handle);
    const readFile = handle.readFile.bind(handle);
    const sync = handle.sync.bind(handle);
    const close = handle.close.bind(handle);
    Object.assign(handle, {
      write: async (buffer: Buffer) =>
        restored
          ? write(buffer)
          : invoke("write", path, [buffer], async (shortBy) => {
              if (shortBy > buffer.length) {
                throw new Error("Cannot shorten this ledger write buffer.");
              }
              return write(shortBy === 0 ? buffer : buffer.subarray(0, buffer.length - shortBy));
            }),
      read: async (buffer: Buffer, offset: number, length: number, position: number) =>
        restored
          ? read(buffer, offset, length, position)
          : invoke("tail", path, [buffer, offset, length, position], async () =>
              read(buffer, offset, length, position),
            ),
      readFile: async (...args: Parameters<FileHandle["readFile"]>) =>
        restored ? readFile(...args) : invoke("read", path, args, async () => readFile(...args)),
      sync: async () => (restored ? sync() : invoke("sync", path, [], sync)),
      close: async () => (restored ? close() : invoke("close", path, [], close)),
    });
  };
  Object.assign(fs, {
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await current.open(...args);
      if (matches(args[0])) {
        wrapHandle(handle, args[0]);
      }
      return handle;
    },
    rename: async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) =>
      matches(from)
        ? invoke("rename", from, [from, to], async () => current.rename(from, to))
        : current.rename(from, to),
    readdir: async (...args: Parameters<typeof fs.readdir>) =>
      args[0] === dirname(file)
        ? invoke("list", args[0], args, async () => current.readdir(...args))
        : current.readdir(...args),
    readFile: async (...args: Parameters<typeof fs.readFile>) =>
      matches(args[0])
        ? invoke("read", args[0], args, async () => current.readFile(...args))
        : current.readFile(...args),
  });
  syncBuiltinESMExports();

  const restore = () => {
    if (restored) {
      return;
    }
    restored = true;
    Object.assign(fs, current);
    syncBuiltinESMExports();
    watching = undefined;
    for (const plan of planned) {
      plan.gate.resolve(undefined);
    }
    const missed = planned.filter(({ hits, times }) => hits !== times);
    if (missed.length > 0) {
      throw new Error(
        `Ledger faults not reached: ${missed.map(({ rule, nth, hits, times }) => `${rule.operation} #${nth} (${hits}/${times})`).join(", ")}.`,
      );
    }
  };
  onTestFinished(restore);
  const controls = planned.map(({ first, gate }) => ({
    reached: first.promise,
    release: () => {
      gate.resolve(undefined);
    },
  }));
  return {
    count: (operation: Operation) => counts.get(operation) ?? 0,
    rules: controls,
    rule: (index: number) => {
      const control = controls[index];
      if (control === undefined) {
        throw new Error(`No ledger fault rule at index ${index}.`);
      }
      return control;
    },
    restore,
  };
}
