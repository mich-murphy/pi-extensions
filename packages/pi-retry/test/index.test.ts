import { afterEach, describe, expect, test, vi } from "vitest";
import { USAGE_LIMIT_CHANNEL } from "../../shared/usage-limit";
import piRetry from "../index";
import { assistantEntry, fakePi } from "./fake-pi";

const CHECK_INTERVAL_MS = 60_000;

describe("extension factory", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test("requests one retry when the timer reaches the reset", () => {
    vi.useFakeTimers({ now: 0 });
    const pi = fakePi();
    piRetry(pi.pi);
    pi.startRun();
    pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: 2 * CHECK_INTERVAL_MS });
    pi.settle("error", [assistantEntry("a1", "error")]);

    vi.advanceTimersByTime(CHECK_INTERVAL_MS);
    expect(pi.sent).toHaveLength(0);
    vi.advanceTimersByTime(CHECK_INTERVAL_MS);
    const reset = new Date(2 * CHECK_INTERVAL_MS).toLocaleTimeString(undefined, {
      hour: "numeric",
      minute: "2-digit",
    });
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

  test("resumes at the reset time inside the last check interval", () => {
    vi.useFakeTimers({ now: 0 });
    const pi = fakePi();
    piRetry(pi.pi);
    pi.startRun();
    pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: 1.5 * CHECK_INTERVAL_MS });
    pi.settle("error", [assistantEntry("a1", "error")]);

    vi.advanceTimersByTime(1.5 * CHECK_INTERVAL_MS - 1);
    expect(pi.sent).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(pi.sent).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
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

  test("prints the reset time on stderr in print mode", () => {
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const pi = fakePi("print");
    piRetry(pi.pi);
    pi.startRun();
    pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: 0 });
    pi.settle("error", [assistantEntry("a1", "error")]);

    expect(write).toHaveBeenCalledWith("Usage limit resets at 1970-01-01T00:00:00.000Z\n");
  });
});
