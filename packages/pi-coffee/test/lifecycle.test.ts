import { syncBuiltinESMExports } from "node:module";
import { afterEach, describe, expect, test, vi } from "vitest";
import { CaffeinateProcessError } from "../coffee-lifecycle";
import coffee from "../index";
import { runtime } from "./support/runtime";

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

function cleanup() {
  for (const r of registrations.splice(0)) {
    r.close();
    for (const child of r.children) {
      if (!child.exitOnStop && child.live) {
        child.emit(exited(null, "SIGTERM"));
      }
    }
    expect(r.children.filter((child) => child.live)).toStrictEqual([]);
  }
}

function invalidate(r: ReturnType<typeof runtime>, invalidated: boolean) {
  if (invalidated) {
    r.invalidate();
  }
}

const cancelHandoff = {
  [settle]: (r: ReturnType<typeof runtime>) => {
    r.event(settle);
  },
  [shutdown]: (r: ReturnType<typeof runtime>) => {
    r.event(shutdown);
  },
  off: async (r: ReturnType<typeof runtime>) => r.command("off"),
};

describe("Coffee command and hold ownership", () => {
  afterEach(cleanup);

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

  test("on macOS the entry point holds caffeinate for this process until settlement, with no idle timer", () => {
    const platform = process.platform;
    const r = runtime();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const interval = vi.spyOn(globalThis, "setInterval");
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
      expect(interval).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(2000);
      r.event("agent_end");
      expect(kill.mock.calls).toStrictEqual([]);
      r.event(settle);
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
    expect(Object.keys(r.handlers).toSorted()).toStrictEqual([settle, start, shutdown]);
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
    expect(r.children).toStrictEqual([]);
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

  test("turning off releases only its own hold and idle on waits for work", async () => {
    const a = setup();
    const b = setup();
    a.event(start);
    b.event(start);
    await a.command("off");
    await a.command("off");
    a.event(start);
    a.event(settle);
    expect(a.children.map((c) => c.stops)).toStrictEqual([1]);
    expect(b.children.map((c) => c.stops)).toStrictEqual([0]);
    await a.command("on");
    a.event(compact);
    await a.command("on");
    expect(a.children).toHaveLength(1);
    a.event(start);
    a.event(start);
    expect(a.children.map((c) => c.stops)).toStrictEqual([1, 0]);
    expect(a.notices).toStrictEqual([off, off, on, on]);
  });

  test("standalone compaction and enabling during it never acquire a hold", async () => {
    const r = setup();
    r.event(compact);
    await r.command("off");
    r.event(compact);
    await r.command("on");
    expect(r.children).toStrictEqual([]);
    expect(r.notices).toStrictEqual([off, on]);
    r.event(start);
    expect(r.children.map((c) => c.args)).toStrictEqual([["-i", "-s", "-w", "9876"]]);
  });

  test("settlement always releases and clears run state, even when context is invalidated", async () => {
    const r = setup();
    r.event(start);
    r.event("agent_end");
    r.event(compact);
    r.event(start);
    expect(r.children.map((c) => c.stops)).toStrictEqual([0]);
    r.invalidate();
    r.event(settle);
    r.event(settle);
    expect(r.children.map((c) => c.stops)).toStrictEqual([1]);
    expect(r.notices).toStrictEqual([]);
  });

  test("on acquires mid-run and duplicate on keeps the same hold", async () => {
    const r = setup();
    await r.command("off");
    r.event(start);
    expect(r.children).toStrictEqual([]);
    await r.command("on");
    await r.command("on");
    expect(r.children.map((c) => c.stops)).toStrictEqual([0]);
    r.event(settle);
    expect(r.children.map((c) => c.stops)).toStrictEqual([1]);
    expect(r.notices).toStrictEqual([off, on, on]);
  });

  test("shutdown stops once and permanently disables later work and on", async () => {
    const r = setup();
    r.event(start);
    r.event(shutdown);
    expect(r.children.map((c) => c.stops)).toStrictEqual([1]);
    r.event(compact);
    r.event(start);
    await r.command("on");
    r.event(shutdown);
    expect(r.children.map((c) => c.stops)).toStrictEqual([1]);
  });

  test("an idle registration can shut down with no hold", () => {
    const r = setup();
    r.event(shutdown);
    expect([r.children, r.notices]).toStrictEqual([[], []]);
  });

  test("a synchronous stop exit is quiet and late notices cannot stop the successor", async () => {
    const r = setup();
    r.event(start);
    await r.command("off");
    expect(r.children.map((c) => c.stops)).toStrictEqual([1]);
    await r.command("on");
    r.children[0]?.emit(failed("stop", "EACCES"));
    r.children[0]?.emit(exited(1));
    expect(r.children.map((c) => c.stops)).toStrictEqual([1, 0]);
    r.event(settle);
    expect(r.children.map((c) => c.stops)).toStrictEqual([1, 1]);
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
      expect(r.children).toHaveLength(1);
      r.event(start);
      const retired = r.children[1];
      r.event(settle);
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
      expect(r.children.map((c) => c.stops)).toStrictEqual([0, 1, 0]);
      r.event(settle);
      expect(r.children.map((c) => c.stops)).toStrictEqual([0, 1, 1]);
      assertStartFailureNotices(r, hasUI);
    },
  );

  test.each([
    { code: 0, signal: null, outcome: "exit code 0" },
    { code: 3, signal: null, outcome: "exit code 3" },
    { code: null, signal: "SIGKILL" as const, outcome: "signal SIGKILL" },
    { code: null, signal: null, outcome: "exit code unknown" },
  ])(
    "an unexpected $outcome warns once; only a later start acquires again",
    async ({ code, signal, outcome }) => {
      const r = setup();
      r.event(start);
      r.children[0]?.emit(exited(code, signal));
      r.children[0]?.emit(exited(code, signal));
      r.event(compact);
      await r.command("on");
      await r.command("off");
      await r.command("on");
      expect(r.children.map((c) => c.stops)).toStrictEqual([0]);
      expect(r.notices).toStrictEqual([
        [
          `Coffee: caffeinate stopped unexpectedly (${outcome}). Sleep is allowed until the next agent run.`,
          "warning",
        ],
        on,
        off,
        on,
      ]);
      r.event(settle);
      r.event(start);
      expect(r.children.map((c) => c.stops)).toStrictEqual([0, 0]);
      expect(r.children.map((c) => c.live)).toStrictEqual([false, true]);
    },
  );

  test("new work waits for a stopping child to exit and inherits no stale notices", () => {
    const r = setup({ delayedExit: true });
    r.event(start);
    const [stopping] = r.children;
    r.event(settle);
    r.event(start);
    r.event(start);
    expect(r.children.map((c) => c.stops)).toStrictEqual([1]);
    expect(r.children.map((c) => c.live)).toStrictEqual([true]);
    stopping?.emit(exited(null, "SIGTERM"));
    stopping?.emit(exited(1));
    expect(r.children.map((c) => c.stops)).toStrictEqual([1, 0]);
    expect(r.children.map((c) => c.live)).toStrictEqual([false, true]);
    expect(r.notices).toStrictEqual([]);
  });

  test.each([
    { cancel: settle, notices: [] },
    { cancel: shutdown, notices: [] },
    { cancel: "off", notices: [off] },
  ] as const)("a queued handoff is cancelled by $cancel", async ({ cancel, notices }) => {
    const r = setup({ delayedExit: true });
    r.event(start);
    const [stopping] = r.children;
    r.event(settle);
    r.event(start);
    await cancelHandoff[cancel](r);
    stopping?.emit(exited(null, "SIGTERM"));
    expect(r.children.map((c) => c.stops)).toStrictEqual([1]);
    expect(r.children.map((c) => c.live)).toStrictEqual([false]);
    expect(r.notices).toStrictEqual(notices);
  });

  test.each(["EAGAIN", "E2BIG", "EACCES"])(
    "start failure %s never retries on an on command, but a later agent_start can retry",
    async (code) => {
      const r = setup();
      r.event(start);
      r.children[0]?.emit(failed("start", code));
      r.children[0]?.emit(failed("start", code));
      await r.command("on");
      expect(r.children.map((c) => c.live)).toStrictEqual([false]);
      expect(r.notices).toStrictEqual([
        [
          `Coffee: Could not start caffeinate (${code}). Sleep is allowed until the next agent run.`,
          "error",
        ],
        on,
      ]);
      r.event(start);
      expect(r.children.map((c) => c.live)).toStrictEqual([false, true]);
    },
  );

  test("a start failure while stopping clears the way for queued work without a warning", async () => {
    const r = setup({ delayedExit: true });
    r.event(start);
    await r.command("off");
    await r.command("on");
    expect(r.children.map((c) => c.stops)).toStrictEqual([1]);
    r.children[0]?.emit(failed("start", "EAGAIN"));
    expect(r.children.map((c) => c.live)).toStrictEqual([false, true]);
    expect(r.notices).toStrictEqual([off, on]);
  });

  test("enabling during standalone compaction cannot queue work behind a stopping child", async () => {
    const r = setup({ delayedExit: true });
    r.event(start);
    r.event(settle);
    r.event(compact);
    await r.command("on");
    r.children[0]?.emit(exited(null, "SIGTERM"));
    expect(r.children.map((c) => c.stops)).toStrictEqual([1]);
    expect(r.notices).toStrictEqual([on]);
  });

  test.each([failed("start", "EAGAIN"), exited(0)])(
    "an asynchronous terminal notice after session replacement is quiet",
    (notice) => {
      const r = setup();
      r.event(start);
      r.invalidate();
      r.children[0]?.emit(notice);
      expect(r.children).toHaveLength(1);
      expect(r.notices).toStrictEqual([]);
    },
  );

  test("headless unexpected exit does not restart or notify", () => {
    const r = setup({ hasUI: false });
    r.event(start);
    r.children[0]?.emit(exited(0));
    expect(r.children.map((c) => c.stops)).toStrictEqual([0]);
    expect(r.notices).toStrictEqual([]);
  });

  test.each([
    {
      hasUI: true,
      invalidated: false,
      notices: [
        [
          "Coffee: Could not stop caffeinate (EPERM). It may keep the Mac awake until Pi exits.",
          "error",
        ],
      ],
    },
    { hasUI: true, invalidated: true, notices: [] },
    { hasUI: false, invalidated: false, notices: [] },
  ])(
    "a stop error is not an exit and does not drop ownership (UI $hasUI, invalidated $invalidated)",
    ({ hasUI, invalidated, notices }) => {
      const r = setup({ hasUI });
      r.event(start);
      invalidate(r, invalidated);
      r.children[0]?.emit(failed("stop", "EPERM"));
      expect(r.notices).toStrictEqual(notices);
      r.event(start);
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
  afterEach(cleanup);

  test("saved off suppresses the first start after reopening before any command", async () => {
    const original = setup();
    await original.command("off");
    expect(original.writes).toStrictEqual([
      ["pi-coffee-toggle", { version: 1, enabled: false, sessionId: "session-a" }],
    ]);
    const reopened = setup({ rows: [savedOff] });
    reopened.event(start);
    expect([reopened.children, reopened.writes, reopened.notices]).toStrictEqual([[], [], []]);
    await reopened.command("");
    expect(reopened.children.map((c) => c.stops)).toStrictEqual([0]);
    expect(reopened.notices).toStrictEqual([on]);
    expect(reopened.writes).toStrictEqual([
      ["pi-coffee-toggle", { version: 1, enabled: true, sessionId: "session-a" }],
    ]);
  });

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
