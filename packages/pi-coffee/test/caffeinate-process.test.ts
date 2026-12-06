import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { assert, describe, expect, test, vi } from "vitest";
import { caffeinateSpawner } from "../caffeinate-process";
import type { CaffeinateNotice, CaffeinateProcess } from "../coffee-lifecycle";
import coffee from "../index";
import { commandLine, fromRepo, onAC, waitForHold, waitForRelease, withHost } from "./darwin-host";
import type { Host } from "./darwin-host";
import { fakePi } from "./fake-pi";

const KILL_GRACE_MS = 50;
const spawnNode = caffeinateSpawner(process.execPath, KILL_GRACE_MS);
const IDLE_FOREVER = "setInterval(() => {}, 1000)";
const POLL_UNTIL_TRUE_WITH_LOADED_MACHINE_HANG_GUARD = { timeout: 20_000 };
const OBSERVE_TEST_TIMEOUT_MS = 30_000;

async function ended(child: CaffeinateProcess): Promise<CaffeinateNotice> {
  return new Promise((resolve) => {
    child.onNotice(resolve);
  });
}

describe("caffeinate process adapter", () => {
  test("reports the exit of a child that stops by itself", async () => {
    const end = await ended(spawnNode(["-e", "process.exit(3)"]));

    expect(end).toStrictEqual({ _tag: "exited", code: 3, signal: null });
  });

  test("stops a running child with SIGTERM", async () => {
    const child = spawnNode(["-e", IDLE_FOREVER]);
    const end = ended(child);

    child.stop();

    await expect(end).resolves.toStrictEqual({ _tag: "exited", code: null, signal: "SIGTERM" });
    child.stop();
  });

  test(
    "escalates to SIGKILL when the child ignores SIGTERM",
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "coffee-"));
      const ready = join(directory, "ready");

      try {
        const child = spawnNode([
          "-e",
          `process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(process.argv[1], ""); ${IDLE_FOREVER}`,
          ready,
        ]);

        const end = ended(child);
        await vi.waitFor(() => {
          expect(existsSync(ready)).toBe(true);
        }, POLL_UNTIL_TRUE_WITH_LOADED_MACHINE_HANG_GUARD);

        child.stop();

        await expect(end).resolves.toStrictEqual({ _tag: "exited", code: null, signal: "SIGKILL" });
      } finally {
        rmSync(directory, { recursive: true });
      }
    },
    OBSERVE_TEST_TIMEOUT_MS,
  );

  test("reports a missing command as caffeinate being unavailable", async () => {
    const child = caffeinateSpawner("/nonexistent/caffeinate", KILL_GRACE_MS)([]);

    const end = await ended(child);

    assert(end._tag === "failed");
    expect(end.error._tag).toBe("CaffeinateProcessError");
    expect(end.error).toMatchObject({ operation: "start", code: "ENOENT" });
    expect(end.error.message).toBe(
      "/usr/bin/caffeinate was not found, so sleep prevention is unavailable.",
    );
    child.stop();
  });

  test("reports a synchronous spawn failure through the same channel", async () => {
    const child = spawnNode(["x".repeat(5_000_000)]);

    const end = await ended(child);

    assert(end._tag === "failed");
    expect(end.error).toMatchObject({ operation: "start", code: "E2BIG" });
    expect(end.error.message).toBe(
      "Could not start caffeinate (E2BIG). Sleep is allowed until the next agent run.",
    );
    child.stop();
  });

  test("propagates an invalid command as a defect", () => {
    expect(() => caffeinateSpawner("", KILL_GRACE_MS)([])).toThrow(TypeError);
  });
});

describe("coffee entry point", () => {
  test.runIf(process.platform !== "darwin")("registers only /coffee outside macOS", () => {
    const pi = fakePi();
    coffee(pi.pi);

    expect(pi.registeredEvents()).toStrictEqual([]);
    expect(pi.registeredCommands()).toStrictEqual(["coffee"]);
  });
});

const HOST = [
  fromRepo("node_modules/.bin/jiti"),
  fromRepo("packages/pi-coffee/test/fixtures/coffee-host.ts"),
];

async function event(host: Host, type: string) {
  const index = host.rows.length;
  host.send(type);
  return host.wait((row) => row.type === type && host.rows.indexOf(row) === index, type);
}

async function acquire(host: Host): Promise<number> {
  await event(host, "agent_start");
  const pid = host.pids().at(-1);
  assert(pid !== undefined && host.child.pid !== undefined);
  await waitForHold(pid);
  return pid;
}

async function checkAssertions(pid: number, hostPid: number | undefined): Promise<void> {
  const held = await waitForHold(pid);
  expect(held.join("\n")).not.toMatch(/DisplaySleep|UserIsActive/u);
  const required = onAC() ? / PreventSystemSleep /u : / PreventUserIdleSystemSleep /u;
  expect(held.join("\n")).toMatch(required);
  expect(commandLine(pid)).toBe(`/usr/bin/caffeinate -i -s -w ${String(hostPid)}`);
}

describe.skipIf(process.platform !== "darwin")(
  "Coffee ownership (requires macOS power assertions)",
  () => {
    test("CF07 holds real sleep assertions and releases on settle, shutdown, and off", async () => {
      await withHost(HOST, {}, async (host) => {
        const phases = [
          { release: "agent_settled", after: [] },
          { release: "off", after: ["agent_settled", "on"] },
          { release: "session_shutdown", after: [] },
        ];
        for (const [index, { release, after }] of phases.entries()) {
          const pid = await acquire(host);
          expect(host.pids()).toHaveLength(index + 1);
          await checkAssertions(pid, host.child.pid);
          await event(host, release);
          await waitForRelease(pid);
          expect(host.child.exitCode).toBeNull();
          expect(host.child.signalCode).toBeNull();
          for (const next of after) {
            await event(host, next);
          }
        }
        expect(host.rows.at(-1)?.notes).toStrictEqual([
          { message: "Coffee is off for this session.", level: "info" },
          { message: "Coffee is on for this session.", level: "info" },
        ]);
      });
    }, 23_000);

    test("CF08 the watched host dies by SIGKILL and the real assertion disappears", async () => {
      await withHost(HOST, {}, async (host) => {
        const pid = await acquire(host);
        expect(host.pids()).toStrictEqual([pid]);
        await expect(host.kill()).resolves.toBe("SIGKILL");
        await waitForRelease(pid);
      });
    }, 8000);
  },
);
