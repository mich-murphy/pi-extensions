import { readFile, readdir } from "node:fs/promises";
import { basename, dirname } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { compactLedger } from "../compact.ts";
import { createLedger, signal } from "./support/index.ts";
import { sandbox } from "./support/process.native.ts";

const worker = fileURLToPath(new URL("./support/ledger-worker.native.ts", import.meta.url));
const anchor = signal(1, "existing");
const error = `two lines\n${"界".repeat(1750)}\nend`;
const torn = '{"type":"signal","error":"';
const compare = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);

function expectedWorkerRow(n: number) {
  return {
    type: "signal",
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    at: `2026-11-25T00:00:00.${String(n).padStart(3, "0")}Z`,
    owner: "pi-claude",
    session: `worker-${n}`,
    fingerprint: "read: ENOENT",
    tool: "read",
    error,
  };
}

const expectedAnchor = {
  type: "signal",
  id: "00000000-0000-4000-8000-000000000001",
  at: "2026-11-25T00:00:00.001Z",
  owner: "pi-claude",
  session: "existing",
  fingerprint: "read: ENOENT",
  tool: "read",
  error: "ENOENT: no such file",
};

describe.skipIf(process.platform === "win32")("feedback storage across processes", () => {
  test("four independent writers preserve all full rows after clean and torn tails", async () => {
    const clean = await createLedger();
    const damaged = await createLedger();
    const box = await sandbox();
    const prefix = `${JSON.stringify(anchor)}\n`;
    await clean.writeRaw(prefix);
    await damaged.writeRaw(prefix + torn);
    const writers = await Promise.all(
      [10, 26, 42, 58].map(async (start) =>
        box.run(
          `writer-${start}`,
          process.execPath,
          [worker, "write", String(start), clean.file, damaged.file],
          { ipc: true },
        ),
      ),
    );
    for (const phase of [0, 1]) {
      await Promise.all(writers.map(async (writer) => writer.wait(`ready-${phase}`)));
      for (const { child } of writers) {
        child.send("go");
      }
    }
    await expect(
      Promise.all(writers.map(async (writer) => writer.result())),
    ).resolves.toStrictEqual(
      Array.from({ length: 4 }, () => ({ exit: [0, null], stdout: "", stderr: "" })),
    );
    const expected = [
      expectedAnchor,
      ...Array.from({ length: 64 }, (_, i) => expectedWorkerRow(10 + i)),
    ];
    for (const { ledger, seed, nonempty, maxLines, skipped } of [
      { ledger: clean, seed: prefix, nonempty: 65, maxLines: 66, skipped: 0 },
      { ledger: damaged, seed: prefix + torn, nonempty: 66, maxLines: 70, skipped: 1 },
    ]) {
      const raw = await ledger.readRaw();
      expect(raw.startsWith(seed)).toBe(true);
      expect(raw.endsWith("\n")).toBe(true);
      const physical = raw.split("\n");
      expect(physical.filter(Boolean)).toHaveLength(nonempty);
      expect(physical.length).toBeLessThanOrEqual(maxLines);
      const read = await ledger.read();
      expect(read.skipped).toBe(skipped);
      expect(read.events.toSorted(compare)).toStrictEqual(expected);
    }
  });

  test("a compactor killed halfway through writeback leaves all rows recoverable the next day", async () => {
    const ledger = await createLedger();
    const box = await sandbox();
    await ledger.writeRows([signal(1, "s1"), signal(2, "s2"), signal(3, "s3")]);
    const original = await readFile(ledger.file);
    const compactor = await box.run("compactor", process.execPath, [worker, "crash", ledger.file], {
      ipc: true,
    });
    await compactor.wait("half-landed");
    expect(compactor.child.kill("SIGKILL")).toBe(true);
    await expect(compactor.result()).resolves.toStrictEqual({
      exit: [null, "SIGKILL"],
      stdout: "",
      stderr: "",
    });
    const dir = dirname(ledger.file);
    const name = basename(ledger.file);
    const files = await readdir(dir);
    expect(files.toSorted()).toStrictEqual([
      name,
      expect.stringMatching(/^ledger\.jsonl\.compact-/u),
    ]);
    await expect(readFile(ledger.file)).resolves.toStrictEqual(
      original.subarray(0, Math.floor(original.length / 2)),
    );
    const expected = [1, 2, 3].map((n) => ({
      ...expectedAnchor,
      id: `00000000-0000-4000-8000-00000000000${n}`,
      at: `2026-11-25T00:00:00.00${n}Z`,
      session: `s${n}`,
    }));
    await expect(ledger.read()).resolves.toStrictEqual({ events: expected, skipped: 1 });
    await expect(
      compactLedger(ledger.file, new Date("2027-01-02T00:00:00.000Z")),
    ).resolves.toStrictEqual({
      status: "compacted",
      kept: 3,
      removed: 2,
      shortened: 0,
    });
    await expect(ledger.read()).resolves.toStrictEqual({ events: expected, skipped: 0 });
    await expect(readFile(ledger.file)).resolves.toStrictEqual(original);
    const reclaimed = await readdir(dir);
    expect(reclaimed.toSorted()).toStrictEqual([name, `${name}.compacted`]);
  });
});
