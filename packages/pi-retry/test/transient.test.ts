import { describe, expect, test } from "vitest";
import {
  RETRY_TYPE,
  CHECK_INTERVAL_MS,
  DEFAULT_TRANSIENT_SETTINGS,
  readTransientSettings,
  registerRetry,
} from "../retry";
import { assistantEntry, fakePi, userEntry } from "./fake-pi";

const MINUTE = CHECK_INTERVAL_MS;

function harness() {
  const pi = fakePi("tui", {});
  registerRetry(pi.pi, pi.deps);

  return pi;
}

function fail(pi: ReturnType<typeof harness>) {
  pi.startRun();

  return pi.settle("error", [userEntry("u1"), assistantEntry("a1", "error", "Connection error.")]);
}

function failAndResume(pi: ReturnType<typeof harness>, clock: { now: number }): number | undefined {
  const sentBefore = pi.sent.length;

  if (fail(pi) === undefined) {
    return undefined;
  }

  for (let minute = 1; minute <= 60; minute += 1) {
    pi.advanceTo(clock.now + minute * MINUTE);

    if (pi.sent.length > sentBefore) {
      clock.now += minute * MINUTE;

      return minute;
    }
  }

  throw new Error("wait never resumed");
}

describe("retrying a transient failure", () => {
  test("omits the failed attempt, shows the retry, and resumes after the delay", () => {
    const pi = harness();

    expect(fail(pi)).toStrictEqual({
      entries: [{ type: "context_edit", targetId: "a1", replacement: null }],
    });
    expect(pi.notifications).toStrictEqual([
      {
        message: "Provider error. Pi will retry at t+1m (attempt 1); `/retry off` cancels.",
        level: "warning",
      },
    ]);
    expect(pi.widgetText(RETRY_TYPE)).toBe(
      "⏸ Provider error · attempt 1 · retry at t+1m · /retry off to cancel",
    );

    pi.advanceTo(MINUTE - 1);
    expect(pi.sent).toStrictEqual([]);
    pi.advanceTo(MINUTE);
    expect(pi.sent).toStrictEqual([
      {
        message: {
          customType: RETRY_TYPE,
          content: "Retried after a transient provider error (attempt 1)",
          display: true,
        },
        options: { triggerTurn: true },
      },
    ]);
    expect(pi.timerCount()).toBe(0);
    expect(pi.widgetText(RETRY_TYPE)).toBeUndefined();
  });

  test("backs off 1, 2, 5, 10, 15, 15 minutes and stops at the two-hour window", () => {
    const pi = harness();
    const clock = { now: 0 };

    const delays = Array.from({ length: 8 }, () => failAndResume(pi, clock));

    expect(delays).toStrictEqual([1, 2, 5, 10, 15, 15, 15, 15]);
    expect(fail(pi)).toBeUndefined();
    expect(pi.notifications.at(-1)).toStrictEqual({
      message: "Provider error persists after 8 automatic retries. Send a message to continue.",
      level: "warning",
    });
    expect(pi.timerCount()).toBe(0);
  });
});

describe("cancelling a transient wait", () => {
  test("/retry off stops later transient waits", async () => {
    const pi = harness();

    await pi.command("off");

    expect(fail(pi)).toBeUndefined();
    expect(pi.timerCount()).toBe(0);
  });
});

describe("piRetry.transient settings", () => {
  test.each([[[]], [null], [undefined], [false], ["settings"]])(
    "uses defaults for a non-object root: %j",
    (settings) => {
      expect(readTransientSettings(settings)).toStrictEqual(DEFAULT_TRANSIENT_SETTINGS);
    },
  );

  test("positive delays may contain unoccupied array slots", () => {
    const delaysMinutes = [1, 2];
    delaysMinutes.length = 3;

    expect(readTransientSettings({ piRetry: { transient: { delaysMinutes } } })).toStrictEqual({
      ...DEFAULT_TRANSIENT_SETTINGS,
      delaysMinutes,
    });
  });

  test.each([
    ["piRetry is not an object", { piRetry: true }],
    ["piRetry is a function", { piRetry: () => ({}) }],
    ["transient is not an object", { piRetry: { transient: [] } }],
    ["maxAttempts is zero", { piRetry: { transient: { maxAttempts: 0 } } }],
    ["autoResume.transient is invalid", { autoResume: { transient: { maxAttempts: 0 } } }],
  ])("rejects settings when %s", (_case, settings) => {
    expect(readTransientSettings(settings)).toBeUndefined();
  });
});
