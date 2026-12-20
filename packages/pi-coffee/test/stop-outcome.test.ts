import { ChildProcess } from "node:child_process";
import { afterEach, assert, beforeEach, describe, expect, test, vi } from "vitest";
import { caffeinateSpawner } from "../caffeinate-process";
import { registerCoffee } from "../coffee-lifecycle";
import { fakeClock, fakePi } from "./fake-pi";

const stopError = {
  message: "Coffee: Could not stop caffeinate (EPERM). It may keep the Mac awake until Pi exits.",
  level: "error",
};

function childWithDeniedSignals(...denied: Array<NodeJS.Signals>) {
  const child = new ChildProcess();
  Object.defineProperty(child, "pid", { value: 42 });
  const reject = () =>
    child.emit(
      "error",
      Object.assign(new Error("private cause"), { syscall: "kill", code: "EPERM" }),
    );
  const kill = vi.spyOn(child, "kill").mockImplementation((signal) => {
    if (denied.some((value) => value === signal)) {
      reject();
      return false;
    }
    return true;
  });

  return { child, kill, reject };
}

describe("caffeinate shutdown", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test.each([
    { denied: ["SIGTERM", "SIGKILL"], errors: [stopError] },
    { denied: ["SIGTERM"], errors: [] },
    { denied: ["SIGKILL"], errors: [stopError] },
  ] as const)(
    "reports only a failed final attempt when $denied are denied",
    async ({ denied, errors }) => {
      const pi = fakePi();
      const clock = fakeClock();
      const old = childWithDeniedSignals(...denied);
      const successor = childWithDeniedSignals();
      const children = [old.child, successor.child];
      registerCoffee(pi.pi, {
        platform: "darwin",
        processIdCaffeinateExitsWith: 123,
        spawnCaffeinate: caffeinateSpawner("unused", 1000, () => {
          const child = children.shift();
          assert(child);
          return child;
        }),
        every: clock.every,
      });
      pi.setIdle(false);
      await pi.emit("agent_start");
      await pi.command("off");
      await pi.command("on");
      expect(pi.notifications.map(({ level }) => level)).toStrictEqual(["info", "info"]);
      expect(old.kill.mock.calls).toStrictEqual([["SIGTERM"]]);
      vi.runAllTimers();
      expect(old.kill.mock.calls).toStrictEqual([["SIGTERM"], ["SIGKILL"]]);
      old.reject();
      old.child.emit("exit", null, "SIGKILL");
      await pi.emit("agent_start");
      expect(pi.notifications.slice(2)).toStrictEqual(errors);
      expect([...clock.active]).toStrictEqual([clock.scheduled[1]]);
      expect(successor.kill).not.toHaveBeenCalled();
    },
  );

  test("the child holds neither standard streams nor the Pi event loop open", () => {
    const { child } = childWithDeniedSignals();
    const unref = vi.spyOn(child, "unref");
    const start = vi.fn<NonNullable<Parameters<typeof caffeinateSpawner>[2]>>(() => child);
    caffeinateSpawner("unused", 1000, start)([]);
    expect(start.mock.calls[0]?.[2].stdio).toBe("ignore");
    expect(unref).toHaveBeenCalledOnce();
  });

  test("a direct stop still reports denial through the ordinary notice listener", () => {
    const { child } = childWithDeniedSignals("SIGKILL");
    const adapter = caffeinateSpawner("unused", 1000, () => child)([]);
    const listener = vi.fn<Parameters<typeof adapter.onNotice>[0]>();
    adapter.onNotice(listener);
    adapter.stop();
    vi.runAllTimers();
    expect(listener.mock.calls).toMatchObject([
      [{ _tag: "failed", error: { operation: "stop", code: "EPERM" } }],
    ]);
  });

  test("repeated stop and exit during grace need no further signals", () => {
    const { child, kill } = childWithDeniedSignals();
    const adapter = caffeinateSpawner("unused", 1000, () => child)([]);
    adapter.stop();
    adapter.stop();
    Object.defineProperty(child, "signalCode", { value: "SIGTERM" });
    child.emit("exit", null, "SIGTERM");
    vi.runAllTimers();
    expect(kill.mock.calls).toStrictEqual([["SIGTERM"]]);
  });
});
