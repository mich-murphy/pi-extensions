import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runCli } from "../commands.ts";
import { compactLedger } from "../compact.ts";
import { registerFeedback } from "../feedback.ts";
import { groupId } from "../fingerprint.ts";
import { ledgerPath, readLedger } from "../ledger.ts";
import type { LedgerEvent, LedgerRead } from "../ledger.ts";
import { fakeClock, legacyTriage, signal } from "./events.ts";
import { fakePi } from "./fake-pi.ts";

const PACKAGES = "/repo/packages";
const SHOWN = "<dim>feedback </dim><accent>●</accent>";
const READY: ReadonlyArray<LedgerEvent> = [
  signal({ n: 1, session: "a" }),
  signal({ n: 2, session: "b" }),
];

const decodeQueue = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ id: Schema.String, ready: Schema.Boolean })),
);

function signalPair(n: number, fingerprint: string) {
  return [
    signal({ n, session: "a", fingerprint }),
    signal({ n: n + 1, session: "b", fingerprint }),
  ];
}

type Pending = {
  readonly resolve: (read: LedgerRead) => void;
  readonly reject: (error: Error) => void;
};

const inflight: Array<Promise<unknown>> = [];

async function settle(): Promise<void> {
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  await Promise.allSettled(inflight.splice(0));
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
}

describe("footer status", () => {
  let root: string;
  let ledger: string;
  let reads: number;

  const writeLedger = async (events: ReadonlyArray<LedgerEvent>): Promise<void> => {
    await mkdir(dirname(ledger), { recursive: true });
    await writeFile(ledger, events.map((event) => `${JSON.stringify(event)}\n`).join(""));
  };

  const queue = async (...args: Array<string>) => {
    let stdout = "";
    let stderr = "";
    await expect(
      runCli(["queue", "--json", ...args], {
        ledger,
        out: (text) => {
          stdout += text;
        },
        err: (text) => {
          stderr += text;
        },
      }),
    ).resolves.toBe(0);
    expect(stderr).toBe("");
    return decodeQueue(JSON.parse(stdout));
  };

  const registered = (read?: (file: string) => Promise<LedgerRead>) => {
    const pi = fakePi(PACKAGES, root);
    registerFeedback(pi.pi, {
      ledger,
      packagesDir: PACKAGES,
      ownPackages: ["pi-claude", "pi-feedback"],
      agentDir: root,
      home: root,
      piVersion: "1.10.0",
      clock: fakeClock(100),
      read:
        read ??
        (async (file) => {
          reads += 1;
          const reading = readLedger(file);
          inflight.push(reading);

          return reading;
        }),
    });

    return pi;
  };

  const controlled = () => {
    const pending: Array<Pending> = [];
    const pi = registered(
      async () =>
        new Promise<LedgerRead>((resolve, reject) => {
          pending.push({ resolve, reject });
        }),
    );

    return { pi, pending };
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-feedback-footer-"));
    ledger = ledgerPath(root);
    reads = 0;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("shows nothing when no group is ready", async () => {
    await writeLedger([signal({ n: 1, session: "a" })]);
    const pi = registered();
    pi.start("startup");
    await settle();
    expect(reads).toBe(1);
    expect(pi.status("feedback")).toBeUndefined();
  });

  test("reads old triage rows, preserves them in compaction, and suppresses only recorded and pr-opened groups", async () => {
    const recorded = groupId("pi-claude", "read: recorded");
    const opened = groupId("pi-claude", "read: opened");
    const dryRun = groupId("pi-claude", "read: dry run");
    const suppressed = [
      ...signalPair(1, "read: recorded"),
      ...signalPair(3, "read: opened"),
      {
        ...legacyTriage(7, recorded),
        verdict: { decision: "needs-human", question: "What was the input?" },
      },
      {
        ...legacyTriage(8, opened),
        outcome: "pr-opened",
        verdict: { decision: "fix", layer: "test", summary: "Add a test", files: ["test.ts"] },
        pr: "https://example.invalid/pull/1",
      },
    ] as const satisfies ReadonlyArray<LedgerEvent>;
    await writeLedger(suppressed);
    const pi = registered();
    pi.start("startup");
    await settle();
    expect(pi.status("feedback")).toBeUndefined();

    const rows = [
      ...signalPair(5, "read: dry run"),
      ...suppressed,
      { ...legacyTriage(9, dryRun), outcome: "dry-run" },
    ] as const satisfies ReadonlyArray<LedgerEvent>;
    await writeLedger(rows);
    await expect(readLedger(ledger)).resolves.toStrictEqual({ events: rows, skipped: 0 });
    const checkQueue = async () => {
      await expect(queue()).resolves.toStrictEqual([{ id: dryRun, ready: true }]);
      const all = await queue("--all");
      expect(new Map(all.map(({ id, ready }) => [id, ready]))).toStrictEqual(
        new Map([
          [dryRun, true],
          [recorded, false],
          [opened, false],
        ]),
      );
      expect(all).toHaveLength(3);
    };
    await checkQueue();
    const before = await readFile(ledger, "utf8");
    await expect(compactLedger(ledger, new Date("2026-12-01"), true)).resolves.toMatchObject({
      kept: rows.length,
      removed: 0,
      shortened: 0,
    });
    await expect(readFile(ledger, "utf8")).resolves.toBe(before);
    await checkQueue();
    pi.compacted();
    await settle();
    expect(pi.status("feedback")).toBe(SHOWN);
  });

  test("clears at once when recording goes off and comes back when it goes on", async () => {
    await writeLedger(READY);
    const pi = registered();
    pi.start("startup");
    await settle();
    expect(pi.status("feedback")).toBe(SHOWN);
    await pi.command("off");
    expect(pi.status("feedback")).toBeUndefined();
    await settle();
    expect(pi.status("feedback")).toBeUndefined();
    await pi.command("on");
    await settle();
    expect(pi.status("feedback")).toBe(SHOWN);
  });

  test("starts hidden in a session saved with recording off", async () => {
    await writeLedger(READY);
    const pi = registered();
    pi.start("startup");
    await pi.command("off");
    pi.start("reload");
    await settle();
    expect(pi.status("feedback")).toBeUndefined();
  });

  test("never touches the footer without UI", async () => {
    await writeLedger(READY);
    const pi = registered();
    pi.withoutUi();
    pi.start("startup");
    await settle();
    await pi.command("off");
    await pi.command("on");
    await settle();
    expect(pi.statusCalls).toStrictEqual([]);
  });

  test("re-reads after compaction and a recorded report, not on each turn", async () => {
    await writeLedger([]);
    const pi = registered();
    pi.start("startup");
    await settle();
    expect(pi.status("feedback")).toBeUndefined();

    pi.runStart();
    await pi.runEnd();
    await settle();
    expect(reads).toBe(1);

    await writeLedger(READY);
    pi.compacted();
    await settle();
    expect(pi.status("feedback")).toBe(SHOWN);

    await writeLedger([]);
    pi.compacted();
    await settle();
    expect(pi.status("feedback")).toBeUndefined();

    await writeLedger(READY);
    await pi.command("the read kept failing");
    await settle();
    expect(pi.status("feedback")).toBe(SHOWN);
    expect(reads).toBe(4);
  });

  test("a stale evaluation doesn't overwrite a newer one", async () => {
    const { pi, pending } = controlled();
    pi.start("startup");
    await settle();
    pi.compacted();
    await settle();
    const [older, newer] = pending;
    newer?.resolve({ events: READY, skipped: 0 });
    await settle();
    older?.resolve({ events: [], skipped: 0 });
    await settle();
    expect(pi.status("feedback")).toBe(SHOWN);
  });

  test("makes no UI call after session_shutdown", async () => {
    const { pi, pending } = controlled();
    pi.start("startup");
    await settle();
    await pi.shutdown();
    const before = pi.statusCalls.length;
    pending[0]?.resolve({ events: READY, skipped: 0 });
    await settle();
    pi.compacted();
    await settle();
    pending[1]?.resolve({ events: READY, skipped: 0 });
    await settle();
    expect(pi.statusCalls).toHaveLength(before);
  });

  test("a failed read leaves the status cleared and shows in the /feedback message", async () => {
    const { pi, pending } = controlled();
    pi.start("startup");
    await settle();
    pending[0]?.reject(new Error("EACCES: permission denied"));
    await settle();
    expect(pi.status("feedback")).toBeUndefined();
    await pi.command("off");
    expect(pi.notifications.at(-1)?.message).toContain(
      "Reading it for the footer failed: EACCES: permission denied.",
    );
  });
});
