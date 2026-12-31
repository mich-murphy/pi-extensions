import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { caffeinateSpawner } from "../caffeinate-process";
import type { CaffeinateNotice } from "../coffee-lifecycle";
import { runtime } from "./support/runtime";

const systemError = (code: string) =>
  Object.assign(new Error("private detail"), { syscall: "spawn or kill", code });

const { ChildProcess } = process.getBuiltinModule("node:child_process");
type NodeChild = InstanceType<typeof ChildProcess>;

class ChildDouble extends ChildProcess {
  override pid: number | undefined = 321;
  override exitCode: number | null = null;
  override signalCode: NodeJS.Signals | null = null;
  deny = new Set<string | number | undefined>();
  override unref = vi.fn<() => void>();
  override kill = vi.fn<NodeChild["kill"]>((signal) => {
    if (this.deny.has(signal)) {
      this.emit("error", systemError("EPERM"));
      return false;
    }
    return true;
  });
  finish(code: number | null, signal: NodeJS.Signals | null) {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}

const finalStopError = [
  "Coffee: Could not stop caffeinate (EPERM). It may keep the Mac awake until Pi exits.",
  "error",
];

const doubles: Array<ChildDouble> = [];
const registrations: Array<ReturnType<typeof runtime>> = [];
function double() {
  const child = new ChildDouble();
  doubles.push(child);
  return child;
}
function registerWithAdapter(
  spawn: NonNullable<Parameters<typeof caffeinateSpawner>[2]>,
  hasUI: boolean,
) {
  const r = runtime({
    hasUI,
    spawnCaffeinate: caffeinateSpawner("/usr/bin/caffeinate", 1000, spawn),
  });
  registrations.push(r);
  r.register();
  return r;
}

const releaseIdleHold = {
  settlement: (r: ReturnType<typeof runtime>) => {
    r.event("agent_settled");
  },
  watch: (r: ReturnType<typeof runtime>) => {
    r.watches[0]?.tick();
  },
};
const duringGrace = {
  idle: () => undefined,
  exiting: (r: ReturnType<typeof runtime>) => {
    r.close();
  },
  stale: (r: ReturnType<typeof runtime>) => {
    r.idle(new Error("stale"));
  },
  headless: () => undefined,
};
const idleStopCases = (["settlement", "watch"] as const).flatMap((release) => [
  { release, mode: "idle" as const, notices: [finalStopError] },
  { release, mode: "exiting" as const, notices: [] },
  { release, mode: "stale" as const, notices: [] },
  { release, mode: "headless" as const, notices: [] },
]);

function observe(child: ChildDouble, grace = 1000) {
  const spawn = vi.fn<NonNullable<Parameters<typeof caffeinateSpawner>[2]>>(() => child);
  const adapter = caffeinateSpawner(
    "/usr/bin/caffeinate",
    grace,
    spawn,
  )(["-i", "-s", "-w", "9876"]);
  const notices: Array<CaffeinateNotice> = [];
  adapter.onNotice((notice) => {
    notices.push(notice);
  });
  return { adapter, notices, spawn };
}

function assertFailure(
  notice: CaffeinateNotice | undefined,
  operation: "start" | "stop",
  code: string,
  cause: Error,
  message: string,
) {
  expect(notice?._tag).toBe("failed");
  expect(notice).toMatchObject({
    _tag: "failed",
    error: { _tag: "CaffeinateProcessError", operation, code, message },
  });
  expect(notice?._tag === "failed" ? notice.error.cause : undefined).toBe(cause);
}

function assertDrained() {
  expect(vi.getTimerCount()).toBe(0);
  for (const child of doubles) {
    expect(child.listenerCount("exit")).toBe(0);
  }
}
describe("Caffeinate adapter and final stop reporting", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    try {
      for (const r of registrations.splice(0)) {
        r.close();
      }
      for (const child of doubles) {
        if (child.exitCode === null && child.signalCode === null) {
          child.finish(0, null);
        }
      }
      vi.runAllTimers();
      assertDrained();
    } finally {
      for (const child of doubles.splice(0)) {
        child.removeAllListeners();
      }
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  test("PID-less asynchronous ENOENT is a start failure with the missing executable diagnostic", async () => {
    const child = double();
    child.pid = undefined;
    const { notices } = observe(child);
    const cause = systemError("ENOENT");
    await Promise.resolve().then(() => child.emit("error", cause));
    expect(notices).toHaveLength(1);
    assertFailure(
      notices[0],
      "start",
      "ENOENT",
      cause,
      "/usr/bin/caffeinate was not found, so sleep prevention is unavailable.",
    );
  });

  test("a synchronous E2BIG reaches the subscriber asynchronously and stop does nothing", async () => {
    const cause = Object.assign(new Error("spawn E2BIG"), { syscall: "spawn", code: "E2BIG" });
    const create = caffeinateSpawner("/usr/bin/caffeinate", 1000, () => {
      throw cause;
    });
    const adapter = create(["oversize argv stimulus"]);
    const notices: Array<CaffeinateNotice> = [];
    adapter.onNotice((notice) => {
      notices.push(notice);
    });
    adapter.stop();
    expect(notices).toStrictEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    await Promise.resolve();
    expect(notices).toHaveLength(1);
    assertFailure(
      notices[0],
      "start",
      "E2BIG",
      cause,
      "Could not start caffeinate (E2BIG). Sleep is allowed until the next agent run.",
    );
  });

  test("an invalid executable is a TypeError and a non-system throw escapes unchanged", () => {
    expect(() => caffeinateSpawner("", 1000)([])).toThrow(TypeError);
    const value = new Error("not a system error");
    const create = caffeinateSpawner("/unused", 1000, () => {
      throw value;
    });
    let thrown: unknown;
    try {
      create([]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(value);
  });

  test.each([
    { code: 3, signal: null },
    { code: 0, signal: null },
    { code: null, signal: "SIGTERM" as const },
  ])(
    "one subscriber receives repeated stop errors followed by exit $code/$signal",
    ({ code, signal }) => {
      const child = double();
      const { notices } = observe(child);
      const denied = systemError("EPERM");
      const gone = systemError("ESRCH");
      child.emit("error", denied);
      child.emit("error", gone);
      child.finish(code, signal);
      child.emit("exit", 8, null);
      expect(notices).toHaveLength(3);
      assertFailure(
        notices[0],
        "stop",
        "EPERM",
        denied,
        "Could not stop caffeinate (EPERM). It may keep the Mac awake until Pi exits.",
      );
      assertFailure(
        notices[1],
        "stop",
        "ESRCH",
        gone,
        "Could not stop caffeinate (ESRCH). It may keep the Mac awake until Pi exits.",
      );
      expect(notices[2]).toStrictEqual({ _tag: "exited", code, signal });
      expect(child.listenerCount("exit")).toBe(0);
    },
  );

  test("spawn ignores stdio and unrefs the child; live stop escalates once at the unrefed deadline", () => {
    const schedule = globalThis.setTimeout;
    const handles: Array<NodeJS.Timeout> = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay) => {
      const handle = schedule(callback, delay);
      handles.push(handle);
      return handle;
    });
    const child = double();
    const { adapter, spawn } = observe(child, 173);
    expect(spawn.mock.calls).toStrictEqual([
      ["/usr/bin/caffeinate", ["-i", "-s", "-w", "9876"], { stdio: "ignore" }],
    ]);
    expect(child.unref).toHaveBeenCalledExactlyOnceWith();
    adapter.stop();
    adapter.stop();
    expect(child.kill.mock.calls).toStrictEqual([["SIGTERM"]]);
    expect(vi.getTimerCount()).toBe(1);
    expect(handles.map((handle) => handle.hasRef())).toStrictEqual([false]);
    vi.advanceTimersByTime(172);
    expect(child.kill.mock.calls).toStrictEqual([["SIGTERM"]]);
    vi.advanceTimersByTime(1);
    adapter.stop();
    expect(child.kill.mock.calls).toStrictEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(vi.getTimerCount()).toBe(0);
    expect(child.listenerCount("error")).toBe(1);
  });

  test.each([
    { field: "signalCode", code: null, signal: "SIGTERM" as const },
    { field: "exitCode", code: 0, signal: null },
  ])("double stop never escalates after $field is published during grace", ({ code, signal }) => {
    const child = double();
    const { adapter } = observe(child);
    adapter.stop();
    adapter.stop();
    vi.advanceTimersByTime(999);
    child.exitCode = code;
    child.signalCode = signal;
    vi.advanceTimersByTime(1);
    adapter.stop();
    expect(child.kill.mock.calls).toStrictEqual([["SIGTERM"]]);
    expect(vi.getTimerCount()).toBe(0);
    child.finish(code, signal);
  });

  test.each([
    { code: 0, signal: null },
    { code: null, signal: "SIGTERM" as const },
  ])("stop after exit $code/$signal sends no signal and schedules nothing", ({ code, signal }) => {
    const child = double();
    const { adapter } = observe(child);
    child.finish(code, signal);
    adapter.stop();
    adapter.stop();
    expect(child.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("a denied escalation without a final callback is still sent to the ordinary subscriber", () => {
    const child = double();
    child.deny.add("SIGKILL");
    const { adapter, notices } = observe(child);
    adapter.stop();
    vi.advanceTimersByTime(1000);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      _tag: "failed",
      error: { operation: "stop", code: "EPERM" },
    });
    expect(child.listenerCount("error")).toBe(1);
  });

  test("denied TERM and KILL prevent an overlapping hold until the first child exits", () => {
    const first = double();
    const second = double();
    first.deny = new Set(["SIGTERM", "SIGKILL"]);
    const spawn = vi.fn<() => NodeChild>().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const r = registerWithAdapter(spawn, true);
    r.event("agent_start");
    r.idle(true);
    r.event("agent_settled");
    vi.advanceTimersByTime(1000);
    expect(first.kill.mock.calls).toStrictEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(r.notices).toStrictEqual([finalStopError]);
    expect(r.activeWatches()).toStrictEqual([]);

    r.idle(false);
    r.event("agent_start");
    r.event("session_before_compact");
    expect(spawn).toHaveBeenCalledTimes(1);
    first.finish(0, null);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(r.activeWatches()).toStrictEqual([r.watches[1]]);
    expect(r.notices).toStrictEqual([finalStopError]);

    r.idle(true);
    r.event("agent_settled");
    expect(second.kill.mock.calls).toStrictEqual([["SIGTERM"]]);
    second.finish(null, "SIGTERM");
    vi.runAllTimers();
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(r.activeWatches()).toStrictEqual([]);
  });

  test.each([
    { name: "TERM alone denied", deny: ["SIGTERM"], mode: "valid" as const, reports: [] },
    {
      name: "KILL alone denied",
      deny: ["SIGKILL"],
      mode: "valid" as const,
      reports: [finalStopError],
    },
    {
      name: "both signals denied",
      deny: ["SIGTERM", "SIGKILL"],
      mode: "valid" as const,
      reports: [finalStopError],
    },
    { name: "denial from stale context", deny: ["SIGKILL"], mode: "stale" as const, reports: [] },
    { name: "denial after shutdown", deny: ["SIGKILL"], mode: "closed" as const, reports: [] },
    { name: "denial without UI", deny: ["SIGKILL"], mode: "headless" as const, reports: [] },
  ])("final stop notification is isolated for $name", async ({ deny, mode, reports }) => {
    const retired = double();
    const successor = double();
    for (const signal of deny) {
      retired.deny.add(signal);
    }
    const spawn = vi
      .fn<() => NodeChild>()
      .mockReturnValueOnce(retired)
      .mockReturnValueOnce(successor);
    const r = registerWithAdapter(spawn, mode !== "headless");
    r.event("agent_start");
    await r.command("off");
    await r.command("on");
    const alter = {
      valid: () => undefined,
      headless: () => undefined,
      stale: () => {
        r.idle(new Error("stale"));
      },
      closed: () => {
        r.event("session_shutdown");
      },
    };
    alter[mode]();
    const confirmation = [
      ["Coffee is off for this session.", "info"],
      ["Coffee is on for this session.", "info"],
    ];
    vi.advanceTimersByTime(999);
    expect(r.notices).toStrictEqual(confirmation);
    expect(retired.kill.mock.calls).toStrictEqual([["SIGTERM"]]);
    expect(spawn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(r.notices).toStrictEqual([...confirmation, ...reports]);
    expect(retired.kill.mock.calls).toStrictEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(retired.listenerCount("error")).toBe(1);
    retired.emit("error", systemError("ESRCH"));
    retired.finish(1, null);
    expect(r.notices).toStrictEqual([...confirmation, ...reports]);
    const cancellations = watchesAfterExit(mode);
    expect(spawn).toHaveBeenCalledTimes(cancellations.length);
    expect(r.watches.map((watch) => watch.cancellations)).toStrictEqual(cancellations);
    expect(successor.kill).not.toHaveBeenCalled();
  });

  test.each(idleStopCases)(
    "denied escalation after idle $release reports only to a valid UI ($mode)",
    ({ release, mode, notices }) => {
      const retired = double();
      retired.deny.add("SIGKILL");
      const spawn = vi.fn<() => NodeChild>().mockReturnValueOnce(retired);
      const r = registerWithAdapter(spawn, mode !== "headless");
      r.event("agent_start");
      expect(r.activeWatches()).toStrictEqual([r.watches[0]]);
      r.idle(true);
      releaseIdleHold[release](r);
      expect(r.watches.map((watch) => watch.cancellations)).toStrictEqual([1]);
      expect(retired.kill.mock.calls).toStrictEqual([["SIGTERM"]]);
      duringGrace[mode](r);
      vi.advanceTimersByTime(999);
      expect(r.notices).toStrictEqual([]);
      vi.advanceTimersByTime(1);
      expect(retired.kill.mock.calls).toStrictEqual([["SIGTERM"], ["SIGKILL"]]);
      expect(r.notices).toStrictEqual(notices);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(r.activeWatches()).toStrictEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

function watchesAfterExit(mode: string) {
  return mode === "closed" || mode === "stale" ? [1] : [1, 0];
}
