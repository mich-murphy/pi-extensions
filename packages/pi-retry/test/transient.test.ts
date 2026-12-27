import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { USAGE_LIMIT_CHANNEL } from "../../shared/usage-limit";
import { registerRetry } from "../retry";
import type { RetrySettingsInput } from "../retry";
import { assistantEntry, fakePi, userEntry } from "./fake-pi";

const RETRY_TYPE = "retry";
const MINUTE = 60_000;

function harness(session?: SessionManager) {
  const pi = fakePi("tui", {}, session);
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
  test("a saved off applies from the first failure after the extension is registered again", async () => {
    const session = SessionManager.inMemory("/repo", { id: "session-a" });
    await harness(session).command("off");

    const reloaded = harness(session);

    expect(fail(reloaded)).toBeUndefined();
    expect(reloaded.timerCount()).toBe(0);
  });

  test("omits the failed attempt, shows the retry, and resumes after the delay", () => {
    const pi = harness();

    expect(fail(pi)).toStrictEqual({
      entries: [{ type: "context_edit", targetId: "a1", replacement: null }],
    });
    expect(pi.notifications).toStrictEqual([
      {
        message: "Provider error. Retry planned for t+1m (attempt 1); `/retry off` cancels.",
        level: "warning",
      },
    ]);
    expect(pi.widgetText(RETRY_TYPE)).toBe(
      "⏸ Provider error · attempt 1 · target t+1m · /retry off to cancel",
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

  test("submits a retry announced inside the window at the announced time", () => {
    const pi = fakePi("tui", {
      piRetry: { transient: { delaysMinutes: [1.5], windowMinutes: 1.75 } },
    });
    registerRetry(pi.pi, pi.deps);

    expect(fail(pi)).toBeDefined();
    expect(pi.notifications.at(-1)?.message).toBe(
      "Provider error. Retry planned for t+1.5m (attempt 1); `/retry off` cancels.",
    );
    pi.advanceTo(MINUTE);
    pi.advanceTo(2 * MINUTE);

    expect(pi.sentTimes).toStrictEqual([1.5 * MINUTE]);
    expect(pi.notifications.some(({ message }) => message.includes("persists"))).toBe(false);
    expect(pi.timerCount()).toBe(0);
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

function failOnUsageLimit(pi: ReturnType<typeof harness>, resetsAt: number) {
  pi.startRun();
  pi.publish(USAGE_LIMIT_CHANNEL, { provider: "claude", resetsAt });

  return pi.settle("error", [userEntry("u1"), assistantEntry("a1", "error")]);
}

describe("a transient failure after a usage-limit wait", () => {
  test("starts a fresh window and attempt count once the wait resumes", () => {
    const pi = harness();
    expect(fail(pi)).toBeDefined();
    pi.advanceTo(MINUTE);
    expect(pi.sent).toHaveLength(1);
    expect(failOnUsageLimit(pi, 241 * MINUTE)).toBeDefined();
    pi.advanceTo(241 * MINUTE);
    expect(pi.sent).toHaveLength(2);

    expect(fail(pi)).toStrictEqual({
      entries: [{ type: "context_edit", targetId: "a1", replacement: null }],
    });
    expect(pi.notifications.at(-1)).toStrictEqual({
      message: "Provider error. Retry planned for t+242m (attempt 1); `/retry off` cancels.",
      level: "warning",
    });
    expect(pi.timerCount()).toBe(1);
  });

  test("starts a fresh window when another run replaces the pending wait", () => {
    const pi = harness();
    expect(fail(pi)).toBeDefined();
    pi.advanceTo(MINUTE);
    expect(failOnUsageLimit(pi, 241 * MINUTE)).toBeDefined();
    pi.advanceTo(125 * MINUTE);
    pi.input("extension");

    expect(fail(pi)).toBeDefined();
    expect(pi.notifications.at(-1)).toStrictEqual({
      message: "Provider error. Retry planned for t+126m (attempt 1); `/retry off` cancels.",
      level: "warning",
    });
    expect(pi.timerCount()).toBe(1);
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
  test.each<readonly [RetrySettingsInput]>([[[]], [null], [undefined], [false], ["settings"]])(
    "uses defaults for a non-object root: %j",
    (settings) => {
      const pi = harness();
      pi.setSettings(settings);
      const clock = { now: 0 };

      const delays = Array.from({ length: 8 }, () => failAndResume(pi, clock));

      expect(delays).toStrictEqual([1, 2, 5, 10, 15, 15, 15, 15]);
      expect(fail(pi)).toBeUndefined();
      expect(pi.notifications.some(({ message }) => message.startsWith("Invalid piRetry"))).toBe(
        false,
      );
    },
  );

  test("positive delays may contain unoccupied array slots", () => {
    const delaysMinutes = [1, 2];
    delaysMinutes.length = 3;
    const pi = harness();
    pi.setSettings({ piRetry: { transient: { delaysMinutes } } });
    const clock = { now: 0 };

    expect(failAndResume(pi, clock)).toBe(1);
    expect(failAndResume(pi, clock)).toBe(2);
    expect(fail(pi)).toStrictEqual({
      entries: [{ type: "context_edit", targetId: "a1", replacement: null }],
    });
    expect(pi.notifications.at(-1)).toStrictEqual({
      message: "Provider error. Retry planned for t+3m (attempt 3); `/retry off` cancels.",
      level: "warning",
    });
    expect(pi.notifications.some(({ message }) => message.startsWith("Invalid piRetry"))).toBe(
      false,
    );
  });

  test.each<readonly [string, RetrySettingsInput]>([
    ["piRetry is not an object", { piRetry: true }],
    ["piRetry is a function", { piRetry: () => ({}) }],
    ["transient is not an object", { piRetry: { transient: [] } }],
    ["maxAttempts is zero", { piRetry: { transient: { maxAttempts: 0 } } }],
    ["autoResume.transient is invalid", { autoResume: { transient: { maxAttempts: 0 } } }],
  ])("rejects settings when %s", (_case, settings) => {
    const pi = harness();
    pi.setSettings(settings);

    expect(fail(pi)).toStrictEqual({
      entries: [{ type: "context_edit", targetId: "a1", replacement: null }],
    });
    expect(pi.notifications).toStrictEqual([
      {
        message: "Invalid piRetry.transient settings; using the defaults.",
        level: "warning",
      },
      {
        message: "Provider error. Retry planned for t+1m (attempt 1); `/retry off` cancels.",
        level: "warning",
      },
    ]);
  });
});
