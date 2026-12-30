import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Hegel } from "@hegeldev/hegel";
import { arrays, integers, sampledFrom, tuples } from "@hegeldev/hegel/generators";
import { afterEach, describe, expect, test, vi } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import type { TransientSettings } from "../retry";
import { assistantEntry } from "./fake-pi";
import type { Scenario } from "./support/scenario";
import { closeTurn, fail, pending, scenario, withWriteProbe } from "./support/scenario";

const edit = { entries: [{ type: "context_edit", targetId: "a1", replacement: null }] };
const empty = [0, undefined];
const minute = 60_000;
const eighth = 7500;
const sources = ["unchanged", "extension", "rpc", "completed", "tree", "shutdown"] as const;
type Source = (typeof sources)[number];
const actions = {
  unchanged: () => undefined,
  extension: (h: Scenario) => h.input("extension"),
  rpc: (h: Scenario) => h.input("rpc"),
  completed: (h: Scenario) => {
    closeTurn(h);
    h.settle("completed", []);
  },
  tree: (h: Scenario) => {
    h.navigateTree();
  },
  shutdown: (h: Scenario) => {
    h.shutdown();
  },
};

type Result = { at: number; content: string };

function assertSends(h: Scenario, sent: ReadonlyArray<Result>) {
  expect(h.sentTimes).toStrictEqual(sent.map(({ at }) => at));
  expect(h.sent).toStrictEqual(
    sent.map(({ content }) => ({
      message: { customType: "retry", content, display: true },
      options: { triggerTurn: true },
    })),
  );
  expect(h.submissions).toStrictEqual(sent.map(() => ({ timers: 0, widget: undefined })));
}

function assertPending(h: Scenario, timers: number, widget?: string) {
  expect(pending(h)).toStrictEqual([timers, widget]);
}

function assertRejected(h: Scenario, sent: ReadonlyArray<Result>, submitted: number) {
  expect(h.notifications.at(-1)).toStrictEqual({
    message: `Provider error persists after ${String(submitted)} automatic retries. Send a message to continue.`,
    level: "warning",
  });
  expect(pending(h)).toStrictEqual(empty);
  assertSends(h, sent);
}

function runTransientHistory(
  h: Scenario,
  steps: ReadonlyArray<readonly [Source, number, boolean]>,
  delays: ReadonlyArray<number>,
  max: number,
  window: number,
) {
  let at = 0;
  let deadline: number | undefined;
  let paid = 0;
  const sent: Array<Result> = [];
  for (const [source, gap, busy] of steps) {
    at += gap * eighth;
    h.tick(at);
    actions[source](h);
    if (source !== "unchanged" && source !== "extension") {
      deadline = undefined;
      paid = 0;
    }
    deadline ??= at + window;
    const delay = delays[paid] ?? delays.at(-1) ?? 0;
    const due = at + delay;
    const amendment = fail(h);
    const admitted = paid < max && due <= deadline;
    expect(amendment).toStrictEqual(admitted ? edit : undefined);
    if (!admitted) {
      assertRejected(h, sent, paid);
      paid = 0;
      deadline = undefined;
      continue;
    }
    const attempt = paid + 1;
    expect(h.notifications.at(-1)).toStrictEqual({
      message: `Provider error. Retry planned for @${String(due)} (attempt ${String(attempt)}); \`/retry off\` cancels.`,
      level: "warning",
    });
    h.tick(due - 1);
    expect(pending(h)).toStrictEqual([
      1,
      `⏸ Provider error · attempt ${String(attempt)} · target @${String(due)} · /retry off to cancel`,
    ]);
    assertSends(h, sent);
    h.setIdle(!busy);
    h.tick(due);
    if (busy) {
      assertSends(h, sent);
      assertPending(
        h,
        1,
        `⏸ Provider error · attempt ${String(attempt)} · target @${String(due)} · /retry off to cancel`,
      );
      h.setIdle(true);
    }
    at = due + Number(busy) * minute;
    h.tick(at);
    if (at <= deadline) {
      sent.push({
        at,
        content: `Retried after a transient provider error (attempt ${String(attempt)})`,
      });
      paid += 1;
    } else {
      assertRejected(h, sent, paid);
      paid = 0;
      deadline = undefined;
    }
    expect(pending(h)).toStrictEqual(empty);
    assertSends(h, sent);
  }
  h.tick(at + 10 * minute);
  assertSends(h, sent);
  expect(pending(h)).toStrictEqual(empty);
}

function runMixedHistory(
  h: Scenario,
  steps: ReadonlyArray<readonly ["usage" | "transient", boolean, number]>,
) {
  let at = 1000;
  let priorTransient = 0;
  const sent: Array<Result> = [];
  for (const [reason, busy, gap] of steps) {
    at += gap;
    h.tick(at);
    const reset = reason === "usage" ? at + 120_001 : undefined;
    const due = reset === undefined ? at + eighth : Math.ceil(reset / minute) * minute;
    const attempt = reason === "usage" ? 0 : priorTransient + 1;
    priorTransient = attempt;
    const label =
      reason === "usage" ? "Usage limit reached" : `Provider error · attempt ${String(attempt)}`;
    const content =
      reason === "usage"
        ? `Retried after the usage limit reset at @${String(due)}`
        : `Retried after a transient provider error (attempt ${String(attempt)})`;
    expect(fail(h, reset === undefined ? undefined : { resetsAt: reset })).toStrictEqual(edit);
    const waiting = [1, `⏸ ${label} · target @${String(due)} · /retry off to cancel`];
    expect(pending(h)).toStrictEqual(waiting);
    h.tick(due - 1);
    assertSends(h, sent);
    h.setIdle(!busy);
    h.tick(due);
    if (busy) {
      assertPending(h, 1, `⏸ ${label} · target @${String(due)} · /retry off to cancel`);
      assertSends(h, sent);
      h.setIdle(true);
      h.tick(due + minute - 1);
      assertSends(h, sent);
    }
    at = due + Number(busy) * minute;
    h.tick(at);
    sent.push({ at, content });
    expect(pending(h)).toStrictEqual(empty);
    assertSends(h, sent);
  }
  h.tick(at + 10 * minute);
  assertSends(h, sent);
  expect(pending(h)).toStrictEqual(empty);
}

function runWallCorrections(h: Scenario, corrections: ReadonlyArray<number>) {
  const reset = 120_000;
  expect(fail(h, { resetsAt: reset })).toStrictEqual(edit);
  h.tick(59_999);
  h.jumpWallBy(-60_000);
  let offset = -60_000;
  const sent: Array<Result> = [];
  let check = minute;
  const finalCorrection = (corrections.length + 2) * minute;
  for (const delta of [0, ...corrections, finalCorrection]) {
    h.tick(check - 1);
    h.jumpWallBy(delta);
    offset += delta;
    h.tick(check);
    const wall = check + offset;
    if (sent.length === 0 && wall >= reset) {
      sent.push({ at: wall, content: "Retried after the usage limit reset at @120000" });
    }
    assertSends(h, sent);
    expect(pending(h)).toStrictEqual(
      sent.length === 0
        ? [1, "⏸ Usage limit reached · target @120000 · /retry off to cancel"]
        : empty,
    );
    check += sent.length === 0 ? Math.min(minute, reset - wall) : minute;
  }
  const announced = [
    {
      message: "Usage limit reached. Retry planned for @120000; `/retry off` cancels.",
      level: "warning",
    },
  ];
  expect(h.notifications).toStrictEqual(announced);
  h.tick(check + 10 * minute);
  assertSends(h, sent);
  expect(sent).toHaveLength(1);
}

describe("ordered retry histories", () => {
  test("matches the paid-attempt ledger across failures, gaps, busy windows and streak resets", () => {
    assertHegel(propertySettings(18), (tc) => {
      const mode = tc.draw(sampledFrom(["tui", "rpc"] as const));
      const slots = tc.draw(
        arrays(integers({ minValue: 1, maxValue: 24 }), { minSize: 1, maxSize: 4 }),
      );
      const max = tc.draw(integers({ minValue: 1, maxValue: 5 }));
      const window = tc.draw(integers({ minValue: 1, maxValue: 64 }));
      const steps = tc.draw(
        arrays(
          tuples(
            sampledFrom(sources),
            integers({ minValue: 0, maxValue: 4 }),
            sampledFrom([true, false]),
          ),
          { minSize: 4, maxSize: 9 },
        ),
      );
      const transient = {
        delaysMinutes: slots.map((slot) => slot / 8),
        maxAttempts: max,
        windowMinutes: window / 8,
      } satisfies Partial<TransientSettings>;
      const h = scenario(mode, { piRetry: { transient } });
      runTransientHistory(
        h,
        steps,
        slots.map((slot) => slot * eighth),
        max,
        window * eighth,
      );
    });
  });

  test("matches a single-wait ledger across each adjacent usage and transient pair", () => {
    assertHegel(propertySettings(12), (tc) => {
      const mode = tc.draw(sampledFrom(["tui", "rpc"] as const));
      const kinds = tc.draw(
        sampledFrom([
          ["usage", "usage", "transient", "transient", "usage"],
          ["transient", "transient", "usage", "usage", "transient"],
        ] as const),
      );
      const steps = kinds.map(
        (reason) =>
          [
            reason,
            tc.draw(sampledFrom([true, false])),
            tc.draw(integers({ minValue: 1, maxValue: 60_000 })),
          ] as const,
      );
      const h = scenario(mode, { piRetry: { transient: { delaysMinutes: [0.125] } } });
      runMixedHistory(h, steps);
    });
  });

  test("uses the original provider deadline across repeated wall clock corrections", () => {
    assertHegel(propertySettings(12), (tc) => {
      const h = scenario(tc.draw(sampledFrom(["tui", "rpc"] as const)));
      const shifts = tc.draw(
        arrays(integers({ minValue: -120_000, maxValue: 90_000 }), { minSize: 2, maxSize: 5 }),
      );
      runWallCorrections(h, shifts);
    });
  });
});

const commands = ["", "  ", "on", "off"] as const;
const validity = [true, false];
const type = "pi-retry-toggle";

type Change = readonly [(typeof commands)[number], boolean, boolean, number];

function rebuild(old: ReturnType<typeof withWriteProbe>, manager: SessionManager) {
  old.shutdown();
  old.tick(600_000);
  expect(old.sent).toStrictEqual([]);
  expect(pending(old)).toStrictEqual([0, undefined]);
  const fresh = withWriteProbe(manager);
  expect(pending(fresh)).toStrictEqual([0, undefined]);
  return fresh;
}

function assertPreferenceNotice(host: Scenario, live: boolean, savedSuccessfully: boolean) {
  const state = live ? "on" : "off";
  const name = `Retry is ${state} for this session.`;
  expect(host.notifications.at(-1)).toStrictEqual(
    savedSuccessfully
      ? { message: name, level: "info" }
      : {
          message: `${name} Saving it failed, so it lasts only until this session is reloaded or reopened.`,
          level: "warning",
        },
  );
}

async function assertPreferenceHistory(history: ReadonlyArray<Change>) {
  const manager = SessionManager.inMemory();
  const sessionId = manager.getSessionId();
  const saved: Array<boolean> = [];
  let live = true;
  let host = withWriteProbe(manager);
  for (const [command, savedSuccessfully, reopen, reset] of history) {
    const before = Number(live);
    expect(fail(host, { resetsAt: reset }, "Invalid API key")).toStrictEqual(
      live ? edit : undefined,
    );
    expect(host.timerCount()).toBe(before);
    live = command === "on" || (command !== "off" && !live);
    host.writable(savedSuccessfully);
    await host.command(command);
    expect(host.writes.at(-1)).toStrictEqual({
      customType: type,
      data: { version: 1, enabled: live, sessionId },
      timers: before * Number(live),
    });
    if (savedSuccessfully) {
      saved.push(live);
    }
    assertPreferenceNotice(host, live, savedSuccessfully);
    const records = manager
      .getEntries()
      .flatMap((entry) =>
        entry.type === "custom" && entry.customType === type ? [entry.data] : [],
      );
    expect(records).toStrictEqual(saved.map((enabled) => ({ version: 1, enabled, sessionId })));
    if (reopen) {
      manager.appendCustomEntry("irrelevant", { version: 1, enabled: !live, sessionId });
      host = rebuild(host, manager);
      live = saved.at(-1) ?? true;
    }
    expect(fail(host, { resetsAt: reset }, "Invalid API key")).toStrictEqual(
      live ? edit : undefined,
    );
  }
  host.shutdown();
  expect(pending(host)).toStrictEqual([0, undefined]);
}

describe("ordered preference histories", () => {
  test("reloads the last committed preference across successful and failed live edits", async () => {
    await new Hegel(async (tc) => {
      const sequence = tc.draw(
        arrays(
          tuples(
            sampledFrom(commands),
            sampledFrom(validity),
            sampledFrom(validity),
            integers({ minValue: 1, maxValue: 240_000 }),
          ),
          { minSize: 3, maxSize: 8 },
        ),
      );
      await assertPreferenceHistory(sequence);
    })
      .settings(propertySettings(12))
      .run();
  });
});

const first = {
  message: {
    customType: "retry",
    content: "Retried after a transient provider error (attempt 1)",
    display: true,
  },
  options: { triggerTurn: true },
};
const failed = assistantEntry("a1", "error", "Connection error.");
const windowOneMinute = { piRetry: { transient: { windowMinutes: 1 } } };

describe("streak ownership", () => {
  test.each([
    [
      "a completed run",
      (h: Scenario) => {
        closeTurn(h);
        h.settle("completed", []);
      },
    ],
    ["a human RPC prompt", (h: Scenario) => h.input("rpc")],
    ["a human TUI prompt", (h: Scenario) => h.input("interactive")],
    [
      "tree navigation",
      (h: Scenario) => {
        h.navigateTree();
      },
    ],
    [
      "abort",
      (h: Scenario) => {
        closeTurn(h);
        h.settle("aborted", [failed]);
      },
    ],
    [
      "shutdown",
      (h: Scenario) => {
        h.shutdown();
      },
    ],
    [
      "turning off and back on",
      async (h: Scenario) => {
        await h.command("off");
        await h.command("on");
      },
    ],
  ] as const)(
    "%s clears the attempt count and age after an exhausted window",
    async (_label, clear) => {
      const h = scenario("rpc", windowOneMinute);
      expect(fail(h)).toStrictEqual(edit);
      h.tick(60_000);
      await clear(h);
      expect(fail(h)).toStrictEqual(edit);
      expect(h.notifications.at(-1)).toStrictEqual({
        message: "Provider error. Retry planned for @120000 (attempt 1); `/retry off` cancels.",
        level: "warning",
      });
      h.tick(120_000);
      expect(h.sent).toStrictEqual([first, first]);
    },
  );

  test("extension input and a new agent run do not refresh an exhausted transient window", () => {
    const h = scenario("rpc", windowOneMinute);
    expect(fail(h)).toStrictEqual(edit);
    h.tick(60_000);
    expect(h.input("extension")).toStrictEqual({ action: "continue" });
    expect(fail(h)).toBeUndefined();
    expect(h.notifications.at(-1)).toStrictEqual({
      message: "Provider error persists after 1 automatic retries. Send a message to continue.",
      level: "warning",
    });
    expect(pending(h)).toStrictEqual(empty);
  });

  test.each([
    ["short", 120_000, 180_000],
    ["long", 14_460_000, 14_520_000],
  ] as const)("starts a fresh transient streak after a %s usage wait", (_label, resetAt, next) => {
    const h = scenario();
    expect(fail(h)).toStrictEqual(edit);
    h.tick(60_000);
    expect(fail(h, { resetsAt: resetAt })).toStrictEqual(edit);
    h.tick(resetAt);
    expect(fail(h)).toStrictEqual(edit);
    expect(h.notifications.at(-1)).toStrictEqual({
      message: `Provider error. Retry planned for @${String(next)} (attempt 1); \`/retry off\` cancels.`,
      level: "warning",
    });
    h.tick(next);
    expect(h.sent).toStrictEqual([
      first,
      {
        message: {
          customType: "retry",
          content: `Retried after the usage limit reset at @${String(resetAt)}`,
          display: true,
        },
        options: { triggerTurn: true },
      },
      first,
    ]);
    expect(h.sentTimes).toStrictEqual([60_000, resetAt, next]);
    expect(pending(h)).toStrictEqual(empty);
  });

  test("accepting a usage wait clears the streak immediately even if a new run replaces it", () => {
    const h = scenario("rpc");
    expect(fail(h)).toStrictEqual(edit);
    h.tick(60_000);
    expect(fail(h, { resetsAt: 14_460_000 })).toStrictEqual(edit);
    h.tick(7_500_000);
    expect(h.input("extension")).toStrictEqual({ action: "continue" });
    expect(h.timerCount()).toBe(1);
    expect(fail(h)).toStrictEqual(edit);
    expect(h.notifications.at(-1)).toStrictEqual({
      message: "Provider error. Retry planned for @7560000 (attempt 1); `/retry off` cancels.",
      level: "warning",
    });
    h.tick(7_560_000);
    h.tick(15_060_000);
    expect(h.sent).toStrictEqual([first, first]);
    expect(h.sentTimes).toStrictEqual([60_000, 7_560_000]);
    expect(pending(h)).toStrictEqual(empty);
  });
});

const persistReset = { resetsAt: 60_000 };

function diskSession(onCleanup: (cleanup: () => void) => void) {
  const dir = mkdtempSync(resolve(".retry-session-"));
  onCleanup(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  vi.stubEnv("HOME", dir);
  vi.stubEnv("PI_CODING_AGENT_DIR", join(dir, "agent"));
  const sessions = join(dir, "sessions");
  mkdirSync(sessions);
  return { dir, sessions, manager: SessionManager.create(dir, sessions) };
}

describe("session files and copies", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("a disk reopen reads off across branches, but a fork copying it starts on", async ({
    onTestFinished,
  }) => {
    const { dir, sessions, manager } = diskSession(onTestFinished);
    const h = scenario("rpc", {}, 0, manager);
    const branch = manager.appendMessage({ role: "user", content: "branch point", timestamp: 1 });
    manager.appendMessage({ role: "user", content: "old branch", timestamp: 2 });
    await h.command("on");
    await h.command("off");
    const toggleId = manager.getLeafId();
    manager.branch(branch);
    h.navigateTree();
    manager.appendMessage({ role: "user", content: "new branch", timestamp: 3 });
    h.shutdown();
    const path = String(manager.getSessionFile());
    const reopened = SessionManager.open(path, sessions, dir);
    expect(reopened.getSessionId()).toBe(manager.getSessionId());
    expect(reopened.getBranch().map(({ id }) => id)).not.toContain(toggleId);
    expect(reopened.getEntries().map(({ id }) => id)).toContain(toggleId);
    const same = scenario("rpc", {}, 0, reopened);
    expect(fail(same)).toBeUndefined();
    expect(pending(same)).toStrictEqual(empty);
    const fork = SessionManager.forkFrom(path, dir, sessions);
    expect(fork.getSessionId()).not.toBe(manager.getSessionId());
    expect(fork.getEntries()).toStrictEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "custom",
          customType: type,
          data: { version: 1, enabled: false, sessionId: manager.getSessionId() },
        }),
      ]),
    );
    const fresh = scenario("rpc", {}, 0, fork);
    expect(fail(fresh, persistReset)).toStrictEqual(edit);
    fresh.tick(60_000);
    expect(fresh.sentTimes).toStrictEqual([60_000]);
  });

  test("a new ID over a clone of the parent's entries does not inherit off", async () => {
    const parent = SessionManager.inMemory();
    const old = scenario("rpc", {}, 0, parent);
    await old.command("off");
    const copied = parent.getEntries();
    const clone = SessionManager.inMemory(parent.getCwd(), undefined, copied);
    expect(clone.getSessionId()).not.toBe(parent.getSessionId());
    expect(clone.getEntries()).toStrictEqual(copied);
    expect(fail(old, persistReset)).toBeUndefined();
    const fresh = scenario("rpc", {}, 0, clone);
    expect(fail(fresh, persistReset)).toStrictEqual(edit);
    fresh.tick(60_000);
    expect(fresh.sentTimes).toStrictEqual([60_000]);
    expect(pending(fresh)).toStrictEqual(empty);
  });

  test("turning off before the first message creates no file, and a new session defaults on", async ({
    onTestFinished,
  }) => {
    const { dir, sessions, manager } = diskSession(onTestFinished);
    const h = scenario("tui", {}, 0, manager);
    await h.command("off");
    h.shutdown();
    expect(existsSync(String(manager.getSessionFile()))).toBe(false);
    expect(readdirSync(sessions)).toStrictEqual([]);
    const rebuilt = scenario("tui", {}, 0, manager);
    expect(fail(rebuilt, persistReset)).toBeUndefined();
    expect(pending(rebuilt)).toStrictEqual(empty);
    const newManager = SessionManager.create(dir, sessions);
    const fresh = scenario("tui", {}, 0, newManager);
    expect(newManager.getSessionId()).not.toBe(manager.getSessionId());
    const before = newManager.getEntries();
    expect(fail(fresh, persistReset)).toStrictEqual(edit);
    expect(newManager.getEntries()).toStrictEqual(before);
    fresh.shutdown();
    fresh.tick(660_000);
    expect(fresh.sent).toStrictEqual([]);
    expect(pending(fresh)).toStrictEqual(empty);
    expect(readdirSync(sessions)).toStrictEqual([]);
  });
});
