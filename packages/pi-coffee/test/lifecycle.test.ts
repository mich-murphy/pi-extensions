import { syncBuiltinESMExports } from "node:module";
import { afterEach, describe, expect, test, vi } from "vitest";
import { CaffeinateProcessError } from "../coffee-lifecycle";
import coffee from "../index";
import { runtime } from "./support/runtime";

function assertNoWatches(closed: Array<ReturnType<typeof runtime>>) {
  expect(closed.flatMap((r) => r.activeWatches())).toStrictEqual([]);
}

const { ChildProcess } = process.getBuiltinModule("node:child_process");
const registrations: Array<ReturnType<typeof runtime>> = [];
function setup(options?: Parameters<typeof runtime>[0]) {
  const r = runtime(options);
  registrations.push(r);
  r.register();
  return r;
}
const start = "agent_start";
const compact = "session_before_compact";
const settle = "agent_settled";
const shutdown = "session_shutdown";
const on = ["Coffee is on for this session.", "info"];
const off = ["Coffee is off for this session.", "info"];
const stale = new Error("session replaced");
const exited = (code: number | null, signal: NodeJS.Signals | null = null) => ({
  _tag: "exited" as const,
  code,
  signal,
});
function assertStartFailureNotices(r: ReturnType<typeof runtime>, hasUI: boolean) {
  expect(r.notices).toStrictEqual(
    hasUI
      ? [
          [
            "Coffee: Could not start caffeinate (EAGAIN). Sleep is allowed until the next agent run.",
            "error",
          ],
        ]
      : [],
  );
}
const failed = (operation: "start" | "stop", code: string) => ({
  _tag: "failed" as const,
  error: new CaffeinateProcessError(operation, code, new Error("private cause")),
});

describe("Coffee command and hold ownership", () => {
  afterEach(() => {
    const closed = registrations.splice(0);
    for (const r of closed) {
      r.close();
    }
    assertNoWatches(closed);
  });

  test.each(["linux", "win32", "freebsd"] as const)(
    "on %s only the command registers and toggles without spawning, scheduling or saving",
    async (unsupported) => {
      const platform = process.platform;
      const r = runtime();
      const realTimeout = globalThis.setTimeout;
      const realInterval = globalThis.setInterval;
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
      const interval = vi.spyOn(globalThis, "setInterval");
      const timeout = vi.spyOn(globalThis, "setTimeout");
      const spawn = vi
        .spyOn(process.getBuiltinModule("node:child_process"), "spawn")
        .mockImplementation(() => {
          throw new Error("the unsupported entry point attempted to spawn");
        });
      syncBuiltinESMExports();
      Object.defineProperty(process, "platform", { value: unsupported });
      try {
        coffee(r.pi);
        expect([...r.commands.keys()]).toStrictEqual(["coffee"]);
        expect(Object.keys(r.handlers)).toStrictEqual([]);
        r.event(start);
        r.event(compact);
        await r.command("on");
        await r.command("");
        await r.command("");
        expect(r.notices).toStrictEqual([
          [
            "Coffee is on for this session. Sleep prevention is unavailable: it works on macOS only.",
            "info",
          ],
          [
            "Coffee is off for this session. Sleep prevention is unavailable: it works on macOS only.",
            "info",
          ],
          [
            "Coffee is on for this session. Sleep prevention is unavailable: it works on macOS only.",
            "info",
          ],
        ]);
        expect(r.writes).toStrictEqual([]);
        expect(interval).not.toHaveBeenCalled();
        expect(timeout).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        expect(spawn).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(process, "platform", { value: platform });
        vi.restoreAllMocks();
        vi.useRealTimers();
        syncBuiltinESMExports();
      }
      expect(globalThis.setTimeout).toBe(realTimeout);
      expect(globalThis.setInterval).toBe(realInterval);
    },
  );

  test("on macOS the entry point holds caffeinate for this process until a one-second idle check", () => {
    const platform = process.platform;
    const r = runtime();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const schedule = globalThis.setInterval;
    const handles: Array<NodeJS.Timeout> = [];
    vi.spyOn(globalThis, "setInterval").mockImplementation((callback, delay) => {
      const handle = schedule(callback, delay);
      handles.push(handle);
      return handle;
    });
    const child = new ChildProcess();
    const kill = vi.spyOn(child, "kill").mockReturnValue(true);
    const spawn = vi
      .spyOn(process.getBuiltinModule("node:child_process"), "spawn")
      .mockReturnValue(child);
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      coffee(r.pi);
      r.event(start);
      expect(spawn.mock.calls).toStrictEqual([
        ["/usr/bin/caffeinate", ["-i", "-s", "-w", String(process.pid)], { stdio: "ignore" }],
      ]);
      expect(handles.map((handle) => handle.hasRef())).toStrictEqual([false]);
      vi.advanceTimersByTime(1000);
      r.idle(true);
      vi.advanceTimersByTime(999);
      expect(kill.mock.calls).toStrictEqual([]);
      vi.advanceTimersByTime(1);
      expect(kill.mock.calls).toStrictEqual([["SIGTERM"]]);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(999);
      expect(kill.mock.calls).toStrictEqual([["SIGTERM"]]);
      vi.advanceTimersByTime(1);
      expect(kill.mock.calls).toStrictEqual([["SIGTERM"], ["SIGKILL"]]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
      vi.restoreAllMocks();
      vi.useRealTimers();
      syncBuiltinESMExports();
    }
  });

  test("the Mac command toggles blanks, accepts trimmed settings and completes valid prefixes", async () => {
    const r = setup();
    expect(Object.keys(r.handlers).toSorted()).toStrictEqual([settle, start, compact, shutdown]);
    const command = r.commands.get("coffee");
    expect(command?.description).toBe(
      "Turn sleep prevention while Pi works on or off for this session",
    );
    expect(command?.getArgumentCompletions("")).toStrictEqual([
      { value: "on", label: "on" },
      { value: "off", label: "off" },
    ]);
    expect(command?.getArgumentCompletions("of")).toStrictEqual([{ value: "off", label: "off" }]);
    expect(command?.getArgumentCompletions("x")).toStrictEqual([]);
    for (const args of ["", "  ", " off \t", "off", " on ", "on"]) {
      await r.command(args);
    }
    expect(r.notices).toStrictEqual([off, on, off, off, on, on]);
    expect(r.writes).toStrictEqual(
      [false, true, false, false, true, true].map((enabled) => [
        "pi-coffee-toggle",
        { version: 1, enabled, sessionId: "session-a" },
      ]),
    );
    expect(r.children.map((c) => c.stops)).toStrictEqual([1, 0]);
  });

  test("invalid arguments only warn and the next start still acquires", async () => {
    const r = setup();
    await r.command("maybe");
    expect(r.notices).toStrictEqual([["Usage: /coffee [on|off]", "warning"]]);
    expect(r.writes).toStrictEqual([]);
    expect(r.children).toHaveLength(0);
    r.event(start);
    expect(r.children.map((c) => c.args)).toStrictEqual([["-i", "-s", "-w", "9876"]]);
  });

  test("turning off before settlement releases only its hold and idle on waits for work", async () => {
    const a = setup();
    const b = setup();
    a.event(start);
    b.event(start);
    a.idle(true);
    await a.command("off");
    await a.command("off");
    a.event(start);
    a.event(compact);
    a.event(settle);
    expect(a.children.map((c) => c.stops)).toStrictEqual([1]);
    expect(a.activeWatches()).toStrictEqual([]);
    expect(b.children.map((c) => c.stops)).toStrictEqual([0]);
    expect(b.activeWatches()).toStrictEqual([b.watches[0]]);
    await a.command("on");
    expect(a.children).toHaveLength(1);
    a.idle(false);
    a.event(compact);
    await a.command("on");
    a.event(start);
    a.event(compact);
    a.watches[1]?.tick();
    expect(a.children.map((c) => c.stops)).toStrictEqual([1, 0]);
    expect(a.activeWatches()).toStrictEqual([a.watches[1]]);
    expect(a.notices).toStrictEqual([off, off, on, on]);
  });

  test("standalone compaction holds through busy ticks and releases on idle without settlement", () => {
    const r = setup();
    r.event(compact);
    expect(r.children.map((c) => c.args)).toStrictEqual([["-i", "-s", "-w", "9876"]]);
    expect(r.activeWatches().map((w) => w.ms)).toStrictEqual([1000]);
    r.watches[0]?.tick();
    expect(r.children.map((c) => c.stops)).toStrictEqual([0]);
    r.idle(true);
    r.watches[0]?.tick();
    r.watches[0]?.tick();
    expect(r.children.map((c) => c.stops)).toStrictEqual([1]);
    expect(r.watches.map((w) => w.cancellations)).toStrictEqual([1]);
    expect(r.notices).toStrictEqual([]);
  });

  test("an idle start reports spawn failure but not ordinary exit, and a stale start never acquires", () => {
    const r = setup();
    r.idle(stale);
    r.event(start);
    r.event(compact);
    expect([r.children, r.watches]).toStrictEqual([[], []]);
    r.idle(true);
    r.event(start);
    expect(r.children.map((c) => c.stops)).toStrictEqual([0]);
    expect(r.activeWatches()).toStrictEqual([r.watches[0]]);
    r.children[0]?.emit(failed("start", "EAGAIN"));
    expect(r.children.map((c) => c.stops)).toStrictEqual([0]);
    expect(r.activeWatches()).toStrictEqual([]);
    assertStartFailureNotices(r, true);
    r.event(start);
    expect(r.activeWatches()).toStrictEqual([r.watches[1]]);
    r.children[1]?.emit(exited(0));
    expect(r.children.map((c) => c.stops)).toStrictEqual([0, 0]);
    expect(r.watches.map((watch) => watch.cancellations)).toStrictEqual([1, 1]);
    assertStartFailureNotices(r, true);
  });

  test.each([true, stale])("settlement ignores a busy context and releases for %s", (state) => {
    const r = setup();
    r.event(start);
    expect(r.handlers).not.toHaveProperty("agent_end");
    r.event(settle);
    expect(r.children.map((c) => c.stops)).toStrictEqual([0]);
    r.idle(state);
    r.event(settle);
    expect(r.children.map((c) => c.stops)).toStrictEqual([1]);
    expect(r.activeWatches()).toStrictEqual([]);
  });

  test("a stale idle check releases quietly without restarting", () => {
    const r = setup();
    r.event(start);
    r.idle(stale);
    r.watches[0]?.tick();
    expect(r.children.map((c) => c.stops)).toStrictEqual([1]);
    expect(r.activeWatches()).toStrictEqual([]);
    expect(r.notices).toStrictEqual([]);
  });

  test("on releases a stale hold immediately but does not stop a valid idle hold", async () => {
    const r = setup();
    await r.command("on");
    expect(r.children.map((c) => c.stops)).toStrictEqual([0]);
    r.idle(true);
    await r.command("on");
    expect(r.children.map((c) => c.stops)).toStrictEqual([0]);
    r.idle(stale);
    await r.command("on");
    expect(r.children.map((c) => c.stops)).toStrictEqual([1]);
    expect(r.activeWatches()).toStrictEqual([]);
    expect(r.notices).toStrictEqual([on, on, on]);
  });

  test("shutdown stops once and permanently disables later work and on", async () => {
    const r = setup();
    r.event(start);
    r.event(shutdown);
    expect(r.children.map((c) => c.stops)).toStrictEqual([1]);
    expect(r.activeWatches()).toStrictEqual([]);
    r.event(compact);
    r.event(start);
    await r.command("on");
    r.event(shutdown);
    expect(r.children.map((c) => c.stops)).toStrictEqual([1]);
    expect(r.watches.map((w) => w.cancellations)).toStrictEqual([1]);
  });

  test("an idle registration can shut down with no hold", () => {
    const r = setup();
    r.idle(true);
    r.event(shutdown);
    expect([r.children, r.watches, r.notices]).toStrictEqual([[], [], []]);
  });

  test("a synchronous stop exit cannot restart and a cancelled tick cannot stop the successor", async () => {
    const r = setup();
    r.event(start);
    await r.command("off");
    expect(r.children.map((c) => c.stops)).toStrictEqual([1]);
    expect(r.activeWatches()).toStrictEqual([]);
    await r.command("on");
    r.idle(true);
    r.watches[0]?.tick();
    r.children[0]?.emit(failed("stop", "EACCES"));
    r.children[0]?.emit(exited(1));
    expect(r.children.map((c) => c.stops)).toStrictEqual([1, 0]);
    expect(r.activeWatches()).toStrictEqual([r.watches[1]]);
    r.watches[1]?.tick();
    expect(r.children.map((c) => c.stops)).toStrictEqual([1, 1]);
    expect(r.activeWatches()).toStrictEqual([]);
    expect(r.notices).toStrictEqual([off, on]);
  });

  test.each([
    { order: "before", hasUI: true, errors: ["EPERM"] },
    { order: "after", hasUI: true, errors: ["EPERM"] },
    { order: "before", hasUI: false, errors: ["EPERM"] },
    { order: "after", hasUI: false, errors: ["EPERM"] },
    { order: "before", hasUI: true, errors: ["EPERM", "EACCES"] },
    { order: "after", hasUI: true, errors: ["EPERM", "EACCES", "ESRCH", "EPERM"] },
    { order: "before", hasUI: false, errors: ["ESRCH", "EACCES", "EPERM"] },
    { order: "after", hasUI: false, errors: ["EPERM", "ESRCH"] },
  ] as const)(
    "late errors and exit $order a new start cannot change ownership with UI $hasUI and codes $errors",
    ({ order, hasUI, errors }) => {
      const r = setup({ hasUI });
      r.event(start);
      r.children[0]?.emit(failed("start", "EAGAIN"));
      expect(r.activeWatches()).toStrictEqual([]);
      expect(r.children).toHaveLength(1);
      r.event(start);
      const retired = r.children[1];
      r.idle(true);
      r.event(settle);
      r.idle(false);
      const late = () => {
        for (const code of errors) {
          retired?.emit(failed("stop", code));
        }
        retired?.emit(exited(1));
      };
      const actions = {
        before: [
          late,
          () => {
            r.event(start);
          },
        ],
        after: [
          () => {
            r.event(start);
          },
          late,
        ],
      };
      for (const action of actions[order]) {
        action();
      }
      expect(r.activeWatches()).toStrictEqual([r.watches[2]]);
      expect(r.children.map((c) => c.stops)).toStrictEqual([0, 1, 0]);
      r.idle(true);
      r.event(settle);
      expect(r.children.map((c) => c.stops)).toStrictEqual([0, 1, 1]);
      expect(r.activeWatches()).toStrictEqual([]);
      assertStartFailureNotices(r, hasUI);
    },
  );

  test.each([start, compact, "on"] as const)(
    "%s can try again after a single unexpected-exit replacement",
    async (retry) => {
      const r = setup();
      r.event(start);
      r.children[0]?.emit(exited(0));
      expect(r.children.map((c) => c.stops)).toStrictEqual([0, 0]);
      expect(r.activeWatches()).toStrictEqual([r.watches[1]]);
      r.children[1]?.emit(exited(null, "SIGKILL"));
      expect(r.children).toHaveLength(2);
      expect(r.activeWatches()).toStrictEqual([]);
      expect(r.notices).toStrictEqual([
        ["Coffee: caffeinate stopped unexpectedly (exit code 0). Restarting it.", "warning"],
        [
          "Coffee: caffeinate stopped again (signal SIGKILL). Sleep is allowed until the next agent run.",
          "warning",
        ],
      ]);
      const retryWith = {
        [start]: () => {
          r.event(start);
        },
        [compact]: () => {
          r.event(compact);
        },
        on: async () => r.command("on"),
      };
      await retryWith[retry]();
      r.children[2]?.emit(exited(3));
      expect(r.notices.at(-1)).toStrictEqual([
        "Coffee: caffeinate stopped unexpectedly (exit code 3). Restarting it.",
        "warning",
      ]);
      expect(r.children.map((c) => c.stops)).toStrictEqual([0, 0, 0, 0]);
      expect(r.activeWatches()).toStrictEqual([r.watches[3]]);
      r.children[3]?.emit(exited(null));
      expect(r.notices.at(-1)).toStrictEqual([
        "Coffee: caffeinate stopped again (exit code unknown). Sleep is allowed until the next agent run.",
        "warning",
      ]);
      expect(r.activeWatches()).toStrictEqual([]);
      expect(r.children).toHaveLength(4);
    },
  );

  test.each([true, stale])("unexpected exit after compaction is quiet for %s", (idle) => {
    const r = setup();
    r.event(compact);
    r.idle(idle);
    r.children[0]?.emit(exited(0));
    expect(r.children.map((c) => c.stops)).toStrictEqual([0]);
    expect(r.activeWatches()).toStrictEqual([]);
    expect(r.notices).toStrictEqual([]);
  });

  test("a start queued behind a stopping child still gets its one restart", () => {
    const r = setup();
    r.event(start);
    const [stopping] = r.children;
    for (const child of r.children) {
      child.exitOnStop = false;
    }
    r.idle(true);
    r.event(settle);
    r.idle(false);
    r.event(start);
    expect(r.children.map((c) => c.stops)).toStrictEqual([1]);
    stopping?.emit(exited(null, "SIGTERM"));
    expect(r.children.map((c) => c.stops)).toStrictEqual([1, 0]);
    r.children[1]?.emit(exited(0));
    expect(r.children.map((c) => c.stops)).toStrictEqual([1, 0, 0]);
    expect(r.activeWatches()).toStrictEqual([r.watches[2]]);
    expect(r.notices).toStrictEqual([
      ["Coffee: caffeinate stopped unexpectedly (exit code 0). Restarting it.", "warning"],
    ]);
  });

  test("a start failure after the session is replaced is quiet", () => {
    const r = setup();
    r.event(start);
    r.idle(stale);
    r.children[0]?.emit(failed("start", "EAGAIN"));
    expect(r.children).toHaveLength(1);
    expect(r.activeWatches()).toStrictEqual([]);
    expect(r.notices).toStrictEqual([]);
  });

  test("headless busy exits still restart once without notifications", () => {
    const r = setup({ hasUI: false });
    r.event(start);
    r.children[0]?.emit(exited(0));
    expect(r.activeWatches()).toStrictEqual([r.watches[1]]);
    r.children[1]?.emit(exited(null, "SIGKILL"));
    expect(r.children.map((c) => c.stops)).toStrictEqual([0, 0]);
    expect(r.activeWatches()).toStrictEqual([]);
    expect(r.notices).toStrictEqual([]);
  });

  test.each([
    {
      hasUI: true,
      idle: false,
      notices: [
        [
          "Coffee: Could not stop caffeinate (EPERM). It may keep the Mac awake until Pi exits.",
          "error",
        ],
      ],
    },
    { hasUI: true, idle: stale, notices: [] },
    { hasUI: false, idle: false, notices: [] },
  ])(
    "a stop error is not an exit and does not drop ownership (UI $hasUI, idle $idle)",
    ({ hasUI, idle, notices }) => {
      const r = setup({ hasUI });
      r.event(start);
      r.idle(idle);
      r.children[0]?.emit(failed("stop", "EPERM"));
      expect(r.activeWatches()).toStrictEqual([r.watches[0]]);
      expect(r.notices).toStrictEqual(notices);
      r.idle(false);
      r.event(start);
      expect(r.activeWatches()).toStrictEqual([r.watches[0]]);
      expect(r.children.map((c) => c.stops)).toStrictEqual([0]);
    },
  );
});

const savedOff = {
  type: "custom" as const,
  id: "setting",
  parentId: null,
  timestamp: "2025-01-01T00:00:00.000Z",
  customType: "pi-coffee-toggle",
  data: { version: 1, enabled: false, sessionId: "session-a" },
};

describe("Coffee session persistence", () => {
  afterEach(() => {
    const closed = registrations.splice(0);
    for (const r of closed) {
      r.close();
    }
    assertNoWatches(closed);
  });

  test.each([start, compact] as const)(
    "saved off suppresses the first %s after reopening before any command",
    async (event) => {
      const original = setup();
      await original.command("off");
      expect(original.writes).toStrictEqual([
        ["pi-coffee-toggle", { version: 1, enabled: false, sessionId: "session-a" }],
      ]);
      const reopened = setup({ rows: [savedOff] });
      reopened.event(event);
      expect([
        reopened.children,
        reopened.watches,
        reopened.writes,
        reopened.notices,
      ]).toStrictEqual([[], [], [], []]);
      await reopened.command("");
      expect(reopened.children.map((c) => c.stops)).toStrictEqual([0]);
      expect(reopened.notices).toStrictEqual([on]);
      expect(reopened.writes).toStrictEqual([
        ["pi-coffee-toggle", { version: 1, enabled: true, sessionId: "session-a" }],
      ]);
    },
  );

  test.each([
    { name: "no saved row", rows: [] },
    { name: "a copied row from the source session", rows: [savedOff] },
  ])("a new session defaults on with $name and does not write on read", ({ rows }) => {
    const r = setup({ sessionId: "session-b", rows });
    r.event(start);
    expect(r.children.map((c) => c.stops)).toStrictEqual([0]);
    expect(r.writes).toStrictEqual([]);
  });

  test("failed saving still turns off immediately and warns without exposing the cause", async () => {
    const working = setup();
    const failing = setup({ appendError: new Error("disk full") });
    failing.event(start);
    await working.command("off");
    await failing.command("off");
    failing.event(start);
    expect(failing.children.map((c) => c.stops)).toStrictEqual([1]);
    expect(failing.activeWatches()).toStrictEqual([]);
    expect(failing.writes).toStrictEqual([]);
    expect(failing.notices).toStrictEqual([
      [
        "Coffee is off for this session. Saving it failed, so it lasts only until this session is reloaded or reopened.",
        "warning",
      ],
    ]);
    expect(working.notices).toStrictEqual([off]);
    expect(working.writes).toStrictEqual([
      ["pi-coffee-toggle", { version: 1, enabled: false, sessionId: "session-a" }],
    ]);
  });
});
