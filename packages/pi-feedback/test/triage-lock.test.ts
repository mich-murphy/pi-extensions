import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ledgerPath } from "../ledger.ts";
import { withTriageLock } from "../triage-lock.ts";

function holder(pid: number | undefined, host = hostname()): string {
  return `${JSON.stringify({ pid, host, startedAt: "2026-11-25T00:00:00.000Z", command: "run" })}\n`;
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
