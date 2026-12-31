import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, TuiAltScreen } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import retry from "../index";
import { registerRetry } from "../retry";
import type { RetryHandlers, RetryContext, RetrySettingsInput } from "../retry";
import { assistantEntry, fakePi, userEntry } from "./fake-pi";
import { closeTurn, fail, pending, scenario } from "./support/scenario";

const edit = { entries: [{ type: "context_edit", targetId: "a1", replacement: null }] };

describe("usage limit clock", () => {
  test.each([
    ["a reset just below 24 hours", 0, 86_385_000, 0.75, 86_400_000, 86_445_000, 86_400_000],
    ["a reset exactly 24 hours away", 0, 86_400_000, 0.75, 86_400_000, 86_445_000, 86_400_000],
    ["a reset exactly two minutes stale", 120_000, 0, 0, 180_000, 180_000, 0],
    ["a reset at the present instant", 120_000, 120_000, 0, 180_000, 180_000, 120_000],
    ["an unaligned past reset", 121_000, 1000, 0.5, 181_000, 211_000, 60_000],
    ["an aligned future reset with no jitter", 0, 120_000, 0, 120_000, 120_000, 120_000],
    [
      "an unaligned future reset with half-minute jitter",
      0,
      90_000,
      0.5,
      120_000,
      150_000,
      120_000,
    ],
    ["a future reset with jitter near its upper end", 0, 1, 0.99995, 60_000, 119_997, 60_000],
    [
      "a past reset with jitter near its upper end",
      120_000,
      60_000,
      0.99995,
      180_000,
      239_997,
      60_000,
    ],
  ] as const)(
    "announces and dispatches %s",
    (_label, now, resetsAt, random, target, sendAt, resetLabel) => {
      const h = scenario("rpc", {}, random);
      h.tick(now);
      expect(fail(h, { provider: "claude", resetsAt }, "Invalid API key")).toStrictEqual(edit);
      expect(pending(h)).toStrictEqual([
        1,
        `⏸ Usage limit reached · target @${String(target)} · /retry off to cancel`,
      ]);
      expect(h.notifications).toStrictEqual([
        {
          message: `Usage limit reached. Retry planned for @${String(target)}; \`/retry off\` cancels.`,
          level: "warning",
        },
      ]);
      h.tick(now + 59_999);
      expect(h.sent).toStrictEqual([]);
      h.tick(sendAt - 1);
      expect(h.sent).toStrictEqual([]);
      expect(h.timerCount()).toBe(1);
      h.tick(sendAt);
      expect(h.sent).toStrictEqual([
        {
          message: {
            customType: "retry",
            content: `Retried after the usage limit reset at @${String(resetLabel)}`,
            display: true,
          },
          options: { triggerTurn: true },
        },
      ]);
      h.tick(sendAt + 600_000);
      expect(h.sentTimes).toStrictEqual([sendAt]);
      expect(h.submissions).toStrictEqual([{ timers: 0, widget: undefined }]);
      expect(pending(h)).toStrictEqual([0, undefined]);
      expect(h.appended).toStrictEqual([]);
    },
  );

  test.each([
    ["one millisecond outside the stale tolerance", 120_000, -1],
    ["one millisecond beyond 24 hours", 0, 86_400_001],
  ] as const)("does not fall back to transient retry %s", (_label, now, resetsAt) => {
    const h = scenario("tui", {}, 0.75);
    h.tick(now);
    expect(fail(h, { provider: "claude", resetsAt })).toBeUndefined();
    expect(pending(h)).toStrictEqual([0, undefined]);
    expect(h.notifications).toStrictEqual([]);
  });

  test.each([
    ["before the first check", "rpc", 59_999, 120_000, 60_000, 180_000],
    ["after the first check", "tui", 60_001, 120_000, 120_000, 240_000],
    [
      "more than 24 hours past an already accepted reset",
      "rpc",
      1000,
      86_600_001,
      60_000,
      86_660_001,
    ],
  ] as const)(
    "catches up on the next check after a wall jump %s",
    (_label, mode, jumpAt, jump, checkAt, wallAt) => {
      const h = scenario(mode);
      expect(fail(h, { resetsAt: 180_000 })).toStrictEqual(edit);
      h.tick(jumpAt);
      h.jumpWallBy(jump);
      h.tick(checkAt - 1);
      expect(h.sent).toStrictEqual([]);
      h.tick(checkAt);
      expect(h.sentTimes).toStrictEqual([wallAt]);
      expect(h.sent).toStrictEqual([
        {
          message: {
            customType: "retry",
            content: "Retried after the usage limit reset at @180000",
            display: true,
          },
          options: { triggerTurn: true },
        },
      ]);
      h.tick(checkAt + 600_000);
      expect(h.sentTimes).toStrictEqual([wallAt]);
      expect(pending(h)).toStrictEqual([0, undefined]);
    },
  );

  test.each([
    ["without a correction", 0, 120_000, 60_000],
    ["with a later forward correction", 90_000, 120_000, 150_000],
  ] as const)(
    "a rollback prevents a send at the original elapsed due time %s",
    (_label, correction, check, wallAt) => {
      const h = scenario();
      expect(fail(h, { resetsAt: 60_000 })).toStrictEqual(edit);
      h.tick(59_999);
      h.jumpWallBy(-60_000);
      h.tick(60_000);
      expect(h.sent).toStrictEqual([]);
      expect(pending(h)).toStrictEqual([
        1,
        "⏸ Usage limit reached · target @60000 · /retry off to cancel",
      ]);
      h.tick(60_001);
      h.jumpWallBy(correction);
      h.tick(check - 1);
      expect(h.sent).toStrictEqual([]);
      h.tick(check);
      expect(h.sent).toStrictEqual([
        {
          message: {
            customType: "retry",
            content: "Retried after the usage limit reset at @60000",
            display: true,
          },
          options: { triggerTurn: true },
        },
      ]);
      h.tick(check + 600_000);
      expect(h.sentTimes).toStrictEqual([wallAt]);
      expect(pending(h)).toStrictEqual([0, undefined]);
    },
  );
});

const first = {
  message: {
    customType: "retry",
    content: "Retried after a transient provider error (attempt 1)",
    display: true,
  },
  options: { triggerTurn: true },
};
const second = {
  message: {
    customType: "retry",
    content: "Retried after a transient provider error (attempt 2)",
    display: true,
  },
  options: { triggerTurn: true },
};
const gaveUp = "Provider error persists after 0 automatic retries. Send a message to continue.";

describe("transient backoff and elapsed deadlines", () => {
  test("replacement turns do not spend attempts, but sent retries still reach the cap", () => {
    const h = scenario("tui", {
      piRetry: { transient: { maxAttempts: 2, delaysMinutes: [1, 2] } },
    });
    expect(fail(h)).toStrictEqual(edit);
    h.tick(10_000);
    h.input("extension");
    expect(fail(h)).toStrictEqual(edit);
    h.tick(70_000);
    expect(h.sent).toStrictEqual([first]);

    expect(fail(h)).toStrictEqual(edit);
    h.tick(80_000);
    h.input("extension");
    expect(fail(h)).toStrictEqual(edit);
    h.tick(199_999);
    expect(h.sent).toStrictEqual([first]);
    h.tick(200_000);
    expect(h.sent.map(({ message }) => message.content)).toStrictEqual([
      first.message.content,
      "Retried after a transient provider error (attempt 2)",
    ]);
    expect(fail(h)).toBeUndefined();
    expect(h.notifications.at(-1)?.message).toContain("after 2 automatic retries");
    h.tick(1_000_000);
    expect(h.sentTimes).toStrictEqual([70_000, 200_000]);
  });

  test("replacing an unsent retry does not move the original time limit", () => {
    const h = scenario("rpc", {
      piRetry: { transient: { maxAttempts: 2, delaysMinutes: [1], windowMinutes: 1.1 } },
    });
    expect(fail(h)).toStrictEqual(edit);
    h.tick(10_000);
    h.input("extension");
    expect(fail(h)).toBeUndefined();
    expect(h.notifications.at(-1)?.message).toContain("after 0 automatic retries");
    h.tick(70_000);
    expect(h.sent).toStrictEqual([]);
  });

  test.each([
    ["omitted settings", {}, []],
    [
      "a positive infinite window",
      {
        piRetry: {
          transient: {
            enabled: false,
            delaysMinutes: [3],
            maxAttempts: 1,
            windowMinutes: Infinity,
          },
        },
      },
      [{ message: "Invalid piRetry.transient settings; using the defaults.", level: "warning" }],
    ],
  ] as const)(
    "uses every default for %s and warns only once about invalid settings",
    (_label, settings, invalidWarnings) => {
      const h = scenario("tui", settings);
      const times = [
        60_000, 180_000, 480_000, 1_080_000, 1_980_000, 2_880_000, 3_780_000, 4_680_000,
      ];
      for (const [index, due] of times.entries()) {
        expect(fail(h)).toStrictEqual(edit);
        expect(h.notifications.at(-1)).toStrictEqual({
          message: `Provider error. Retry planned for @${String(due)} (attempt ${String(index + 1)}); \`/retry off\` cancels.`,
          level: "warning",
        });
        h.tick(due - 1);
        expect(h.sent).toHaveLength(index);
        h.tick(due);
        expect(h.sent.at(-1)).toStrictEqual({
          message: {
            customType: "retry",
            content: `Retried after a transient provider error (attempt ${String(index + 1)})`,
            display: true,
          },
          options: { triggerTurn: true },
        });
        expect(h.sent).toHaveLength(index + 1);
        expect(pending(h)).toStrictEqual([0, undefined]);
      }
      expect(fail(h)).toBeUndefined();
      expect(h.notifications.at(-1)).toStrictEqual({
        message: "Provider error persists after 8 automatic retries. Send a message to continue.",
        level: "warning",
      });
      h.tick(10_000_000);
      expect(h.sentTimes).toStrictEqual(times);
      expect(pending(h)).toStrictEqual([0, undefined]);
      for (const [start, nextFailure, finish, amendment, sends] of [
        [10_000_000, 17_080_000, 17_200_000, edit, [10_060_000, 17_200_000]],
        [20_000_000, 27_080_001, 27_200_001, undefined, [20_060_000]],
      ] as const) {
        h.input("rpc");
        const count = h.sent.length;
        h.tick(start);
        expect(fail(h)).toStrictEqual(edit);
        h.tick(start + 60_000);
        h.tick(nextFailure);
        expect(fail(h)).toStrictEqual(amendment);
        h.tick(finish);
        expect(h.sentTimes.slice(count)).toStrictEqual(sends);
        expect(pending(h)).toStrictEqual([0, undefined]);
      }
      expect(h.notifications.slice(0, invalidWarnings.length)).toStrictEqual(invalidWarnings);
      expect(h.notifications).toHaveLength(13 + invalidWarnings.length);
    },
  );

  test.each([
    [
      "fractional delay exactly at window expiry",
      0.125,
      0.125,
      9,
      7500,
      "Provider error persists after 1 automatic retries. Send a message to continue.",
    ],
    [
      "last allowed attempt while there is window left",
      0.25,
      5,
      1,
      15_000,
      "Provider error persists after 1 automatic retries. Send a message to continue.",
    ],
  ] as const)("accepts the %s", (_label, delay, windowMinutes, maxAttempts, due, warning) => {
    const h = scenario("rpc", {
      piRetry: { transient: { delaysMinutes: [delay], windowMinutes, maxAttempts } },
    });
    expect(fail(h)).toStrictEqual(edit);
    h.tick(due - 1);
    expect(h.sent).toStrictEqual([]);
    h.tick(due);
    expect(h.sent).toStrictEqual([first]);
    expect(fail(h)).toBeUndefined();
    expect(h.notifications.at(-1)).toStrictEqual({ message: warning, level: "warning" });
    expect(pending(h)).toStrictEqual([0, undefined]);
  });

  test("the omitted window setting allows a two-hour delay but not one millisecond more", () => {
    const exact = scenario("rpc", { piRetry: { transient: { delaysMinutes: [120] } } });
    expect(fail(exact)).toStrictEqual(edit);
    exact.tick(7_199_999);
    expect(exact.sent).toStrictEqual([]);
    exact.tick(7_200_000);
    exact.tick(7_800_000);
    expect(exact.sent).toStrictEqual([first]);
    expect(exact.sentTimes).toStrictEqual([7_200_000]);
    expect(pending(exact)).toStrictEqual([0, undefined]);
    const late = scenario("tui", {
      piRetry: { transient: { delaysMinutes: [7_200_001 / 60_000] } },
    });
    expect(fail(late)).toBeUndefined();
    expect(late.notifications).toStrictEqual([{ message: gaveUp, level: "warning" }]);
    expect(pending(late)).toStrictEqual([0, undefined]);
  });

  test("refuses a first delay one millisecond beyond the window without hiding the error", () => {
    const h = scenario("rpc", {
      piRetry: {
        transient: { delaysMinutes: [0.125], windowMinutes: 7499 / 60_000, maxAttempts: 10 },
      },
    });
    expect(fail(h)).toBeUndefined();
    expect(h.notifications).toStrictEqual([{ message: gaveUp, level: "warning" }]);
    expect(pending(h)).toStrictEqual([0, undefined]);
    expect(h.sent).toStrictEqual([]);
  });

  test.each([
    ["the default from a nonzero wall epoch", 1, 120, 1000, 60_000, 61_000],
    ["a 90-second deadline before a 105-second window", 1.5, 1.75, 0, 90_000, 90_000],
    ["a sub-minute deadline off the minute grid", 0.375, 1, 2000, 22_500, 24_500],
  ] as const)(
    "sends at %s without usage jitter",
    (_label, delay, windowMinutes, offset, due, wallDue) => {
      const h = scenario(
        "tui",
        { piRetry: { transient: { delaysMinutes: [delay], windowMinutes } } },
        0.97,
      );
      h.jumpWallBy(offset);
      expect(fail(h)).toStrictEqual(edit);
      expect(pending(h)).toStrictEqual([
        1,
        `⏸ Provider error · attempt 1 · target @${String(wallDue)} · /retry off to cancel`,
      ]);
      expect(h.notifications).toStrictEqual([
        {
          message: `Provider error. Retry planned for @${String(wallDue)} (attempt 1); \`/retry off\` cancels.`,
          level: "warning",
        },
      ]);
      h.tick(due - 1);
      expect(h.sent).toStrictEqual([]);
      h.tick(due);
      expect(h.sent).toStrictEqual([first]);
      h.tick(due + 600_000);
      expect(h.sentTimes).toStrictEqual([wallDue]);
      expect(pending(h)).toStrictEqual([0, undefined]);
      expect(h.submissions).toStrictEqual([{ timers: 0, widget: undefined }]);
    },
  );

  test.each([
    ["forward beyond the window", 1000, 10_799_000, 60_000, 10_860_000],
    ["forward before a long wait’s first periodic check", 1000, 10_799_000, 120_000, 10_920_000],
    ["backward before the first check", 1000, -120_000, 90_000, -29_000],
  ] as const)(
    "does not change elapsed dispatch when wall time moves %s",
    (_label, start, correction, delay, wallAt) => {
      const h = scenario("rpc", { piRetry: { transient: { delaysMinutes: [delay / 60_000] } } });
      h.jumpWallBy(start);
      expect(fail(h)).toStrictEqual(edit);
      h.tick(1000);
      h.jumpWallBy(correction);
      h.tick(delay - 1);
      expect(h.sent).toStrictEqual([]);
      h.tick(delay);
      expect(h.sent).toStrictEqual([first]);
      expect(h.sentTimes).toStrictEqual([wallAt]);
      expect(pending(h)).toStrictEqual([0, undefined]);
    },
  );

  test.each([
    ["advances", 360_000, 375_000],
    ["rolls back", -360_000, -345_000],
  ] as const)(
    "announces the next attempt using present wall time when the clock %s",
    (_label, correction, target) => {
      const h = scenario("rpc", { piRetry: { transient: { delaysMinutes: [0.125] } } });
      expect(fail(h)).toStrictEqual(edit);
      h.tick(7500);
      h.jumpWallBy(correction);
      expect(fail(h)).toStrictEqual(edit);
      expect(h.notifications.at(-1)).toStrictEqual({
        message: `Provider error. Retry planned for @${String(target)} (attempt 2); \`/retry off\` cancels.`,
        level: "warning",
      });
      expect(pending(h)).toStrictEqual([
        1,
        `⏸ Provider error · attempt 2 · target @${String(target)} · /retry off to cancel`,
      ]);
      h.tick(14_999);
      expect(h.sent).toStrictEqual([first]);
      h.tick(15_000);
      expect(h.sent).toStrictEqual([first, second]);
      expect(h.sentTimes).toStrictEqual([7500, target]);
    },
  );

  test("a corrected wall step between failures does not shorten the busy wait's elapsed window", () => {
    const h = scenario("rpc", {
      piRetry: { transient: { delaysMinutes: [0.125], windowMinutes: 1.25 } },
    });
    expect(fail(h)).toStrictEqual(edit);
    h.tick(7500);
    h.jumpWallBy(1);
    expect(fail(h)).toStrictEqual(edit);
    h.jumpWallBy(-1);
    h.setIdle(false);
    h.tick(15_000);
    expect(h.sent).toStrictEqual([first]);
    h.tick(74_999);
    h.setIdle(true);
    h.tick(75_000);
    expect(h.sent).toStrictEqual([first, second]);
    expect(h.sentTimes).toStrictEqual([7500, 75_000]);
    expect(pending(h)).toStrictEqual([0, undefined]);
  });

  test("a wall rollback between failures cannot fit a second retry inside the original elapsed budget", () => {
    const h = scenario("tui", {
      piRetry: { transient: { delaysMinutes: [0.125], windowMinutes: 0.25 } },
    });
    expect(fail(h)).toStrictEqual(edit);
    h.tick(7501);
    h.jumpWallBy(-7500);
    expect(fail(h)).toBeUndefined();
    expect(h.notifications.at(-1)).toStrictEqual({
      message: "Provider error persists after 1 automatic retries. Send a message to continue.",
      level: "warning",
    });
    expect(h.sent).toStrictEqual([first]);
    expect(pending(h)).toStrictEqual([0, undefined]);
  });

  test("a busy retry can send on an idle check exactly at expiry", () => {
    const h = scenario("rpc", {
      piRetry: { transient: { delaysMinutes: [0.125], windowMinutes: 1.125 } },
    });
    h.setIdle(false);
    expect(fail(h)).toStrictEqual(edit);
    h.tick(7500);
    expect(h.sent).toStrictEqual([]);
    expect(h.timerCount()).toBe(1);
    h.tick(67_499);
    h.setIdle(true);
    h.tick(67_500);
    h.tick(600_000);
    expect(h.sent).toStrictEqual([first]);
    expect(h.sentTimes).toStrictEqual([67_500]);
    expect(pending(h)).toStrictEqual([0, undefined]);
  });

  test.each([
    ["newly idle one millisecond after expiry", true, 0],
    ["still busy one millisecond after expiry", false, 0],
    ["newly idle after a rollback that cannot extend the window", true, -120_000],
  ] as const)("abandons an expired wait when %s", (_label, idle, correction) => {
    const h = scenario("tui", {
      piRetry: { transient: { delaysMinutes: [0.125], windowMinutes: 0.5 } },
    });
    h.setIdle(false);
    expect(fail(h)).toStrictEqual(edit);
    h.tick(7500);
    expect(h.sent).toStrictEqual([]);
    h.jumpWallBy(correction);
    h.setIdle(idle);
    h.advanceTo(30_001, "forced-check");
    expect(h.notifications.at(-1)).toStrictEqual({ message: gaveUp, level: "warning" });
    expect(pending(h)).toStrictEqual([0, undefined]);
    h.setIdle(true);
    h.tick(630_001);
    expect(h.sent).toStrictEqual([]);
    expect(fail(h)).toStrictEqual(edit);
    h.tick(637_501);
    expect(h.sent).toStrictEqual([first]);
  });
});

const platformFormat = Intl.DateTimeFormat;

function englishFormat(locale?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
  return new platformFormat(locale ?? "en-US", options);
}

const localStart = Date.UTC(2026, 11, 19, 18, 40);
const cancelNotice = { message: "Retry cancelled: your new prompt takes over.", level: "info" };

function platformHost(settings: RetrySettingsInput = {}) {
  const host = fakePi("rpc", settings);
  retry(host.pi);
  return host;
}

function usageSend(content: string) {
  return {
    message: { customType: "retry", content, display: true },
    options: { triggerTurn: true },
  };
}

describe("clocks and timers supplied by the registered extension", () => {
  beforeEach(() => {
    vi.stubEnv("TZ", "America/New_York");
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(englishFormat);
    vi.useFakeTimers({
      now: localStart,
      toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    vi.spyOn(Math, "random").mockReturnValue(0);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  test.each([
    ["forward past the due time", Date.UTC(2026, 11, 19, 18, 50)],
    ["backward before the failure", Date.UTC(2026, 11, 19, 18, 30)],
  ] as const)("keeps the elapsed deadline when the system clock moves %s", (_label, corrected) => {
    const h = platformHost({ piRetry: { transient: { delaysMinutes: [1.5] } } });
    expect(fail(h)).toStrictEqual(edit);
    expect(h.notifications).toStrictEqual([
      {
        message:
          "Provider error. Retry planned for Sat, Dec 19, 1:41 PM EST (attempt 1); `/retry off` cancels.",
        level: "warning",
      },
    ]);
    expect(h.widgetText("retry")).toBe(
      "⏸ Provider error · attempt 1 · target Sat, Dec 19, 1:41 PM EST · /retry off to cancel",
    );
    vi.advanceTimersByTime(1000);
    vi.setSystemTime(corrected);
    expect(h.sent).toStrictEqual([]);
    vi.advanceTimersByTime(59_000);
    expect(h.sent).toStrictEqual([]);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(29_999);
    expect(h.sent).toStrictEqual([]);
    vi.advanceTimersByTime(1);
    expect(h.sent).toStrictEqual([first]);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.widgetText("retry")).toBeUndefined();
    vi.advanceTimersByTime(600_000);
    expect(h.sent).toStrictEqual([first]);
  });

  test.each([
    ["first", 15_000, 60_000],
    ["second", 75_000, 120_000],
  ] as const)(
    "dispatches a wall-clock catch-up at the %s sixty-second periodic check",
    (_label, jumpAt, checkAt) => {
      const h = platformHost();
      expect(
        fail(h, { resetsAt: Date.UTC(2026, 11, 19, 18, 45) }, "Invalid API key"),
      ).toStrictEqual(edit);
      vi.advanceTimersByTime(jumpAt);
      vi.setSystemTime(Date.UTC(2026, 11, 19, 18, 45, 15));
      vi.advanceTimersByTime(checkAt - jumpAt - 1);
      expect(h.sent).toStrictEqual([]);
      expect(h.widgetText("retry")).toBe(
        "⏸ Usage limit reached · target Sat, Dec 19, 1:45 PM EST · /retry off to cancel",
      );
      vi.advanceTimersByTime(1);
      const result = [usageSend("Retried after the usage limit reset at Sat, Dec 19, 1:45 PM EST")];
      expect(h.sent).toStrictEqual(result);
      expect(vi.getTimerCount()).toBe(0);
      expect(h.widgetText("retry")).toBeUndefined();
      vi.advanceTimersByTime(600_000);
      expect(h.sent).toStrictEqual(result);
    },
  );

  test("shows the planned local time while waiting and the original local reset time in the marker", () => {
    vi.setSystemTime(Date.UTC(2026, 11, 19, 18, 41));
    vi.mocked(Math.random).mockReturnValue(0.5);
    const h = platformHost();
    expect(
      fail(h, { resetsAt: Date.UTC(2026, 11, 19, 18, 39, 58) }, "Invalid API key"),
    ).toStrictEqual(edit);
    expect(h.notifications).toStrictEqual([
      {
        message:
          "Usage limit reached. Retry planned for Sat, Dec 19, 1:42 PM EST; `/retry off` cancels.",
        level: "warning",
      },
    ]);
    expect(h.widgetText("retry")).toBe(
      "⏸ Usage limit reached · target Sat, Dec 19, 1:42 PM EST · /retry off to cancel",
    );
    vi.advanceTimersByTime(60_000);
    expect(h.sent).toStrictEqual([]);
    vi.advanceTimersByTime(29_999);
    expect(h.sent).toStrictEqual([]);
    vi.advanceTimersByTime(1);
    const result = [usageSend("Retried after the usage limit reset at Sat, Dec 19, 1:40 PM EST")];
    expect(h.sent).toStrictEqual(result);
    expect(h.widgetText("retry")).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(600_000);
    expect(h.sent).toStrictEqual(result);
  });

  test.each([
    [
      "a new run",
      (h: ReturnType<typeof platformHost>) => {
        h.startRun();
      },
      [],
    ],
    [
      "an interactive prompt",
      (h: ReturnType<typeof platformHost>) => h.input("interactive"),
      [cancelNotice],
    ],
    ["an RPC prompt", (h: ReturnType<typeof platformHost>) => h.input("rpc"), [cancelNotice]],
    [
      "tree navigation",
      (h: ReturnType<typeof platformHost>) => {
        h.navigateTree();
      },
      [],
    ],
    [
      "shutdown twice",
      (h: ReturnType<typeof platformHost>) => {
        h.shutdown();
        h.shutdown();
      },
      [],
    ],
    [
      "turning retry off",
      async (h: ReturnType<typeof platformHost>) => {
        await h.command("off");
      },
      [{ message: "Retry is off for this session.", level: "info" }],
    ],
  ] as const)(
    "%s removes the platform timer, including after switching to a due-time callback",
    async (_label, cancel, notices) => {
      const timeout = vi.spyOn(globalThis, "setTimeout");
      for (const [elapsed, expectedTimeouts] of [
        [0, []],
        [120_000, [60_000]],
      ] as const) {
        vi.setSystemTime(localStart);
        timeout.mockClear();
        const h = platformHost();
        expect(
          fail(h, { resetsAt: Date.UTC(2026, 11, 19, 18, 42, 30) }, "Invalid API key"),
        ).toStrictEqual(edit);
        vi.advanceTimersByTime(elapsed);
        expect(timeout.mock.calls.map(([, delay]) => delay)).toStrictEqual(expectedTimeouts);
        expect(vi.getTimerCount()).toBe(1);
        expect(h.widgetText("retry")).toBe(
          "⏸ Usage limit reached · target Sat, Dec 19, 1:43 PM EST · /retry off to cancel",
        );
        await cancel(h);
        expect(vi.getTimerCount()).toBe(0);
        expect(h.widgetText("retry")).toBeUndefined();
        expect(h.notifications.slice(1)).toStrictEqual(notices);
        vi.advanceTimersByTime(600_000);
        expect(h.sent).toStrictEqual([]);
        expect(vi.getTimerCount()).toBe(0);
      }
    },
  );

  test("rounds the platform timeout upward for a fractional-millisecond due time", () => {
    const timeout = vi.spyOn(globalThis, "setTimeout");
    const h = platformHost({ piRetry: { transient: { delaysMinutes: [0.000025] } } });
    expect(fail(h)).toStrictEqual(edit);
    expect(vi.getTimerCount()).toBe(1);
    expect(timeout.mock.calls.map(([, delay]) => delay)).toStrictEqual([2]);
    vi.advanceTimersByTime(1);
    expect(h.sent).toStrictEqual([]);
    vi.advanceTimersByTime(1);
    expect(h.sent).toStrictEqual([first]);
    vi.advanceTimersByTime(600_000);
    expect(h.sent).toStrictEqual([first]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

const reset = { provider: "claude", resetsAt: 150_000 };
const usageWidget = "⏸ Usage limit reached · target @180000 · /retry off to cancel";
const noWait = [0, undefined];
const windowOneMinute = { piRetry: { transient: { windowMinutes: 1 } } };
const failed = assistantEntry("a1", "error", "Connection error.");

function frozenDrafts(): Array<SessionBoundaryDraft> {
  return [1, 2].map((count) =>
    Object.freeze({ type: "custom", customType: "other-owner", data: Object.freeze({ count }) }),
  );
}

describe("settlement and cancellation", () => {
  test.each([
    ["transient", undefined],
    ["usage limit", { provider: "claude", resetsAt: 5_400_000 }],
  ] as const)(
    "appends the %s omission after both peer drafts without changing the inputs",
    (_label, notice) => {
      const h = scenario();
      const drafts = frozenDrafts();
      Object.freeze(drafts);
      const task = userEntry("keep-this-user");
      const history = [task, failed];
      Object.freeze(history);
      closeTurn(h, notice);
      const result = h.settle("error", history, drafts);
      const peers = [
        { type: "custom", customType: "other-owner", data: { count: 1 } },
        { type: "custom", customType: "other-owner", data: { count: 2 } },
      ];
      expect(result).toStrictEqual({
        entries: [...peers, { type: "context_edit", targetId: "a1", replacement: null }],
      });
      expect(drafts).toStrictEqual(peers);
      expect(history).toStrictEqual([userEntry("keep-this-user"), failed]);
      h.input("interactive");
      const committed = [task, { ...failed, messages: [] }];
      expect(h.settle("error", committed, drafts)).toBeUndefined();
      h.tick(6_000_000);
      expect(pending(h)).toStrictEqual([0, undefined]);
      expect(h.sent).toStrictEqual([]);
    },
  );

  test("abort during settlement cancels the armed wait but keeps the returned context edit", () => {
    const h = scenario("rpc", windowOneMinute);
    closeTurn(h);
    h.setIdle(false);
    const amendment = h.beforeSettle("error", [failed]);
    expect(amendment).toStrictEqual(edit);
    expect(h.timerCount()).toBe(1);
    h.tick(59_999);
    h.setIdle(true);
    h.tick(60_000);
    expect(h.sent).toStrictEqual([]);
    expect(h.timerCount()).toBe(1);
    h.agentSettled(true);
    expect(amendment).toStrictEqual(edit);
    expect(pending(h)).toStrictEqual(noWait);
    h.tick(660_000);
    expect(h.sent).toStrictEqual([]);
    expect(fail(h)).toStrictEqual(edit);
    h.tick(720_000);
    h.tick(1_320_000);
    expect(h.sent).toStrictEqual([first]);
    expect(h.sentTimes).toStrictEqual([720_000]);
  });

  test.each([
    [
      "transient",
      undefined,
      first,
      "⏸ Provider error · attempt 1 · target @60000 · /retry off to cancel",
    ],
    [
      "usage-limit",
      { resetsAt: 60_000 },
      usageSend("Retried after the usage limit reset at @60000"),
      "⏸ Usage limit reached · target @60000 · /retry off to cancel",
    ],
  ] as const)(
    "an overdue idle %s wait dispatches only after successful settlement, at the next eligible check",
    (_label, notice, sent, rowText) => {
      const h = scenario("tui");
      closeTurn(h, notice);
      expect(h.beforeSettle("error", [failed])).toStrictEqual(edit);
      h.setIdle(true);
      h.tick(120_000);
      expect(h.sent).toStrictEqual([]);
      expect(pending(h)).toStrictEqual([1, rowText]);
      h.agentSettled(false);
      h.tick(179_999);
      expect(h.sent).toStrictEqual([]);
      h.tick(180_000);
      expect(h.sent).toStrictEqual([sent]);
      expect(pending(h)).toStrictEqual(noWait);
      h.tick(780_000);
      expect(h.sentTimes).toStrictEqual([180_000]);
      expect(h.submissions).toStrictEqual([{ timers: 0, widget: undefined }]);
    },
  );

  test.each(["rpc", "interactive"] as const)(
    "%s input passes through and only announces cancellation when waiting",
    (source) => {
      const h = scenario("rpc");
      expect(h.input(source)).toStrictEqual({ action: "continue" });
      expect(h.notifications).toStrictEqual([]);
      expect(fail(h, reset)).toStrictEqual(edit);
      expect(h.input(source)).toStrictEqual({ action: "continue" });
      expect(h.notifications.slice(1)).toStrictEqual([
        { message: "Retry cancelled: your new prompt takes over.", level: "info" },
      ]);
      expect(pending(h)).toStrictEqual(noWait);
      h.tick(600_000);
      expect(h.sent).toStrictEqual([]);
    },
  );

  test("extension input passes through silently without cancelling the pending retry", () => {
    const h = scenario();
    expect(fail(h)).toStrictEqual(edit);
    expect(h.input("extension")).toStrictEqual({ action: "continue" });
    expect(pending(h)).toStrictEqual([
      1,
      "⏸ Provider error · attempt 1 · target @60000 · /retry off to cancel",
    ]);
    expect(h.notifications).toHaveLength(1);
    h.tick(60_000);
    h.tick(660_000);
    expect(h.sent).toStrictEqual([first]);
    expect(pending(h)).toStrictEqual(noWait);
  });

  test("switching within Claude preserves a wait but switching away cancels it", () => {
    const h = scenario();
    expect(fail(h, reset)).toStrictEqual(edit);
    h.tick(120_000);
    h.selectModel("claude-sdk");
    expect(pending(h)).toStrictEqual([1, usageWidget]);
    h.selectModel("claude");
    expect(pending(h)).toStrictEqual([1, usageWidget]);
    h.selectModel("different-provider");
    expect(pending(h)).toStrictEqual(noWait);
    h.tick(720_000);
    expect(h.sent).toStrictEqual([]);
  });

  test.each([null, reset])(
    "switching away blocks the old turn even with foreground notice %j",
    (notice) => {
      const h = scenario();
      h.startRun();
      h.selectModel("different-provider");
      h.publish("usage-limit", notice);
      h.endTurn();
      expect(h.settle("error", [failed])).toBeUndefined();
      expect(pending(h)).toStrictEqual(noWait);
      expect(h.notifications).toStrictEqual([]);
      expect(fail(h, undefined, "Connection error.", "different-provider")).toStrictEqual(edit);
      h.tick(60_000);
      expect(h.sent).toStrictEqual([first]);
    },
  );
});

function custom(customType: string): AgentMessage {
  return { role: "custom", customType, content: customType, display: true, timestamp: 0 };
}

type Hook = { [Name in keyof RetryHandlers]: [Name, RetryHandlers[Name]] }[keyof RetryHandlers];

function withWidgetProbe() {
  const h = fakePi();
  const widget = vi.fn<RetryContext["ui"]["setWidget"]>();
  registerRetry(
    {
      ...h.pi,
      on(...[name, handler]: Hook) {
        if (name === "agent_before_settle") {
          h.pi.on(name, (event, ctx) =>
            handler(event, { ...ctx, ui: { ...ctx.ui, setWidget: widget } }),
          );
        }
      },
    },
    h.deps,
  );
  return { h, widget };
}

describe("retry presentation", () => {
  test("renders the pause icon in warning, the target in muted and the cancellation hint in dim", () => {
    const { h, widget } = withWidgetProbe();
    expect(h.beforeSettle("error", [failed])).toStrictEqual(edit);
    expect(widget.mock.calls.map(([key]) => key)).toStrictEqual(["retry"]);
    const factory = widget.mock.lastCall?.[1];
    const tui = new TuiAltScreen(new ProcessTerminal());
    const rendered = factory?.(tui, { fg: (color, text) => `<${color}>${text}</${color}>` });
    expect(rendered?.render(200).join("\n").trim()).toBe(
      "<warning>⏸ </warning><muted>Provider error · attempt 1 · target t+1m · </muted><dim>/retry off to cancel</dim>",
    );
  });

  test.each(["retry", "auto-resume"])(
    "renders the %s marker dimly, including a fallback for non-text content",
    (type) => {
      const h = scenario();
      expect(h.renderMarker("Retried offline", type)).toBe("↻ Retried offline");
      expect(h.renderMarker([{ type: "text", text: "not a string" }], type)).toBe("↻");
      const fg = vi.fn<(color: string, text: string) => string>((_color, text) => text);
      const host = {
        ...h.pi,
        registerMessageRenderer: vi.fn<typeof h.pi.registerMessageRenderer>(
          h.pi.registerMessageRenderer,
        ),
      };
      const { mock } = host.registerMessageRenderer;
      registerRetry(host, h.deps);
      const renderer = mock.calls.find(([name]) => name === type)?.[1];
      renderer?.(
        { content: "Exact text" },
        { expanded: false, outputPad: 0, keyText: () => "", keyHint: () => "" },
        { fg },
      );
      expect(fg.mock.calls).toStrictEqual([["dim", "↻ Exact text"]]);
    },
  );

  test("filters only retry markers while preserving the transcript and order of its model context", () => {
    const h = scenario();
    const kept = [...userEntry("u1").messages, ...failed.messages, custom("other")];
    const original = [
      custom("retry"),
      ...kept,
      custom("auto-resume"),
      custom("retry"),
      custom("other-after"),
    ];
    Object.freeze(original);
    expect(h.context(original)).toStrictEqual({ messages: [...kept, custom("other-after")] });
    expect(original).toStrictEqual([
      custom("retry"),
      ...kept,
      custom("auto-resume"),
      custom("retry"),
      custom("other-after"),
    ]);
    expect(h.context(kept)).toBeUndefined();
    expect(h.context([])).toBeUndefined();
  });
});
