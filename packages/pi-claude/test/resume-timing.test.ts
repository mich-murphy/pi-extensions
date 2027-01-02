import { describe, expect, test, vi } from "vitest";
import { registerClaudeResume } from "../resume";
import { failure, fakePi, resumeScenario as scenario } from "./support/resume-host";

const edit = { type: "context_edit", targetId: "a1", replacement: null };
const minute = 60_000;

describe("Claude resume timing", () => {
  test.each([
    ["just below 24 hours", 0, 86_385_000, 0.75, 86_400_000, 86_445_000, 86_400_000],
    ["exactly 24 hours away", 0, 86_400_000, 0.75, 86_400_000, 86_445_000, 86_400_000],
    ["exactly two minutes stale", 120_000, 0, 0, 180_000, 180_000, 0],
    ["now", 120_000, 120_000, 0, 180_000, 180_000, 120_000],
    ["an unaligned past reset", 121_000, 1000, 0.5, 181_000, 211_000, 60_000],
    ["an unaligned future reset", 0, 90_000, 0.5, 120_000, 150_000, 120_000],
    ["fractional jitter rounds upward", 1000, 0, 0.000001, 61_000, 61_001, 0],
    ["a future reset with nearly a minute of jitter", 0, 1, 0.99995, 60_000, 119_997, 60_000],
  ] as const)(
    "announces and dispatches %s",
    (_label, now, reset, random, target, due, resetLabel) => {
      const h = scenario(fakePi("rpc"), random);
      h.advanceTo(now);
      expect(h.fail(reset)).toStrictEqual({ entries: [edit] });
      expect(h.notifications).toStrictEqual([
        {
          text: `Usage limit reached. Resume planned for @${String(target)}; \`/claude resume off\` cancels.`,
          level: "warning",
        },
      ]);
      expect(h.widgetText()).toBe(
        `<warning>⏸ </warning><muted>Usage limit reached · target @${String(target)} · </muted><dim>/claude resume off to cancel</dim>`,
      );
      h.advanceTo(due - 1);
      expect(h.sent).toStrictEqual([]);
      expect(h.timerCount()).toBe(1);
      h.advanceTo(due);
      expect(h.sent).toStrictEqual([
        {
          at: due,
          message: {
            customType: "claude-resume",
            content: `Resumed after the usage limit reset at @${String(resetLabel)}`,
            display: true,
          },
          options: { triggerTurn: true },
        },
      ]);
      expect(h.submissions).toStrictEqual([{ timers: 0, widget: undefined }]);
      h.advanceTo(due + 10 * minute);
      expect(h.sent).toHaveLength(1);
      expect(h.timerCount()).toBe(0);
    },
  );

  test.each([
    ["a millisecond beyond stale tolerance", 120_000, -1],
    ["a millisecond beyond 24 hours", 0, 86_400_001],
    ["not a finite time", 0, Number.NaN],
    ["infinity", 0, Number.POSITIVE_INFINITY],
    ["beyond date bounds", 0, 8_640_000_000_000_001],
  ] as const)("leaves the failure visible for %s", (_label, now, resetsAt) => {
    const h = scenario();
    h.advanceTo(now);
    expect(h.fail(resetsAt)).toBeUndefined();
    h.advanceTo(now + 10 * minute);
    expect([h.timerCount(), h.sent, h.notifications]).toStrictEqual([0, [], []]);
  });

  test.each([
    ["first", 59_999, 120_000, 60_000, 180_000],
    ["second", 60_001, 120_000, 120_000, 240_000],
    ["first after a large jump", 1000, 86_600_001, 60_000, 86_660_001],
  ] as const)(
    "checks the real wall deadline on the %s minute check",
    (_label, jumpAt, delta, checkAt, wall) => {
      const h = scenario();
      expect(h.fail(180_000)).toStrictEqual({ entries: [edit] });
      h.advanceTo(jumpAt);
      h.jumpWallBy(delta);
      h.advanceTo(checkAt - 1);
      expect(h.sent).toStrictEqual([]);
      h.advanceTo(checkAt);
      expect(h.sent.map(({ at }) => at)).toStrictEqual([wall]);
      expect(h.timerCount()).toBe(0);
    },
  );

  test("will not resume early after a wall-clock rollback", () => {
    const h = scenario();
    expect(h.fail()).toStrictEqual({ entries: [edit] });
    h.advanceTo(59_999);
    h.jumpWallBy(-minute);
    h.advanceTo(2 * minute - 1);
    expect(h.sent).toStrictEqual([]);
    h.advanceTo(2 * minute);
    expect(h.sent.map(({ at }) => at)).toStrictEqual([minute]);
    expect(h.timerCount()).toBe(0);
  });

  test("waits for settlement, idle and an empty delivery queue", () => {
    const h = scenario();
    const failed = failure();
    h.start()(minute, failed);
    expect(h.beforeSettle(failed)).toStrictEqual({ entries: [edit] });
    h.advanceTo(minute);
    expect(h.sent).toStrictEqual([]);
    h.setIdle(false);
    h.settled();
    h.advanceTo(2 * minute);
    expect(h.sent).toStrictEqual([]);
    h.setIdle(true);
    h.setQueued(true);
    h.advanceTo(3 * minute);
    expect(h.sent).toStrictEqual([]);
    h.setQueued(false);
    h.advanceTo(4 * minute - 1);
    expect(h.sent).toStrictEqual([]);
    h.advanceTo(4 * minute);
    expect(h.sent.map(({ at }) => at)).toStrictEqual([4 * minute]);
  });

  test("stale callbacks cannot replace the tightened timer or revive a cancelled wait", () => {
    const callbacks: Array<() => void> = [];
    const host = fakePi();
    const h = scenario({
      ...host,
      deps: {
        ...host.deps,
        after: (delay, fire) => {
          callbacks.push(fire);
          return host.deps.after(delay, fire);
        },
      },
    });
    const failed = failure();
    h.start()(minute, failed);
    expect(h.beforeSettle(failed)).toStrictEqual({ entries: [edit] });
    h.advanceTo(minute - 1);
    h.settled();
    expect(callbacks).toHaveLength(2);
    callbacks[0]?.();
    expect(callbacks).toHaveLength(2);
    expect(h.timerCount()).toBe(1);
    h.resume.command("off", h.ctx);
    h.resume.command("on", h.ctx);
    expect(h.fail(2 * minute)).toStrictEqual({ entries: [edit] });
    h.advanceTo(minute);
    callbacks[1]?.();
    expect(h.sent).toStrictEqual([]);
    expect(h.timerCount()).toBe(1);
    h.advanceTo(2 * minute);
    expect(h.sent.map(({ at }) => at)).toStrictEqual([2 * minute]);
    expect(h.timerCount()).toBe(0);
  });

  test("the production timer rounds a fractional millisecond upward and disarms when sending", () => {
    const now = Date.UTC(2026, 11, 20);
    vi.useFakeTimers({ now });
    const random = vi.spyOn(Math, "random").mockReturnValue(0.000001);
    try {
      const h = scenario(fakePi("rpc"), 0, (pi) => registerClaudeResume(pi));
      expect(h.fail(now + minute)).toStrictEqual({ entries: [edit] });
      vi.advanceTimersByTime(minute);
      expect(h.sent).toStrictEqual([]);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(1);
      expect(h.sent).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(10 * minute);
      expect(h.sent).toHaveLength(1);
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  test("an automatically resumed run cannot schedule itself again, even at a later reset", () => {
    const h = scenario();
    expect(h.fail()).toStrictEqual({ entries: [edit] });
    h.advanceTo(minute);
    expect(
      h.fail(2 * minute, { messageType: "custom", message: { customType: "claude-resume" } }),
    ).toBeUndefined();
    h.advanceTo(2 * minute);
    expect(h.sent.map(({ at }) => at)).toStrictEqual([minute]);
    expect(h.fail(3 * minute)).toStrictEqual({ entries: [edit] });
    h.advanceTo(3 * minute);
    expect(h.sent.map(({ at }) => at)).toStrictEqual([minute, 3 * minute]);
  });
});
