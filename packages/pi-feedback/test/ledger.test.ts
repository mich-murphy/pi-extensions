import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import fsPromises, {
  appendFile,
  link,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { appendEvent, ledgerPath, parseLedger, readLedger } from "../ledger.ts";
import type { EventDraft } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { fakeClock, signal } from "./events.ts";
import { moveOnNextWrite, shortenWrites } from "./property-fixture.ts";

function isHandlePrototype(prototype: unknown): prototype is Pick<FileHandle, "stat" | "chmod"> {
  return (
    typeof prototype === "object" &&
    prototype !== null &&
    "stat" in prototype &&
    typeof prototype.stat === "function" &&
    "chmod" in prototype &&
    typeof prototype.chmod === "function"
  );
}

async function finishWritesOnChmod(file: string, pending: Array<string | Buffer>) {
  const handle = await open(file, "r");
  const prototype = Reflect.getPrototypeOf(handle);
  await handle.close();

  if (!isHandlePrototype(prototype)) {
    throw new Error("Expected FileHandle.stat and chmod on the handle prototype.");
  }

  const sampled = vi.spyOn(prototype, "stat");
  const chmod = prototype.chmod;
  const barrier = vi.spyOn(prototype, "chmod").mockImplementation(async function (
    this: FileHandle,
    mode,
  ) {
    const bytes = sampled.mock.calls.length > 0 ? pending.shift() : undefined;
    if (bytes !== undefined) {
      await appendFile(file, bytes);
    }
    await chmod.call(this, mode);
  });

  return () => {
    barrier.mockRestore();
    sampled.mockRestore();
  };
}

type DirReader = { readdir: (path: string) => Promise<Array<string>> };

function isDirReader(value: unknown): value is DirReader {
  return (
    typeof value === "object" &&
    value !== null &&
    "readdir" in value &&
    typeof value.readdir === "function"
  );
}

function moveAndRestoreOnListings(file: string, staged: string): () => void {
  const target: unknown = fsPromises;

  if (!isDirReader(target)) {
    throw new Error("Expected readdir on node:fs/promises.");
  }

  const { readdir } = target;
  let listings = 0;
  const spy = vi.spyOn(target, "readdir").mockImplementation(async (path: string) => {
    listings += 1;

    if (listings === 2) {
      await link(staged, file);
      await unlink(staged);
    }

    const names = await readdir(path);

    if (listings === 1) {
      await rename(file, staged);
    }

    return names;
  });
  syncBuiltinESMExports();

  return () => {
    spy.mockRestore();
    syncBuiltinESMExports();
  };
}

const CLASSIFIER_LEDGER = fileURLToPath(
  new URL("fixtures/classifier-ledger.jsonl", import.meta.url),
);

const draft: EventDraft = {
  type: "signal",
  session: "session-a",
  owner: "pi-claude",
  fingerprint: "read: ENOENT",
  tool: "read",
  error: "ENOENT: no such file",
};

describe("ledger", () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-feedback-ledger-"));
    file = ledgerPath(root);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("lives under the agent directory", () => {
    expect(ledgerPath("/agent")).toBe("/agent/harness-feedback/ledger.jsonl");
  });

  test("keeps the ledger private", async () => {
    await appendEvent(file, draft, fakeClock());
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
  });

  test("accepts optional lineage IDs but not paths in the lineage field", () => {
    const legacy = signal({ n: 1, session: "s" });
    const known = { ...signal({ n: 2, session: "child" }), parentOrSelf: "parent_id" };
    const path = { ...legacy, parentOrSelf: "/private/sessions/session.jsonl" };
    const text = [legacy, known, path].map((event) => JSON.stringify(event)).join("\n");

    expect(parseLedger(text)).toStrictEqual({ events: [legacy, known], skipped: 1 });
  });

  test("skips retired classifier events, and the queue groups the records alone", async () => {
    const { events, skipped } = await readLedger(CLASSIFIER_LEDGER);
    expect(skipped).toBe(3);
    expect(events.map((event) => event.type)).toStrictEqual([
      "signal",
      "signal",
      "signal",
      "report",
    ]);
    expect(
      deriveGroups(events).map((group) => [group.owner, group.fingerprint, group.excluded]),
    ).toStrictEqual([
      ["unattributed", "the search tool/tool_error", 0],
      ["pi-claude", "read: other", 0],
      ["pi-claude", "read: ENOENT", 0],
      ["pi-external-web", "webfetch: Request failed (<n> Not Found).", 1],
    ]);
  });

  test("keeps bash status when the old cutoff bisected an astral character", async () => {
    const status = "Command exited with code 1";
    const error = `${"x".repeat(1998)}🌱\ud800\n\n${status}`;
    await appendEvent(file, { ...draft, tool: "bash", error }, fakeClock());
    const { events } = await readLedger(file);
    expect(events[0]).toMatchObject({
      error: `${"x".repeat(1679)}…${"x".repeat(289)}🌱�\n\n${status}`,
    });
  });

  test("keeps line and paragraph separators inside strings", async () => {
    await appendEvent(file, { ...draft, error: "a b c" }, fakeClock());
    const { events } = await readLedger(file);
    expect(events[0]).toMatchObject({ error: "a b c" });
  });

  test("preserves a complete legacy row without a final newline when appending", async () => {
    const first = await appendEvent(file, draft, fakeClock());
    const raw = await readFile(file, "utf8");
    const prefix = raw.slice(0, -1);
    writeFileSync(file, prefix);

    const second = await appendEvent(file, { ...draft, error: "new" }, fakeClock(2));

    await expect(readFile(file, "utf8")).resolves.toBe(`${prefix}\n${JSON.stringify(second)}\n`);
    await expect(readLedger(file)).resolves.toStrictEqual({ events: [first, second], skipped: 0 });
  });

  test("does not add a blank line when the sampled EOF was inside a concurrent append", async () => {
    const first = await appendEvent(file, draft, fakeClock());
    const prefix = await readFile(file, "utf8");
    const concurrent = signal({ n: 2, session: "concurrent", error: "界".repeat(1750) });
    const row = Buffer.from(`${JSON.stringify(concurrent)}\n`);
    const pageEnd = 4096 - Buffer.byteLength(prefix);
    await appendFile(file, row.subarray(0, pageEnd));

    const restore = await finishWritesOnChmod(file, [row.subarray(pageEnd)]);
    try {
      const last = await appendEvent(file, { ...draft, session: "last" }, fakeClock(3));
      await expect(readLedger(file)).resolves.toStrictEqual({
        events: [first, concurrent, last],
        skipped: 0,
      });
      const raw = await readFile(file, "utf8");
      expect(raw.split("\n")).toHaveLength(4);
      expect(raw).toBe(`${prefix}${row.toString()}${JSON.stringify(last)}\n`);
    } finally {
      restore();
    }
  });

  test("bounds tail checks when an unfinished row keeps growing", async () => {
    const first = await appendEvent(file, draft, fakeClock());
    const prefix = await readFile(file, "utf8");
    await appendFile(file, "{");
    const growthLimit = 20;
    const restore = await finishWritesOnChmod(
      file,
      Array.from({ length: growthLimit }, () => "x"),
    );
    try {
      const last = await appendEvent(file, draft, fakeClock(2));
      const raw = await readFile(file, "utf8");
      const fragment = raw.slice(prefix.length).split("\n")[0];
      expect(fragment).toMatch(/^\{xx+$/u);
      expect(fragment?.length).toBeLessThan(growthLimit);
      expect(raw).toBe(`${prefix}${fragment}\n${JSON.stringify(last)}\n`);
      await expect(readLedger(file)).resolves.toStrictEqual({ events: [first, last], skipped: 1 });
    } finally {
      restore();
    }
  });

  test("reads every row when the live file moves away and the same inode is back at its path before the read ends", async () => {
    const row = await appendEvent(file, draft, fakeClock());
    const restore = moveAndRestoreOnListings(file, `${file}.compact-000000000000001-abcdef012345`);

    try {
      await expect(readLedger(file)).resolves.toStrictEqual({ events: [row], skipped: 0 });
    } finally {
      restore();
    }
  });

  test("writes the row again when the ledger moves away during the write", async () => {
    await appendEvent(file, draft, fakeClock());
    const restore = await moveOnNextWrite(file, join(root, "taken"));

    try {
      const row = await appendEvent(file, draft, fakeClock(2));
      await expect(readLedger(file)).resolves.toStrictEqual({ events: [row], skipped: 0 });
    } finally {
      restore();
    }
  });

  test("reports a write that only partly landed", async () => {
    const restore = await shortenWrites();

    try {
      await expect(appendEvent(file, draft, fakeClock())).rejects.toThrow(/only part of a write/u);
    } finally {
      restore();
    }
  });

  test.each([
    { part: "ledger", locate: (path: string) => path, mode: 0o000 },
    { part: "ledger folder", locate: dirname, mode: 0o300 },
  ])("reports an unreadable $part instead of reading it as empty", async ({ locate, mode }) => {
    await appendEvent(file, draft, fakeClock());
    chmodSync(locate(file), mode);

    try {
      await expect(readLedger(file)).rejects.toThrow(/EACCES/u);
    } finally {
      chmodSync(locate(file), 0o700);
    }
  });

  test("reports an unreadable staged file instead of leaving out its rows", async () => {
    await appendEvent(file, draft, fakeClock());
    await mkdir(`${file}.compact-000000000000001-abcdef012345`);
    await expect(readLedger(file)).rejects.toThrow(/EISDIR/u);
  });

  test("reports other read failures", async () => {
    writeFileSync(join(root, "dir-marker"), "");
    await expect(readLedger(root)).rejects.toThrow(/EISDIR/u);
  });

  test("rejects triage usage with negative or non-finite cost", () => {
    const base = {
      type: "triage",
      id: "00000000-0000-4000-8000-000000000001",
      at: "2026-11-25T00:00:00.001Z",
      group: "0123456789ab",
      promptVersion: "0123456789abcdef",
      ledgerDigest: "0".repeat(64),
      model: "test-model",
      outcome: "recorded",
      extensions: [],
      trace: "trace-1",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: 0 },
    };
    const valid = JSON.stringify(base);
    const negative = JSON.stringify({ ...base, usage: { ...base.usage, cost: -0.01 } });
    const infinite = valid.replace('"cost":0', '"cost":1e400');

    expect(parseLedger([valid, negative, infinite].join("\n"))).toStrictEqual({
      events: [base],
      skipped: 2,
    });
  });

  test("settles on the first read attempt when the ledger file stays in place", async () => {
    const row = await appendEvent(file, draft, fakeClock());
    const spy = vi.spyOn(fsPromises, "open");
    syncBuiltinESMExports();

    try {
      await expect(readLedger(file)).resolves.toStrictEqual({ events: [row], skipped: 0 });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });
});
