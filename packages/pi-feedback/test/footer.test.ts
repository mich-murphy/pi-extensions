import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { registerFeedback } from "../feedback.ts";
import { ledgerPath, readLedger } from "../ledger.ts";
import type { LedgerEvent, LedgerRead } from "../ledger.ts";
import { fakeClock, signal } from "./events.ts";
import { fakePi } from "./fake-pi.ts";

const PACKAGES = "/repo/packages";
const SHOWN = "<dim>feedback </dim><accent>●</accent>";
const READY: ReadonlyArray<LedgerEvent> = [
  signal({ n: 1, session: "a" }),
  signal({ n: 2, session: "b" }),
];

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
      triage: async () => ({ code: 0, text: "triaged" }),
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

  test("shows `feedback ●` at session start when a ready group exists", async () => {
    await writeLedger(READY);
    const pi = registered();
    pi.start("startup");
    await settle();
    expect(pi.status("feedback")).toBe(SHOWN);
  });

  test("shows nothing when no group is ready", async () => {
    await writeLedger([signal({ n: 1, session: "a" })]);
    const pi = registered();
    pi.start("startup");
    await settle();
    expect(reads).toBe(1);
    expect(pi.status("feedback")).toBeUndefined();
  });

  test("clears at once when recording goes off and comes back when it goes on", async () => {
    await writeLedger(READY);
    const pi = registered();
    pi.start("startup");
    await settle();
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

  test("re-reads after compaction, triage and a recorded report, not on each turn", async () => {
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
    await pi.command("triage");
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
    pi.compacted();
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
