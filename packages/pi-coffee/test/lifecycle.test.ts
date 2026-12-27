import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { CaffeinateProcessError, registerCoffee } from "../coffee-lifecycle";
import type { CaffeinateNotice } from "../coffee-lifecycle";
import { fakeClock, fakePi } from "./fake-pi";

class FakeCaffeinate {
  stops = 0;
  constructor(private readonly exitsWhenStopped: boolean) {}
  private listener: ((end: CaffeinateNotice) => void) | undefined;

  onNotice(listener: (end: CaffeinateNotice) => void): void {
    this.listener = listener;
  }

  stop(): void {
    this.stops += 1;

    if (this.exitsWhenStopped) {
      this.exit(null, "SIGTERM");
    }
  }

  exit(code: number | null, signal: NodeJS.Signals | null): void {
    this.listener?.({ _tag: "exited", code, signal });
  }

  fail(operation: "start" | "stop", code: string): void {
    const cause = new Error(`${operation} ${code}`);
    this.listener?.({ _tag: "failed", error: new CaffeinateProcessError(operation, code, cause) });
  }
}

function harness(
  platform: NodeJS.Platform = "darwin",
  exitsWhenStopped = true,
  session = SessionManager.inMemory("/repo", { id: "session-a" }),
) {
  const pi = fakePi(true, session);
  const clock = fakeClock();
  const spawned: Array<{ args: ReadonlyArray<string>; child: FakeCaffeinate }> = [];
  registerCoffee(pi.pi, {
    platform,
    processIdCaffeinateExitsWith: 9876,
    every: clock.every,
    spawnCaffeinate: (args) => {
      const child = new FakeCaffeinate(exitsWhenStopped);
      spawned.push({ args, child });

      return child;
    },
  });

  return { ...pi, clock, spawned };
}

describe("coffee lifecycle", () => {
  test("registers only /coffee outside macOS and never spawns", async () => {
    const session = SessionManager.inMemory("/repo", { id: "session-a" });
    const pi = harness("linux", true, session);

    await pi.emit("agent_start");
    pi.setIdle(false);
    await pi.command("on");
    await pi.command("");
    await pi.command("");

    expect(session.getEntries()).toStrictEqual([]);
    expect(pi.registeredEvents()).toStrictEqual([]);
    expect(pi.registeredCommands()).toStrictEqual(["coffee"]);
    expect(pi.spawned).toHaveLength(0);
    expect(pi.clock.active.size).toBe(0);
    const unavailable = " Sleep prevention is unavailable: it works on macOS only.";
    expect(pi.notifications).toStrictEqual([
      { message: `Coffee is on for this session.${unavailable}`, level: "info" },
      { message: `Coffee is off for this session.${unavailable}`, level: "info" },
      { message: `Coffee is on for this session.${unavailable}`, level: "info" },
    ]);
  });

  test("stops caffeinate on session shutdown", async () => {
    const pi = harness();

    await pi.emit("agent_start");
    await pi.emit("session_shutdown");

    expect(pi.spawned[0]?.child.stops).toBe(1);
    expect(pi.clock.active.size).toBe(0);
    pi.setIdle(false);
    await pi.emit("session_before_compact");
    await pi.emit("agent_start");
    await pi.command("on");
    expect(pi.spawned).toHaveLength(1);
    await expect(pi.emit("session_shutdown")).resolves.toBeUndefined();
  });

  test("keeps separate Pi runtimes independent", async () => {
    const first = harness();
    const second = harness();

    await first.emit("agent_start");
    await second.emit("agent_start");
    await first.emit("agent_settled");

    expect(first.spawned[0]?.child.stops).toBe(1);
    expect(second.spawned[0]?.child.stops).toBe(0);
  });

  test("restarts once when caffeinate exits while the agent is active", async () => {
    const pi = harness();
    pi.setIdle(false);
    await pi.emit("agent_start");

    pi.spawned[0]?.child.exit(0, null);
    expect(pi.spawned).toHaveLength(2);
    expect(pi.clock.active.size).toBe(1);
    pi.spawned[1]?.child.exit(null, "SIGKILL");
    pi.clock.tick();

    expect(pi.clock.active.size).toBe(0);
    expect(pi.spawned).toHaveLength(2);
    expect(pi.notifications).toStrictEqual([
      {
        message: "Coffee: caffeinate stopped unexpectedly (exit code 0). Restarting it.",
        level: "warning",
      },
      {
        message:
          "Coffee: caffeinate stopped again (signal SIGKILL). Sleep is allowed until the next agent run.",
        level: "warning",
      },
    ]);

    await pi.emit("agent_start");
    expect(pi.spawned).toHaveLength(3);
    pi.spawned[2]?.child.exit(3, null);
    expect(pi.spawned).toHaveLength(4);
    expect(pi.notifications.at(-1)).toStrictEqual({
      message: "Coffee: caffeinate stopped unexpectedly (exit code 3). Restarting it.",
      level: "warning",
    });
  });

  test.each<{ state: string; set: (pi: ReturnType<typeof harness>) => void }>([
    {
      state: "idle",
      set: (pi) => {
        pi.setIdle(true);
      },
    },
    {
      state: "stale",
      set: (pi) => {
        pi.invalidateContext();
      },
    },
  ])("does not restart a child that exits with an $state context", async ({ set }) => {
    const pi = harness();
    pi.setIdle(false);
    await pi.emit("session_before_compact");
    set(pi);

    pi.spawned[0]?.child.exit(0, null);

    expect(pi.spawned).toHaveLength(1);
    expect(pi.clock.active.size).toBe(0);
    expect(pi.notifications).toStrictEqual([]);
  });

  test("an idle check with a stale context releases and never restarts", async () => {
    const pi = harness("darwin", false);
    pi.setIdle(false);
    await pi.emit("session_before_compact");
    expect(pi.clock.active.size).toBe(1);

    pi.invalidateContext();
    pi.clock.tick();
    pi.spawned[0]?.child.exit(null, "SIGTERM");

    expect(pi.spawned[0]?.child.stops).toBe(1);
    expect(pi.clock.active.size).toBe(0);
    expect(pi.spawned).toHaveLength(1);
    expect(pi.notifications).toStrictEqual([]);
  });

  test("/coffee on releases a stale hold before the next idle check", async () => {
    const pi = harness("darwin", false);
    pi.setIdle(false);
    await pi.emit("session_before_compact");

    pi.invalidateContext();
    await pi.command("on");

    expect(pi.spawned[0]?.child.stops).toBe(1);
    expect(pi.clock.active.size).toBe(0);
    pi.spawned[0]?.child.exit(null, "SIGTERM");
    expect(pi.spawned).toHaveLength(1);
  });

  test("a late idle check cannot release a successor hold", async () => {
    const pi = harness();
    await pi.emit("session_before_compact");
    const staleTick = pi.clock.scheduled[0];
    expect(staleTick).toBeDefined();
    await pi.command("off");
    pi.setIdle(false);
    await pi.command("on");
    expect(pi.spawned).toHaveLength(2);
    expect(pi.clock.active.size).toBe(1);

    pi.setIdle(true);
    staleTick?.();
    expect(pi.spawned[1]?.child.stops).toBe(0);
    pi.clock.tick();
    expect(pi.spawned[1]?.child.stops).toBe(1);
    expect(pi.clock.active.size).toBe(0);
  });

  test("names the failed operation and its code", async () => {
    const pi = harness();
    pi.setIdle(false);
    await pi.emit("agent_start");
    pi.spawned[0]?.child.fail("start", "EAGAIN");
    expect(pi.spawned).toHaveLength(1);
    expect(pi.clock.active.size).toBe(0);
    await pi.emit("agent_start");
    pi.spawned[1]?.child.fail("stop", "EPERM");
    expect(pi.clock.active.size).toBe(0);

    expect(pi.notifications).toStrictEqual([
      {
        message:
          "Coffee: Could not start caffeinate (EAGAIN). Sleep is allowed until the next agent run.",
        level: "error",
      },
      {
        message:
          "Coffee: Could not stop caffeinate (EPERM). It may keep the Mac awake until Pi exits.",
        level: "error",
      },
    ]);
  });
});

describe("/coffee command", () => {
  test("an empty argument toggles, starting from on", async () => {
    const pi = harness();

    await pi.command("");
    await pi.command("  ");

    expect(pi.notifications).toStrictEqual([
      { message: "Coffee is off for this session.", level: "info" },
      { message: "Coffee is on for this session.", level: "info" },
    ]);
  });

  test("rejects any other argument without changing state", async () => {
    const pi = harness();

    await pi.command("maybe");
    await pi.emit("agent_start");

    expect(pi.notifications).toStrictEqual([
      { message: "Usage: /coffee [on|off]", level: "warning" },
    ]);
    expect(pi.spawned).toHaveLength(1);
  });

  test("off stops the running child at once and prevents new ones", async () => {
    const pi = harness();
    await pi.emit("agent_start");
    pi.setIdle(false);

    await pi.command("off");
    expect(pi.spawned[0]?.child.stops).toBe(1);

    await pi.emit("agent_start");
    await pi.command("off");
    expect(pi.spawned).toHaveLength(1);
    expect(pi.notifications.filter((note) => note.level !== "info")).toStrictEqual([]);
  });

  test("on while an agent run is active starts sleep prevention immediately", async () => {
    const pi = harness();
    await pi.command("off");
    pi.setIdle(false);

    await pi.command("on");
    expect(pi.spawned).toHaveLength(1);
    expect(pi.spawned[0]?.args).toStrictEqual(["-i", "-s", "-w", "9876"]);

    await pi.command("on");
    await pi.emit("agent_start");
    expect(pi.spawned).toHaveLength(1);

    await pi.emit("agent_end");
    await pi.emit("agent_settled");
    expect(pi.spawned[0]?.child.stops).toBe(0);

    pi.setIdle(true);
    await pi.emit("agent_settled");
    expect(pi.spawned[0]?.child.stops).toBe(1);
  });
});

describe("the saved /coffee setting", () => {
  test.each(["agent_start", "session_before_compact"])(
    "keeps off after the extension is registered again, from the first %s",
    async (event) => {
      const session = SessionManager.inMemory("/repo", { id: "session-a" });
      const first = harness("darwin", true, session);
      await first.command("off");
      await first.emit("session_shutdown");

      const reloaded = harness("darwin", true, session);
      reloaded.setIdle(false);
      await reloaded.emit(event);

      expect(reloaded.spawned).toHaveLength(0);
      expect(reloaded.clock.active.size).toBe(0);
      await reloaded.command("");
      expect(reloaded.notifications.at(-1)?.message).toBe("Coffee is on for this session.");
    },
  );

  test("still applies a setting that cannot be saved, and warns", async () => {
    const pi = harness();
    pi.failAppends(new Error("disk full"));
    await pi.command("off");
    await pi.emit("agent_start");

    expect(pi.spawned).toHaveLength(0);
    expect(pi.notifications.at(-1)).toStrictEqual({
      message:
        "Coffee is off for this session. Saving it failed, so it lasts only until this session is reloaded or reopened.",
      level: "warning",
    });
  });
});
