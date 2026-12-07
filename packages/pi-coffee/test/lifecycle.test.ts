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

function harness(platform: NodeJS.Platform = "darwin", hasUI = true, exitsWhenStopped = true) {
  const pi = fakePi(hasUI);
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
    const pi = harness("linux");

    await pi.emit("agent_start");
    pi.setIdle(false);
    await pi.command("on");
    await pi.command("");
    await pi.command("");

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

  test("runs one caffeinate process until the agent settles", async () => {
    const pi = harness();

    await pi.emit("agent_start");
    await pi.emit("agent_start");
    expect(pi.spawned).toHaveLength(1);
    expect(pi.spawned[0]?.args).toStrictEqual(["-i", "-s", "-w", "9876"]);

    await pi.emit("agent_end");
    expect(pi.spawned[0]?.child.stops).toBe(0);

    await pi.emit("agent_settled");
    await pi.emit("agent_settled");
    expect(pi.spawned[0]?.child.stops).toBe(1);
    expect(pi.notifications).toStrictEqual([]);
  });

  test("keeps caffeinate when another run started before settlement", async () => {
    const pi = harness();

    await pi.emit("agent_start");
    pi.setIdle(false);
    await pi.emit("agent_settled");

    expect(pi.spawned[0]?.child.stops).toBe(0);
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
    const pi = harness("darwin", true, false);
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
    await pi.emit("agent_start");
    pi.spawned[0]?.child.fail("start", "EAGAIN");
    await pi.emit("agent_start");
    pi.spawned[1]?.child.fail("stop", "EPERM");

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

  test("does not reflect arbitrary system error codes or causes in notifications", () => {
    const cause = new Error("https://user:password@example.com/ private cause");
    const error = new CaffeinateProcessError("start", "secret\u001b[2J", cause);
    expect(error._tag).toBe("CaffeinateProcessError");
    expect(error.code).toBe("secret\u001b[2J");
    expect(error.cause).toBe(cause);
    expect(error.message).toContain("system error");
    expect(error.message).toContain("Sleep is allowed until the next agent run.");
    expect(error.message).not.toMatch(/secret|password|\p{Cc}/u);
  });

  test("forgets a released child at once: its successor may overlap it and its late exit is ignored", async () => {
    const pi = harness("darwin", true, false);
    await pi.emit("agent_start");
    await pi.emit("agent_settled");

    await pi.emit("agent_start");
    expect(pi.spawned).toHaveLength(2);
    pi.spawned[0]?.child.exit(null, "SIGTERM");

    expect(pi.spawned).toHaveLength(2);
    expect(pi.spawned[1]?.child.stops).toBe(0);
    expect(pi.notifications).toStrictEqual([]);
  });

  test("stays silent without a UI", async () => {
    const pi = harness("darwin", false);
    await pi.emit("agent_start");

    pi.spawned[0]?.child.fail("start", "EACCES");

    expect(pi.notifications).toStrictEqual([]);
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

    pi.setIdle(true);
    await pi.emit("agent_settled");
    expect(pi.spawned[0]?.child.stops).toBe(1);
  });

  test("on while idle waits for the next agent run", async () => {
    const pi = harness();
    await pi.command("off");

    await pi.command("on");
    expect(pi.spawned).toHaveLength(0);

    await pi.emit("agent_start");
    expect(pi.spawned).toHaveLength(1);
  });
});
