import fs, {
  appendFile,
  chmod,
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { compactLedger } from "../compact.ts";
import { appendEvent, appendRows, stagedFiles, stagedPath } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import {
  COMPACT_TIME,
  G,
  calls,
  createClock,
  createLedger,
  ledgerFaults,
  reopen,
  resolve,
  signal,
} from "./support/index.ts";
import type { LedgerFault } from "./support/index.ts";

const json = (row: unknown) => JSON.stringify(row);
const line = (row: unknown) => `${json(row)}\n`;
const now = Date.parse(COMPACT_TIME);
const day = 86_400_000;
const oldStage = (file: string) => `${file}.compact-000000000000001-abcdef012345`;
const compact = async (file: string) => compactLedger(file, new Date(now), true);
const result = (kept: number, removed = 0, shortened = 0) => ({
  status: "compacted",
  kept,
  removed,
  shortened,
});
const cleanNames = ["ledger.jsonl", "ledger.jsonl.compacted"];
const denied = Object.assign(new Error("Permission denied"), { code: "EACCES" });

const anchor = signal(1, "anchor");
const text = json(anchor);

const long = `ENOENT ${"y".repeat(1900)}`;
const shortened = `ENOENT ${"y".repeat(392)}…${"y".repeat(200)}`;

function byId(a: { id: string }, b: { id: string }) {
  return a.id.localeCompare(b.id);
}

const failures: ReadonlyArray<{
  name: string;
  rule: LedgerFault;
  message: string;
  stage: boolean;
  skipped: number;
  removed: number;
}> = [
  {
    name: "rename before landing",
    rule: { operation: "rename", fail: "before", error: denied },
    message: "Permission denied",
    stage: false,
    skipped: 0,
    removed: 0,
  },
  {
    name: "rename after landing",
    rule: { operation: "rename", fail: "after" },
    message: "Synthetic ledger rename failure after landing.",
    stage: true,
    skipped: 0,
    removed: 0,
  },
  {
    name: "listing",
    rule: { operation: "list", fail: "before" },
    message: "Synthetic ledger list failure before landing.",
    stage: true,
    skipped: 0,
    removed: 0,
  },
  {
    name: "claimed stage read",
    rule: { operation: "read", fail: "before" },
    message: "Synthetic ledger read failure before landing.",
    stage: true,
    skipped: 0,
    removed: 0,
  },
  {
    name: "writeback before landing",
    rule: { operation: "write", fail: "before" },
    message: "Synthetic ledger write failure before landing.",
    stage: true,
    skipped: 0,
    removed: 0,
  },
  {
    name: "torn writeback",
    rule: { operation: "write", shortBy: 2 },
    message: "The feedback ledger took only part of a write.",
    stage: true,
    skipped: 1,
    removed: 1,
  },
  {
    name: "writeback after landing",
    rule: { operation: "write", fail: "after" },
    message: "Synthetic ledger write failure after landing.",
    stage: true,
    skipped: 0,
    removed: 1,
  },
  {
    name: "writeback sync",
    rule: { operation: "sync", fail: "before" },
    message: "Synthetic ledger sync failure before landing.",
    stage: true,
    skipped: 0,
    removed: 1,
  },
];

const batch = (n: number, size: number, marker: number) =>
  Array.from({ length: size }, (_, i) =>
    signal(10 + 100 * n + i, `new-${n}-${i}`, {
      fingerprint: i === marker ? `marker-${n}` : "another fingerprint",
    }),
  );

async function mtime(path: string) {
  const { mtimeMs } = await stat(path);
  return mtimeMs;
}

async function namesAt(file: string) {
  const names = await readdir(dirname(file));
  return names.toSorted();
}
async function assertCleanupFailure(file: string, operation: "unlink" | "utimes") {
  const original = { unlink: fs.unlink, utimes: fs.utimes };
  const stamp = `${file}.compacted`;
  const failure = new Error(`Synthetic ledger ${operation} failure.`);
  const replacement =
    operation === "unlink"
      ? {
          unlink: async (path: Parameters<typeof fs.unlink>[0]) => {
            if (typeof path === "string" && path.startsWith(`${file}.compact-`)) {
              throw failure;
            }
            await original.unlink(path);
          },
        }
      : {
          utimes: async (...args: Parameters<typeof fs.utimes>) => {
            if (args[0] === stamp) {
              throw failure;
            }
            await original.utimes(...args);
          },
        };
  Object.assign(fs, replacement);
  syncBuiltinESMExports();
  try {
    await expect(compact(file)).rejects.toBe(failure);
  } finally {
    Object.assign(fs, original);
    syncBuiltinESMExports();
  }
}

describe("ledger filesystem", () => {
  test.each([
    { name: "empty file", prefix: "", separator: "", existing: [] },
    {
      name: "complete row without final LF",
      prefix: json(signal(1, "anchor")),
      separator: "\n",
      existing: [signal(1, "anchor")],
    },
    {
      name: "complete row with final LF",
      prefix: line(signal(1, "anchor")),
      separator: "",
      existing: [signal(1, "anchor")],
    },
  ])(
    "appends exactly one row with existing input: $name",
    async ({ prefix, separator, existing }) => {
      const ledger = await createLedger();
      const next = signal(2, "new");
      await ledger.writeRaw(prefix);
      await expect(appendEvent(ledger.file, next, createClock(2))).resolves.toStrictEqual(next);
      await expect(ledger.readRaw()).resolves.toBe(`${prefix}${separator}${line(next)}`);
      await expect(ledger.read()).resolves.toStrictEqual({
        events: [...existing, next],
        skipped: 0,
      });
    },
  );

  test.each([
    { name: "torn unterminated fragment", tail: "{", added: "\n" },
    { name: "one-byte terminated fragment", tail: `${text.slice(0, 1)}\n`, added: "" },
    { name: "middle terminated fragment", tail: `${text.slice(0, 70)}\n`, added: "" },
    { name: "almost complete terminated fragment", tail: `${text.slice(0, -1)}\n`, added: "" },
  ])("isolates two acknowledged appends after a $name", async ({ tail, added }) => {
    const ledger = await createLedger();
    const prefix = `${line(anchor)}${tail}`;
    const marker = signal(10, "marker", { error: "synthetic diagnostic" });
    const second = signal(11, "second", { error: "synthetic diagnostic" });
    const clock = createClock(10);
    await ledger.writeRaw(prefix);
    await expect(appendEvent(ledger.file, marker, clock)).resolves.toStrictEqual(marker);
    clock.advance(1);
    await expect(appendEvent(ledger.file, second, clock)).resolves.toStrictEqual(second);
    await expect(ledger.readRaw()).resolves.toBe(`${prefix}${added}${line(marker)}${line(second)}`);
    await expect(ledger.read()).resolves.toStrictEqual({
      events: [anchor, marker, second],
      skipped: 1,
    });
  });

  test("does not resample a complete row with a stable unterminated tail", async () => {
    const ledger = await createLedger();
    await ledger.writeRaw(json(anchor));
    const fault = ledgerFaults(ledger.file, []);
    const next = signal(2, "after separator");
    await expect(appendEvent(ledger.file, next, createClock(2))).resolves.toStrictEqual(next);
    expect(fault.count("tail")).toBe(1);
    await expect(ledger.readRaw()).resolves.toBe(`${line(anchor)}${line(next)}`);
  });

  test("rechecks a sampled 4096-byte tail when a multibyte writer finishes its row", async () => {
    const ledger = await createLedger();
    const first = signal(1, "session-a");
    const concurrent = signal(2, "concurrent", { error: "界".repeat(1750) });
    const last = signal(3, "last");
    const prefix = Buffer.from(line(first));
    const bytes = Buffer.from(line(concurrent));
    const cut = 4096 - prefix.length;
    await ledger.writeRaw(Buffer.concat([prefix, bytes.subarray(0, cut)]));
    const fault = ledgerFaults(ledger.file, [
      {
        operation: "tail",
        hold: true,
        after: async () => appendFile(ledger.file, bytes.subarray(cut)),
      },
    ]);
    const appending = appendEvent(ledger.file, last, createClock(3));
    await expect(fault.rule(0).reached).resolves.toMatchObject({
      args: [expect.any(Buffer), 0, 1, 4095],
    });
    fault.rule(0).release();
    await expect(appending).resolves.toStrictEqual(last);
    fault.restore();
    await expect(readFile(ledger.file)).resolves.toStrictEqual(
      Buffer.concat([prefix, bytes, Buffer.from(line(last))]),
    );
    await expect(ledger.readLines()).resolves.toStrictEqual([
      json(first),
      json(concurrent),
      json(last),
      "",
    ]);
    await expect(ledger.read()).resolves.toStrictEqual({
      events: [first, concurrent, last],
      skipped: 0,
    });
  });

  test("bounds repeated tail growth and still separates the acknowledged append", async () => {
    const ledger = await createLedger();
    const next = signal(2, "new");
    await ledger.writeRaw(`${line(anchor)}{`);
    const fault = ledgerFaults(ledger.file, [
      { operation: "tail", times: 5, after: async () => appendFile(ledger.file, "x") },
    ]);
    await expect(appendEvent(ledger.file, next, createClock(2))).resolves.toStrictEqual(next);
    fault.restore();
    expect(fault.count("tail")).toBe(5);
    await expect(ledger.readRaw()).resolves.toBe(`${line(anchor)}{xxxxx\n${line(next)}`);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [anchor, next], skipped: 1 });
  });

  test.each([
    { name: "missing", replace: async (_file: string) => undefined, kept: [] },
    {
      name: "replaced",
      replace: async (file: string) => writeFile(file, line(signal(3, "replacement"))),
      kept: [signal(3, "replacement")],
    },
  ])(
    "retries the same stamped write when the live destination is $name",
    async ({ replace, kept }) => {
      const ledger = await createLedger();
      const moved = `${ledger.file}.moved`;
      const next = signal(2, "written once logically");
      await ledger.writeRows([anchor]);
      const fault = ledgerFaults(ledger.file, [
        {
          operation: "write",
          before: async () => {
            await rename(ledger.file, moved);
            await replace(ledger.file);
          },
        },
      ]);
      await expect(appendEvent(ledger.file, next, createClock(2))).resolves.toStrictEqual(next);
      fault.restore();
      expect(fault.count("write")).toBe(2);
      await expect(readFile(moved, "utf8")).resolves.toBe(`${line(anchor)}${line(next)}`);
      await expect(ledger.read()).resolves.toStrictEqual({ events: [...kept, next], skipped: 0 });
    },
  );

  test("does not confirm a write when the live name cannot be checked", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([anchor]);
    const parked = `${ledger.file}.parked`;
    const next = signal(2, "uncertain write");
    const fault = ledgerFaults(ledger.file, [
      {
        operation: "write",
        after: async () => {
          await rename(ledger.file, parked);
          await symlink(ledger.file, ledger.file);
        },
      },
    ]);
    await expect(appendEvent(ledger.file, next, createClock(2))).rejects.toMatchObject({
      code: "ELOOP",
      syscall: "stat",
    });
    expect(fault.count("write")).toBe(1);
    fault.restore();
    await expect(readFile(parked, "utf8")).resolves.toBe(`${line(anchor)}${line(next)}`);
  });

  test("rejects instead of acknowledging a write after ten destination moves", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([anchor]);
    const next = signal(2, "retry");
    const fault = ledgerFaults(ledger.file, [
      {
        operation: "write",
        times: 10,
        before: async ({ occurrence }) => rename(ledger.file, `${ledger.file}.moved-${occurrence}`),
      },
    ]);
    await expect(appendEvent(ledger.file, next, createClock(2))).rejects.toThrow(
      "The feedback ledger kept moving while rows were written to it.",
    );
    fault.restore();
    expect(fault.count("write")).toBe(10);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [], skipped: 0 });
    await expect(readFile(`${ledger.file}.moved-10`, "utf8")).resolves.toBe(line(next));
  });

  test("rejects an append when a concurrent truncation removes the expected last byte", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([anchor]);
    const fault = ledgerFaults(ledger.file, [
      { operation: "tail", before: async () => truncate(ledger.file, 0) },
    ]);
    await expect(appendEvent(ledger.file, signal(2, "raced"), createClock(2))).rejects.toThrow(
      "Could not read the last byte of the feedback ledger.",
    );
    expect(fault.count("write")).toBe(0);
    await expect(ledger.readRaw()).resolves.toBe("");
  });

  test.each([
    { delta: -1, writes: 1 },
    { delta: 0, writes: 2 },
    { delta: 1, writes: 2 },
  ])("keeps rows whole near the write chunk boundary ($delta)", async ({ delta, writes }) => {
    const ledger = await createLedger();
    await ledger.writeRaw("");
    const first = json(anchor);
    const second = json(signal(2, "next"));
    const padding = " ".repeat(65_536 - first.length - second.length - 1 + delta);
    const fault = ledgerFaults(ledger.file, []);
    await appendRows(ledger.file, [`${first}${padding}`, second]);
    expect(fault.count("write")).toBe(writes);
    expect(fault.count("sync")).toBe(0);
    await expect(ledger.readRaw()).resolves.toBe(`${first}${padding}\n${second}\n`);
  });

  test("does not issue an empty write before an oversized preserved row", async () => {
    const ledger = await createLedger();
    const row = json({ type: "future", text: "x".repeat(65_536) });
    await ledger.writeRaw("");
    const fault = ledgerFaults(ledger.file, []);
    await appendRows(ledger.file, [row]);
    expect(fault.count("write")).toBe(1);
    await expect(ledger.readRaw()).resolves.toBe(`${row}\n`);
  });

  test("rejects a partial write even when the landed JSON is complete", async () => {
    const ledger = await createLedger();
    const next = signal(2, "short");
    await ledger.writeRows([anchor]);
    const fault = ledgerFaults(ledger.file, [{ operation: "write", shortBy: 1 }]);
    await expect(appendEvent(ledger.file, next, createClock(2))).rejects.toThrow(
      "The feedback ledger took only part of a write.",
    );
    fault.restore();
    await expect(ledger.readRaw()).resolves.toBe(`${line(anchor)}${json(next)}`);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [anchor, next], skipped: 0 });
  });

  test.skipIf(process.getuid?.() === 0).each([
    { name: "live file", path: (file: string) => file, mode: 0o000, restored: 0o600 },
    { name: "containing folder", path: dirname, mode: 0o300, restored: 0o700 },
  ])("reports permission denied for an unreadable $name", async ({ path, mode, restored }) => {
    const ledger = await createLedger();
    await ledger.writeRows([anchor]);
    await chmod(path(ledger.file), mode);
    try {
      await expect(ledger.read()).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      await chmod(path(ledger.file), restored);
    }
  });

  test.each([
    { name: "live path", path: (file: string) => file },
    { name: "stage", path: oldStage },
  ])("reports a directory at the $name as an I/O error", async ({ path }) => {
    const ledger = await createLedger();
    await mkdir(path(ledger.file), { recursive: true });
    await expect(ledger.read()).rejects.toMatchObject({ code: "EISDIR" });
  });

  test("propagates a non-missing compaction stamp error without moving active rows", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([anchor]);
    const stamp = `${ledger.file}.compacted`;
    await symlink(stamp, stamp);
    const fault = ledgerFaults(ledger.file, []);
    await expect(compactLedger(ledger.file, new Date(now))).rejects.toMatchObject({
      code: "ELOOP",
    });
    expect(fault.count("rename")).toBe(0);
    expect(fault.count("write")).toBe(0);
    await expect(ledger.readRaw()).resolves.toBe(line(anchor));
  });

  test("creates an empty private marker after compacting the live ledger", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([anchor]);
    await expect(compact(ledger.file)).resolves.toStrictEqual(result(1));
    const stamp = `${ledger.file}.compacted`;
    await expect(readFile(stamp, "utf8")).resolves.toBe("");
    const info = await stat(stamp);
    expect(info.mode & 0o777).toBe(0o600);
  });

  test("tolerates an absent ledger and a staged file that vanishes just before read", async () => {
    const ledger = await createLedger();
    const absent = ledgerFaults(ledger.file, []);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [], skipped: 0 });
    expect(absent.count("list")).toBe(2);
    absent.restore();
    await ledger.writeRows([anchor]);
    const stage = oldStage(ledger.file);
    await writeFile(stage, line(signal(2, "stage")));
    const fault = ledgerFaults(ledger.file, [
      { operation: "read", before: async () => unlink(stage) },
    ]);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [anchor], skipped: 0 });
    fault.restore();
  });

  test("propagates a symlink-loop error when verifying an open inode against the live name", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([anchor]);
    const moved = `${ledger.file}.parked`;
    const fault = ledgerFaults(ledger.file, [
      {
        operation: "list",
        nth: 2,
        after: async () => {
          await rename(ledger.file, moved);
          await symlink(ledger.file, ledger.file);
        },
      },
    ]);
    await expect(ledger.read()).rejects.toMatchObject({ code: "ELOOP", syscall: "stat" });
    fault.restore();
    await expect(readFile(moved, "utf8")).resolves.toBe(line(anchor));
  });

  test("returns the final sampled inode after five consecutive snapshot races", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([signal(1, "live-1")]);
    const moved = `${ledger.file}.parked`;
    const fault = ledgerFaults(
      ledger.file,
      [2, 4, 6, 8, 10].map((nth, i) => ({
        operation: "list",
        nth,
        after: async () => {
          await rename(ledger.file, moved);
          await writeFile(ledger.file, line(signal(i + 2, `live-${i + 2}`)));
        },
      })),
    );
    await expect(ledger.read()).resolves.toStrictEqual({
      events: [signal(5, "live-5")],
      skipped: 0,
    });
    expect(fault.count("list")).toBe(10);
    fault.restore();
    await expect(ledger.read()).resolves.toStrictEqual({
      events: [signal(6, "live-6")],
      skipped: 0,
    });
  });

  test.each(["missing", "not a directory"] as const)(
    "finds no staged files when the parent is %s",
    async (state) => {
      const ledger = await createLedger();
      const entry = join(ledger.dir, "file");
      await writeFile(entry, "not a directory");
      const files = {
        missing: join(ledger.dir, "absent", "ledger.jsonl"),
        "not a directory": join(entry, "ledger.jsonl"),
      } as const;
      await expect(stagedFiles(files[state])).resolves.toStrictEqual([]);
    },
  );

  test("does not reread a stage that was already sampled in this snapshot", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([anchor]);
    const stage = oldStage(ledger.file);
    await writeFile(stage, `${line(signal(2, "staged"))}{broken\n`);
    await expect(ledger.read()).resolves.toStrictEqual({
      events: [signal(2, "staged"), anchor],
      skipped: 1,
    });
  });

  test("reads a live inode held across a rename and return between directory listings", async () => {
    const ledger = await createLedger();
    const first = signal(1, "session-a");
    await ledger.writeRows([first]);
    const stage = oldStage(ledger.file);
    const fault = ledgerFaults(ledger.file, [
      { operation: "list", after: async () => rename(ledger.file, stage) },
      {
        operation: "list",
        nth: 2,
        before: async () => {
          await link(stage, ledger.file);
          await unlink(stage);
        },
      },
    ]);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [first], skipped: 0 });
    fault.restore();
  });

  test("finds a stage published before the second listing while the live inode stays in place", async () => {
    const ledger = await createLedger();
    const stranded = signal(2, "late stage");
    await ledger.writeRaw(json(anchor));
    const stage = oldStage(ledger.file);
    const fault = ledgerFaults(ledger.file, [
      { operation: "list", after: async () => writeFile(stage, json(stranded)) },
    ]);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [anchor, stranded], skipped: 0 });
    fault.restore();
  });

  test("retries a replaced live inode and separates complete stage and live rows without final newlines", async () => {
    const ledger = await createLedger();
    const next = signal(2, "replacement");
    await ledger.writeRaw(json(anchor));
    const fault = ledgerFaults(ledger.file, [
      {
        operation: "list",
        after: async () => {
          await rename(ledger.file, oldStage(ledger.file));
          await writeFile(ledger.file, json(next));
        },
      },
    ]);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [anchor, next], skipped: 0 });
    fault.restore();
  });

  test("reads every appended batch including markers at both ends without undoing a resolution", async () => {
    const ledger = await createLedger();
    const first = [anchor, resolve(2)];
    await ledger.writeRows(first);
    const expected = [...first];
    for (const rows of [batch(0, 3, 0), batch(1, 6, 2), batch(2, 12, 11)]) {
      await appendRows(
        ledger.file,
        rows.map((row) => json(row)),
      );
      expected.push(...rows);
      const actual = await ledger.read();
      expect(actual).toStrictEqual({ events: expected, skipped: 0 });
      expect(deriveGroups(actual.events).find(({ id }) => id === G)).toMatchObject({
        status: "resolved",
        records: 0,
      });
    }
  });

  test("stamps successful synced compaction and skips only inside the daily interval unless forced", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([anchor]);
    const stamp = `${ledger.file}.compacted`;
    const fault = ledgerFaults(ledger.file, [{ operation: "sync", hold: true }]);
    const first = compactLedger(ledger.file, new Date(now));
    const checkpoint = Promise.race([
      fault.rule(0).reached.then(() => "sync"),
      first.then(
        () => "finished",
        () => "rejected",
      ),
    ]);
    try {
      await expect(checkpoint).resolves.toBe("sync");
      await expect(stat(stamp)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(namesAt(ledger.file)).resolves.toStrictEqual([
        "ledger.jsonl",
        expect.stringMatching(/^ledger\.jsonl\.compact-/u),
      ]);
    } finally {
      fault.rule(0).release();
      await expect(first).resolves.toStrictEqual(result(1));
    }
    fault.restore();
    await expect(namesAt(ledger.file)).resolves.toStrictEqual(cleanNames);
    await expect(mtime(stamp)).resolves.toBe(now);
    const skipped = { status: "skipped", kept: 0, removed: 0, shortened: 0 };
    await expect(compactLedger(ledger.file, new Date(now))).resolves.toStrictEqual(skipped);
    await expect(compactLedger(ledger.file, new Date(now + day - 1))).resolves.toStrictEqual(
      skipped,
    );
    await expect(compact(ledger.file)).resolves.toStrictEqual(result(1));
    await expect(compactLedger(ledger.file, new Date(now + day))).resolves.toStrictEqual(result(1));
    await expect(compactLedger(ledger.file, new Date(now + 2 * day + 1))).resolves.toStrictEqual(
      result(1),
    );
    await expect(ledger.readRaw()).resolves.toBe(line(anchor));
  });

  test.each([
    { name: "before the staged read", operation: "read", nth: 1, count: 1, removed: 1 },
    { name: "after the staged read", operation: "write", nth: 2, count: 0, removed: 0 },
  ] as const)(
    "preserves the old-handle writer landing $name and concurrent live appends",
    async ({ operation, nth, count, removed }) => {
      const ledger = await createLedger();
      const original = Array.from({ length: 400 }, (_, i) =>
        signal(i + 1, `old-${i}`, { error: long }),
      );
      const late = Array.from({ length: 20 }, (_, i) => signal(1000 + i, `late-${i}`));
      await ledger.writeRows(original);
      const fault = ledgerFaults(ledger.file, [
        { operation: "write", hold: true },
        { operation, nth, hold: true },
      ]);
      const oldHandle = appendEvent(ledger.file, signal(1000, "late-0"), createClock(1000));
      await fault.rule(0).reached;
      const pending = compact(ledger.file);
      await fault.rule(1).reached;
      await expect(ledger.read()).resolves.toStrictEqual({ events: original, skipped: 0 });
      fault.rule(0).release();
      await expect(oldHandle).resolves.toStrictEqual(signal(1000, "late-0"));
      await expect(
        Promise.all(
          late.slice(1).map(async (row, i) => appendEvent(ledger.file, row, createClock(1001 + i))),
        ),
      ).resolves.toStrictEqual(late.slice(1));
      fault.rule(1).release();
      await expect(pending).resolves.toStrictEqual(result(400 + count, 0, 400));
      fault.restore();
      expect(fault.count("write")).toBeGreaterThan(22);
      const expected = [...original.map((row) => ({ ...row, error: shortened })), ...late];
      const first = await ledger.read();
      expect(first.skipped).toBe(0);
      expect(first.events.toSorted(byId)).toStrictEqual(expected);
      await expect(namesAt(ledger.file)).resolves.toStrictEqual(cleanNames);
      await expect(compact(ledger.file)).resolves.toStrictEqual(result(420, removed));
      const physical = await ledger.readLines();
      expect(physical.filter(Boolean)).toHaveLength(420);
      const second = await ledger.read();
      expect(second.skipped).toBe(0);
      expect(second.events.toSorted(byId)).toStrictEqual(expected);
    },
  );

  test("does not reclaim its own stage when the supplied time advances during the listing", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([anchor]);
    const time = new Date(now);
    const fault = ledgerFaults(ledger.file, [{ operation: "list", hold: true }]);
    const pending = compactLedger(ledger.file, time, true);
    await fault.rule(0).reached;
    time.setTime(now + 600_001);
    fault.rule(0).release();

    await expect(pending).resolves.toStrictEqual(result(1));
    expect(fault.count("rename")).toBe(1);
    await expect(ledger.readRaw()).resolves.toBe(line(anchor));
    await expect(namesAt(ledger.file)).resolves.toStrictEqual(cleanNames);
  });

  test("recovers a stage older than ten minutes without claiming one at the boundary", async () => {
    const ledger = await createLedger();
    const mature = stagedPath(ledger.file, now - 600_001);
    const boundary = stagedPath(ledger.file, now - 600_000);
    const recoverable = signal(2, "orphaned");
    const inFlight = signal(3, "in-flight");
    await ledger.writeRows([anchor]);
    await writeFile(mature, line(recoverable));
    await writeFile(boundary, line(inFlight));

    await expect(compact(ledger.file)).resolves.toStrictEqual(result(2));
    await expect(ledger.readRaw()).resolves.toBe(line(anchor) + line(recoverable));
    await expect(stagedFiles(ledger.file)).resolves.toStrictEqual([boundary]);
    await expect(readFile(boundary, "utf8")).resolves.toBe(line(inFlight));
  });

  test("repairs a torn tail without joining a live row and an unterminated stage row", async () => {
    const ledger = await createLedger();
    const live = signal(1, "live");
    const staged = signal(2, "staged");
    const future = { type: "later_kind", id: "future-1", detail: { nested: true } };
    await ledger.writeRaw(`${line(live)}{"type":"signal","error":"`);
    await writeFile(oldStage(ledger.file), `${line(future)}${json(staged)}`);
    await expect(appendEvent(ledger.file, reopen(3), createClock(3))).resolves.toStrictEqual(
      reopen(3),
    );
    await expect(compact(ledger.file)).resolves.toStrictEqual(result(4, 1));
    await expect(ledger.readRaw()).resolves.toBe(
      [live, reopen(3), future, staged].map((row) => line(row)).join(""),
    );
    await expect(ledger.read()).resolves.toStrictEqual({
      events: [live, reopen(3), staged],
      skipped: 1,
    });
  });

  test("reads the first valid occurrence across stages and live without double-counting retried batches", async () => {
    const ledger = await createLedger();
    const first = calls(1, "a", { tools: { read: { calls: 2, failures: 1 } } });
    const next = calls(2, "a");
    const row = signal(3, "a");
    const sameContent = signal(4, "a");
    await ledger.writeRows([first, { ...row, error: "different valid copy" }, sameContent, next]);
    await writeFile(oldStage(ledger.file), [first, row].map((item) => line(item)).join(""));
    const read = await ledger.read();
    expect(read).toStrictEqual({ events: [first, row, sameContent, next], skipped: 0 });
    expect(deriveGroups(read.events)).toMatchObject([
      { records: 2, rate: { calls: 3, records: 1, rate: 1 / 3 } },
    ]);
  });

  test("reads several stages without live and reclaims only the eligible stages in one compaction", async () => {
    const ledger = await createLedger();
    const firstStage = oldStage(ledger.file);
    const secondStage = `${ledger.file}.compact-000000000000002-abcdef012345`;
    const busyStage = `${ledger.file}.compact-${String(now - 9 * 60_000).padStart(15, "0")}-abcdef012345`;
    const next = signal(2, "live");
    const later = signal(3, "second eligible stage");
    const busy = signal(4, "busy stage");
    const busyBytes = ` ${json(busy)}\r\n`;
    await mkdir(dirname(ledger.file), { recursive: true });
    await writeFile(firstStage, json(anchor));
    await writeFile(secondStage, `${line(anchor)}${json(later)}`);
    await writeFile(busyStage, busyBytes);
    await expect(ledger.read()).resolves.toStrictEqual({
      events: [anchor, later, busy],
      skipped: 0,
    });
    await ledger.writeRaw(json(next));
    await expect(ledger.read()).resolves.toStrictEqual({
      events: [anchor, later, busy, next],
      skipped: 0,
    });
    await expect(compact(ledger.file)).resolves.toStrictEqual(result(3, 1));
    await expect(namesAt(ledger.file)).resolves.toStrictEqual([
      "ledger.jsonl",
      basename(busyStage),
      "ledger.jsonl.compacted",
    ]);
    await expect(ledger.readRaw()).resolves.toBe(`${line(next)}${line(anchor)}${line(later)}`);
    await expect(readFile(busyStage, "utf8")).resolves.toBe(busyBytes);
    await expect(ledger.read()).resolves.toStrictEqual({
      events: [busy, next, anchor, later],
      skipped: 0,
    });
  });

  test.each(failures)(
    "keeps original rows recoverable and leaves the stamp unchanged after $name fails",
    async ({ rule, message, stage, skipped, removed }) => {
      const ledger = await createLedger();
      await ledger.writeRows([anchor]);
      const stamp = `${ledger.file}.compacted`;
      await writeFile(stamp, "prior stamp");
      const previous = now - 2 * day;
      await utimes(stamp, new Date(previous), new Date(previous));
      const fault = ledgerFaults(ledger.file, [rule]);
      await expect(compact(ledger.file)).rejects.toThrow(message);
      fault.restore();
      const files = await readdir(dirname(ledger.file));
      const stages = files.filter((name) => name.startsWith("ledger.jsonl.compact-"));
      expect(stages).toHaveLength(Number(stage));
      const [claimed = basename(ledger.file)] = stages;
      await expect(readFile(`${dirname(ledger.file)}/${claimed}`, "utf8")).resolves.toBe(
        line(anchor),
      );
      await expect(mtime(stamp)).resolves.toBe(previous);
      await expect(readFile(stamp, "utf8")).resolves.toBe("prior stamp");
      await expect(ledger.read()).resolves.toStrictEqual({ events: [anchor], skipped });
      await expect(compactLedger(ledger.file, new Date(now + day))).resolves.toStrictEqual(
        result(1, removed),
      );
      await expect(ledger.readRaw()).resolves.toBe(line(anchor));
      await expect(namesAt(ledger.file)).resolves.toStrictEqual(cleanNames);
    },
  );

  test("rejects failed stage unlink without stamping success and reads the durable duplicate only once", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([anchor]);
    await assertCleanupFailure(ledger.file, "unlink");
    await expect(stat(`${ledger.file}.compacted`)).rejects.toMatchObject({ code: "ENOENT" });
    const names = await namesAt(ledger.file);
    expect(names).toStrictEqual([
      "ledger.jsonl",
      expect.stringMatching(/^ledger\.jsonl\.compact-/u),
    ]);
    await expect(readFile(`${dirname(ledger.file)}/${names[1]}`, "utf8")).resolves.toBe(
      line(anchor),
    );
    await expect(ledger.readRaw()).resolves.toBe(line(anchor));
    await expect(ledger.read()).resolves.toStrictEqual({ events: [anchor], skipped: 0 });
    await expect(compactLedger(ledger.file, new Date(now + day))).resolves.toStrictEqual(
      result(1, 1),
    );
    await expect(namesAt(ledger.file)).resolves.toStrictEqual(cleanNames);
  });

  test("keeps synced live bytes usable if setting the success stamp time fails", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([anchor]);
    await assertCleanupFailure(ledger.file, "utimes");
    await expect(namesAt(ledger.file)).resolves.toStrictEqual(cleanNames);
    await expect(ledger.readRaw()).resolves.toBe(line(anchor));
    await expect(ledger.read()).resolves.toStrictEqual({ events: [anchor], skipped: 0 });
  });

  test("keeps synced live rows usable if the stamp path is blocked after stage cleanup", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([anchor]);
    const stamp = `${ledger.file}.compacted`;
    await mkdir(stamp);
    await expect(compact(ledger.file)).rejects.toMatchObject({ code: "EISDIR" });
    await expect(namesAt(ledger.file)).resolves.toStrictEqual(cleanNames);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [anchor], skipped: 0 });
    await rm(stamp, { recursive: true });
    await expect(compactLedger(ledger.file, new Date(now))).resolves.toStrictEqual(result(1));
    await expect(ledger.readRaw()).resolves.toBe(line(anchor));
  });

  test("leaves busy stages at nine and ten minutes and reclaims by filename strictly after ten", async () => {
    const ledger = await createLedger();
    const live = signal(2, "live");
    const stage = `${ledger.file}.compact-${String(now - 9 * 60_000).padStart(15, "0")}-abcdef012345`;
    await ledger.writeRows([live]);
    await writeFile(stage, line(anchor));
    await expect(compact(ledger.file)).resolves.toStrictEqual(result(1));
    await expect(compactLedger(ledger.file, new Date(now + 60_000), true)).resolves.toStrictEqual(
      result(1),
    );
    await expect(ledger.readRaw()).resolves.toBe(line(live));
    await expect(readFile(stage, "utf8")).resolves.toBe(line(anchor));
    await expect(ledger.read()).resolves.toStrictEqual({ events: [anchor, live], skipped: 0 });
    await expect(compactLedger(ledger.file, new Date(now + 60_001), true)).resolves.toStrictEqual(
      result(2),
    );
    await expect(ledger.readRaw()).resolves.toBe(`${line(live)}${line(anchor)}`);
    await expect(namesAt(ledger.file)).resolves.toStrictEqual(cleanNames);
  });

  test("compacts an uninitialized ledger without creating phantom paths or records", async () => {
    const ledger = await createLedger();
    await expect(compactLedger(ledger.file, new Date(now))).resolves.toStrictEqual(result(0));
    await expect(ledger.read()).resolves.toStrictEqual({ events: [], skipped: 0 });
    await expect(readdir(ledger.dir)).resolves.toStrictEqual([]);
  });

  test("removes a ledger that holds only unreadable text without writing an empty one", async () => {
    const ledger = await createLedger();
    await ledger.writeRaw("{\n");
    await expect(compact(ledger.file)).resolves.toStrictEqual(result(0, 1));
    await expect(readdir(dirname(ledger.file))).resolves.toStrictEqual(["ledger.jsonl.compacted"]);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [], skipped: 0 });
  });
});
