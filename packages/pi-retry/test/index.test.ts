import { afterEach, describe, expect, test, vi } from "vitest";
import { RETRY_WAIT_CHANNEL } from "../../shared/retry-wait";
import { USAGE_LIMIT_CHANNEL } from "../../shared/usage-limit";
import piRetry from "../index";
import { assistantEntry, fakePi } from "./fake-pi";

const CHECK_INTERVAL_MS = 60_000;
const waitNotice = (waiting: boolean) => ({ channel: RETRY_WAIT_CHANNEL, data: { waiting } });

function localLabel(time: number): string {
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(time);
}

describe("extension factory", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  test("announces waits and their cancellation without announcing exhausted attempts", async () => {
    vi.useFakeTimers({ now: 0 });
    vi.spyOn(Math, "random").mockReturnValue(0);
    const pi = fakePi();
    piRetry(pi.pi);
    const schedule = () => {
      pi.startRun();
      pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: 2 * CHECK_INTERVAL_MS });
      pi.settle("error", [assistantEntry("limit", "error")]);
    };
    const closed = [waitNotice(true), waitNotice(false)];

    schedule();
    expect(pi.emitted).toStrictEqual([waitNotice(true)]);
    await pi.command("off");
    expect(pi.emitted).toStrictEqual(closed);
    await pi.command("on");
    schedule();
    pi.input("rpc");
    expect(pi.emitted).toStrictEqual([...closed, ...closed]);
    schedule();
    pi.navigateTree();
    expect(pi.emitted).toStrictEqual([...closed, ...closed, ...closed]);
    schedule();
    pi.shutdown();
    const cancelled = [...closed, ...closed, ...closed, ...closed];
    expect(pi.emitted).toStrictEqual(cancelled);

    pi.setSettings({ piRetry: { transient: { maxAttempts: 1, delaysMinutes: [1] } } });
    pi.startRun();
    pi.settle("error", [assistantEntry("first", "error", "Connection error.")]);
    expect(pi.emitted).toStrictEqual([...cancelled, waitNotice(true)]);
    vi.advanceTimersByTime(CHECK_INTERVAL_MS);
    expect(pi.sent).toHaveLength(1);
    pi.startRun();
    pi.settle("error", [assistantEntry("second", "error", "Connection error.")]);
    expect(pi.emitted).toStrictEqual([...cancelled, ...closed]);
  });

  test("requests one retry when the timer reaches the reset", () => {
    vi.useFakeTimers({ now: 0 });
    vi.spyOn(Math, "random").mockReturnValue(0);
    const pi = fakePi();
    piRetry(pi.pi);
    pi.startRun();
    pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: 2 * CHECK_INTERVAL_MS });
    pi.settle("error", [assistantEntry("a1", "error")]);

    vi.advanceTimersByTime(CHECK_INTERVAL_MS);
    expect(pi.sent).toHaveLength(0);
    vi.advanceTimersByTime(CHECK_INTERVAL_MS);
    const reset = localLabel(2 * CHECK_INTERVAL_MS);
    expect(pi.sent).toStrictEqual([
      {
        message: {
          customType: "retry",
          content: `Retried after the usage limit reset at ${reset}`,
          display: true,
        },
        options: { triggerTurn: true },
      },
    ]);

    vi.advanceTimersByTime(CHECK_INTERVAL_MS * 10);
    expect(pi.sent).toHaveLength(1);
  });

  test("clears scheduled retries on tree navigation and shutdown", () => {
    vi.useFakeTimers({ now: 0 });
    vi.spyOn(Math, "random").mockReturnValue(0);
    const pi = fakePi();
    piRetry(pi.pi);

    const schedule = () => {
      pi.startRun();
      pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: 2 * CHECK_INTERVAL_MS });
      pi.settle("error", [assistantEntry("a1", "error")]);
      expect(vi.getTimerCount()).toBe(1);
    };

    schedule();
    pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: 2 * CHECK_INTERVAL_MS });
    pi.navigateTree();
    expect(vi.getTimerCount()).toBe(0);
    expect(pi.settle("error", [assistantEntry("a1", "error")])).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    schedule();
    pi.shutdown();
    pi.shutdown();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10 * CHECK_INTERVAL_MS);
    expect(pi.sent).toHaveLength(0);
  });

  test("resumes once after rounding the reset and adding jitter", () => {
    vi.useFakeTimers({ now: 0 });
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const pi = fakePi();
    piRetry(pi.pi);
    pi.startRun();
    pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: 1.5 * CHECK_INTERVAL_MS });
    pi.settle("error", [assistantEntry("a1", "error")]);

    vi.advanceTimersToNextTimer();
    expect(Date.now()).toBe(CHECK_INTERVAL_MS);
    vi.advanceTimersByTime(1.5 * CHECK_INTERVAL_MS - 1);
    expect(pi.sent).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(pi.sent).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each([
    ["a transient retry", null, 1000, 61_000, 61_000],
    ["a reset two minutes old", { resetsAt: 1000 }, 121_000, 181_000, 211_000],
  ] as const)("%s shows a minute it never resumes before", (_case, notice, now, shown, due) => {
    vi.stubEnv("TZ", "Etc/UTC");
    vi.useFakeTimers({ now });
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const pi = fakePi();
    piRetry(pi.pi);
    pi.startRun();
    pi.publish(USAGE_LIMIT_CHANNEL, notice);
    pi.settle("error", [assistantEntry("a1", "error", "Connection error.")]);
    const minute = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
    expect(pi.notifications.at(-1)?.message).toContain(` ${minute.format(shown)} UTC`);
    vi.advanceTimersByTime(due - now - 1);
    expect(pi.sent).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(pi.sent).toHaveLength(1);
  });

  test("a transient retry waits once, by elapsed time, when the wall clock jumps past its window", () => {
    vi.useFakeTimers({ now: 1000 });
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const pi = fakePi();
    piRetry(pi.pi);
    pi.startRun();
    pi.settle("error", [assistantEntry("a1", "error", "Connection error.")]);
    vi.setSystemTime(180 * CHECK_INTERVAL_MS);
    vi.advanceTimersToNextTimer();
    expect(Date.now()).toBe(181 * CHECK_INTERVAL_MS);
    expect(pi.sent).toHaveLength(1);
  });

  test("after resuming, names the minute of a reset that had already passed", () => {
    vi.stubEnv("TZ", "Etc/UTC");
    vi.useFakeTimers({ now: 121_000 });
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const pi = fakePi();
    piRetry(pi.pi);
    pi.startRun();
    pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: 1000 });
    pi.settle("error", [assistantEntry("a1", "error")]);
    vi.advanceTimersByTime(90_000);
    expect(pi.sent[0]?.message.content).toBe(
      `Retried after the usage limit reset at ${localLabel(60_000)}`,
    );
  });

  test("shows the rounded reset minute, not the later jittered resume time", () => {
    vi.stubEnv("TZ", "Etc/UTC");
    vi.useFakeTimers({ now: 0 });
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const pi = fakePi();
    piRetry(pi.pi);
    const resetMinute = 2 * CHECK_INTERVAL_MS;
    const label = localLabel(resetMinute);
    pi.startRun();
    pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: 1.5 * CHECK_INTERVAL_MS });
    pi.settle("error", [assistantEntry("a1", "error")]);

    expect(pi.notifications.at(-1)?.message).toContain(`planned for ${label};`);
    expect(pi.widgetText("retry")).toContain(`target ${label} ·`);
    vi.advanceTimersByTime(resetMinute);
    expect(pi.sent).toStrictEqual([]);
    vi.advanceTimersByTime(0.5 * CHECK_INTERVAL_MS);
    expect(pi.sent).toHaveLength(1);
    expect(pi.sent[0]?.message.content).toBe(`Retried after the usage limit reset at ${label}`);
  });

  test.each<readonly [string, (pi: ReturnType<typeof fakePi>) => Promise<void>]>([
    [
      "shutdown",
      async (pi) => {
        pi.shutdown();
      },
    ],
    [
      "a new run",
      async (pi) => {
        pi.startRun();
      },
    ],
    [
      "a new prompt",
      async (pi) => {
        pi.input("interactive");
      },
    ],
    [
      "tree navigation",
      async (pi) => {
        pi.navigateTree();
      },
    ],
    [
      "/retry off",
      async (pi) => {
        await pi.command("off");
      },
    ],
  ])("clears the due-time timer on %s", async (_case, stop) => {
    vi.useFakeTimers({ now: 0 });
    vi.spyOn(Math, "random").mockReturnValue(0);
    const pi = fakePi();
    piRetry(pi.pi);
    pi.startRun();
    pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: 2.5 * CHECK_INTERVAL_MS });
    pi.settle("error", [assistantEntry("a1", "error")]);
    vi.advanceTimersByTime(2 * CHECK_INTERVAL_MS);
    expect(vi.getTimerCount()).toBe(1);

    await stop(pi);

    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10 * CHECK_INTERVAL_MS);
    expect(pi.sent).toHaveLength(0);
  });

  test("print mode handles the maximum accepted reset in a positive zone", () => {
    vi.stubEnv("TZ", "Asia/Tokyo");
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const pi = fakePi("print");
    piRetry(pi.pi);
    pi.startRun();
    pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: 8_640_000_000_000_000 });
    expect(() => pi.settle("error", [assistantEntry("a1", "error")])).not.toThrow();
    expect(write).toHaveBeenCalledWith("Usage limit resets at +275760-09-13T00:00:00.000Z\n");
  });

  test("prints a reset more than 24 h out using its local offset on stderr", () => {
    vi.stubEnv("TZ", "Australia/Melbourne");
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 1) });
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const pi = fakePi("print");
    piRetry(pi.pi);
    pi.startRun();
    pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: Date.parse("2026-12-19T02:40:00Z") });
    pi.settle("error", [assistantEntry("a1", "error")]);

    expect(write).toHaveBeenCalledWith("Usage limit resets at 2026-12-19T13:40:00.000+11:00\n");
  });
});
