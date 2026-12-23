import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ledgerPath } from "../ledger.ts";
import { withTriageLock } from "../triage-lock.ts";

const STARTED = "2026-11-25T00:00:00.000Z";

function holder(pid: number | undefined, host = hostname()): string {
  return `${JSON.stringify({ pid, host, startedAt: STARTED, command: "run" })}\n`;
}

async function aged(path: string, minutes: number): Promise<void> {
  const at = new Date(Date.now() - minutes * 60_000);
  await utimes(path, at, at);
}

async function takeOver(ledger: string): Promise<string> {
  let said = "";
  const ran = await withTriageLock(
    ledger,
    "run",
    (text) => {
      said += text;
    },
    async () => "ran",
  );

  return `${ran}: ${said}`;
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error && "_tag" in error
      ? `${String(error._tag)}: ${error.message}`
      : "";
  }

  return "resolved";
}

describe("triage lock", () => {
  let root: string;
  let ledger: string;
  let lock: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pi-feedback-lock-"));
    ledger = ledgerPath(join(root, "agent"));
    lock = join(dirname(ledger), "triage.lock");
    await mkdir(dirname(ledger), { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("two takers of a dead process's lock: one wins, the other is refused", async () => {
    await writeFile(lock, holder(spawnSync("true").pid));
    const order: Array<string> = [];
    const body = (name: string) => async () => {
      order.push(`${name} in`);
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
      order.push(`${name} out`);

      return name;
    };

    const results = await Promise.all([
      refusal(withTriageLock(ledger, "run", () => undefined, body("a"))),
      refusal(withTriageLock(ledger, "sync", () => undefined, body("b"))),
    ]);

    expect(results.filter((result) => result === "resolved")).toHaveLength(1);
    expect(results.filter((result) => result.startsWith("TriageBusy: "))).toHaveLength(1);
    expect(order).toHaveLength(2);
    await expect(readdir(dirname(ledger))).resolves.toStrictEqual([]);
  });

  test("a lock held on another host is refused and left in place", async () => {
    await writeFile(lock, holder(1, "elsewhere.invalid"));

    await expect(
      refusal(
        withTriageLock(
          ledger,
          "run",
          () => undefined,
          async () => "ran",
        ),
      ),
    ).resolves.toMatch(/^TriageBusy: .*holds the triage lock on elsewhere\.invalid \(pid 1,/u);
    await expect(readFile(lock, "utf8")).resolves.toBe(holder(1, "elsewhere.invalid"));
  });

  test("a lock that can't be read is refused and left in place", async () => {
    await writeFile(lock, "{");

    await expect(
      refusal(
        withTriageLock(
          ledger,
          "sync",
          () => undefined,
          async () => "ran",
        ),
      ),
    ).resolves.toMatch(/^TriageBusy: The triage lock .* can't be read\./u);
    await expect(readFile(lock, "utf8")).resolves.toBe("{");
  });

  test("a lock whose pid now names another live process is taken over once it stops being refreshed", async () => {
    await writeFile(lock, holder(process.pid));
    await aged(lock, 10);

    await expect(takeOver(ledger)).resolves.toBe(
      `ran: Took over the triage lock from pi-feedback triage, pid ${String(process.pid)}, started ${STARTED}, whose lock wasn't refreshed for 2 minutes.\n`,
    );
    await expect(readdir(dirname(ledger))).resolves.toStrictEqual([]);
  });

  test("a lock from another host is taken over once it stops being refreshed", async () => {
    await writeFile(lock, holder(1, "elsewhere.invalid"));
    await aged(lock, 10);

    await expect(takeOver(ledger)).resolves.toMatch(
      /^ran: Took over the triage lock from pi-feedback triage, pid 1, started .*, whose lock wasn't refreshed for 2 minutes\.\n$/u,
    );
    await expect(readdir(dirname(ledger))).resolves.toStrictEqual([]);
  });

  test("an unreadable lock is taken over once it stops changing", async () => {
    await writeFile(lock, "{");
    await aged(lock, 10);

    await expect(takeOver(ledger)).resolves.toMatch(
      /^ran: Took over an unreadable triage lock unchanged for 2 minutes\.\n$/u,
    );
    await expect(readdir(dirname(ledger))).resolves.toStrictEqual([]);
  });

  test("a claim left by a taker that crashed is cleared and the dead holder's lock taken over", async () => {
    const dead = spawnSync("true").pid;
    await writeFile(lock, holder(dead));
    const claim = `${lock}.${String(dead)}-${String(Date.parse(STARTED))}.takeover`;
    await writeFile(claim, "1\n");
    await aged(claim, 5);

    await expect(takeOver(ledger)).resolves.toMatch(/, which has ended\.\n$/u);
    await expect(readdir(dirname(ledger))).resolves.toStrictEqual([]);
  });

  test("a live holder that keeps refreshing its lock is never taken over", async () => {
    const start = Math.floor(Date.now() / 1000) * 1000;
    vi.useFakeTimers({ now: start, toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      const held = Promise.withResolvers<undefined>();
      const entered = Promise.withResolvers<undefined>();
      const first = withTriageLock(
        ledger,
        "run",
        () => undefined,
        async () => {
          entered.resolve(undefined);
          await held.promise;

          return "first";
        },
      );
      await entered.promise;
      for (let elapsed = 30_000; elapsed <= 10 * 60_000; elapsed += 30_000) {
        const refreshAt = start + elapsed;
        await vi.advanceTimersByTimeAsync(refreshAt - Date.now());
        await vi.waitFor(
          async () => {
            const { mtimeMs } = await stat(lock);
            expect(mtimeMs).toBeGreaterThanOrEqual(refreshAt);
            expect(Date.now() - mtimeMs).toBeLessThan(60_000);
          },
          { interval: 1 },
        );
      }

      await expect(
        refusal(
          withTriageLock(
            ledger,
            "sync",
            () => undefined,
            async () => "second",
          ),
        ),
      ).resolves.toMatch(/^TriageBusy: Another triage command is running/u);
      held.resolve(undefined);
      await expect(first).resolves.toBe("first");
      await expect(readdir(dirname(ledger))).resolves.toStrictEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a same-clock takeover retires the old owner even after the successor exits", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    try {
      const notices = vi.fn<(text: string) => void>();
      await withTriageLock(ledger, "sync", notices, async (checkFirst) => {
        await checkFirst();
        await aged(lock, 10);

        await withTriageLock(ledger, "sync", notices, async (checkNext) => {
          await expect(checkFirst()).rejects.toThrow(/no longer owns/u);
          await checkNext();
        });
        await expect(checkFirst()).rejects.toThrow(/no longer owns/u);
      });
      expect(notices).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Took over"));
      await expect(readdir(dirname(ledger))).resolves.toStrictEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("the next heartbeat tells a displaced run that it lost the lock", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await withTriageLock(
        ledger,
        "run",
        () => undefined,
        async (_requireOwner, lost) => {
          await vi.advanceTimersByTimeAsync(30_000);
          expect(lost.aborted).toBe(false);
          await writeFile(lock, "replacement");
          await vi.advanceTimersByTimeAsync(30_000);
          await vi.waitFor(() => {
            expect(lost.reason).toMatchObject({ _tag: "TriageBusy" });
          });
        },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test("a lock replaced after its holder was seen dead is left in place", async () => {
    await writeFile(lock, holder(1));
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      writeFileSync(lock, holder(2, "elsewhere.invalid"));
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    });

    try {
      await expect(
        refusal(
          withTriageLock(
            ledger,
            "run",
            () => undefined,
            async () => "ran",
          ),
        ),
      ).resolves.toMatch(/^TriageBusy: .*holds the triage lock on elsewhere\.invalid \(pid 2,/u);
      expect(kill).toHaveBeenCalledOnce();
      await expect(readFile(lock, "utf8")).resolves.toBe(holder(2, "elsewhere.invalid"));
    } finally {
      kill.mockRestore();
    }
  });

  test("the lock is released when the body throws", async () => {
    await expect(
      withTriageLock(
        ledger,
        "run",
        () => undefined,
        async () => {
          throw new Error("boom");
        },
      ),
    ).rejects.toThrow("boom");
    await expect(readdir(dirname(ledger))).resolves.toStrictEqual([]);
  });
});
