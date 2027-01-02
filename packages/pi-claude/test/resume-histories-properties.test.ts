import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { arrays, integers, sampledFrom, tuples } from "@hegeldev/hegel/generators";
import { afterEach, describe, expect, test, vi } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import { fakePi, resumeScenario } from "./support/resume-host";

const edit = { entries: [{ type: "context_edit", targetId: "a1", replacement: null }] };
const empty = [0, undefined];
const minute = 60_000;

type Scenario = ReturnType<typeof resumeScenario>;

const pending = (host: Scenario) => [host.timerCount(), host.widgetText()];

function assertSends(h: Scenario, sent: ReadonlyArray<number>) {
  expect(h.sent).toStrictEqual(
    sent.map((at) => ({
      at,
      message: {
        customType: "claude-resume",
        content: "Resumed after the usage limit reset at @120000",
        display: true,
      },
      options: { triggerTurn: true },
    })),
  );
  expect(h.submissions).toStrictEqual(sent.map(() => ({ timers: 0, widget: undefined })));
}

function runWallCorrections(h: Scenario, corrections: ReadonlyArray<number>) {
  const reset = 120_000;
  expect(h.fail(reset)).toStrictEqual(edit);
  h.advanceTo(59_999);
  h.jumpWallBy(-60_000);
  let offset = -60_000;
  const sent: Array<number> = [];
  let check = minute;
  const finalCorrection = (corrections.length + 2) * minute;
  for (const delta of [0, ...corrections, finalCorrection]) {
    h.advanceTo(check - 1);
    h.jumpWallBy(delta);
    offset += delta;
    h.advanceTo(check);
    const wall = check + offset;
    if (sent.length === 0 && wall >= reset) {
      sent.push(wall);
    }
    assertSends(h, sent);
    expect(pending(h)).toStrictEqual(
      sent.length === 0
        ? [
            1,
            "<warning>⏸ </warning><muted>Usage limit reached · target @120000 · </muted><dim>/claude resume off to cancel</dim>",
          ]
        : empty,
    );
    check += sent.length === 0 ? Math.min(minute, reset - wall) : minute;
  }
  const announced = [
    {
      text: "Usage limit reached. Resume planned for @120000; `/claude resume off` cancels.",
      level: "warning",
    },
  ];
  expect(h.notifications).toStrictEqual(announced);
  h.advanceTo(check + 10 * minute);
  assertSends(h, sent);
  expect(sent).toHaveLength(1);
}

describe("ordered reset histories", () => {
  test("uses the original provider deadline across repeated wall clock corrections", () => {
    assertHegel(propertySettings(12), (tc) => {
      const h = resumeScenario(fakePi(tc.draw(sampledFrom(["tui", "rpc"] as const))));
      const shifts = tc.draw(
        arrays(integers({ minValue: -120_000, maxValue: 90_000 }), { minSize: 2, maxSize: 5 }),
      );
      runWallCorrections(h, shifts);
    });
  });
});

function withWriteProbe(manager: SessionManager) {
  const h = fakePi("rpc", manager);
  let writable = true;
  const writes: Array<{ customType: string; data: unknown; timers: number }> = [];
  const pi: typeof h.pi = {
    ...h.pi,
    appendEntry(customType, data) {
      writes.push({ customType, data, timers: h.timerCount() });
      if (!writable) {
        throw new Error("Synthetic write failure");
      }
      h.pi.appendEntry(customType, data);
    },
  };
  return {
    ...resumeScenario({ ...h, pi }),
    writes,
    writable(value: boolean) {
      writable = value;
    },
  };
}

const commands = ["", "on", "off"] as const;
const validity = [true, false];
const type = "pi-claude-resume-toggle";

type Change = readonly [(typeof commands)[number], boolean, boolean, number];

function rebuild(old: ReturnType<typeof withWriteProbe>, manager: SessionManager) {
  old.fire("session_shutdown", { type: "session_shutdown" });
  old.advanceTo(600_000);
  expect(old.sent).toStrictEqual([]);
  expect(pending(old)).toStrictEqual([0, undefined]);
  const fresh = withWriteProbe(manager);
  expect(pending(fresh)).toStrictEqual([0, undefined]);
  return fresh;
}

function assertPreferenceNotice(host: Scenario, live: boolean, savedSuccessfully: boolean) {
  const state = live ? "on" : "off";
  const name = `Claude resume is ${state} for this session.`;
  expect(host.notifications.at(-1)).toStrictEqual(
    savedSuccessfully
      ? { text: name, level: "info" }
      : {
          text: `${name} Saving it failed, so it lasts only until this session is reloaded or reopened.`,
          level: "warning",
        },
  );
}

function savedPreferences(manager: SessionManager) {
  return manager
    .getEntries()
    .flatMap((entry) => (entry.type === "custom" && entry.customType === type ? [entry.data] : []));
}

function assertReset(host: Scenario, reset: number, live: boolean) {
  expect(host.fail(reset)).toStrictEqual(live ? edit : undefined);
}

function assertPreferenceHistory(history: ReadonlyArray<Change>) {
  const manager = SessionManager.inMemory();
  const sessionId = manager.getSessionId();
  const saved: Array<boolean> = [];
  let live = true;
  let host = withWriteProbe(manager);
  for (const [command, savedSuccessfully, reopen, reset] of history) {
    const before = Number(live);
    assertReset(host, reset, live);
    expect(host.timerCount()).toBe(before);
    const writes = host.writes.length;
    host.writable(savedSuccessfully);
    host.resume.command(command, host.ctx);
    live = command === "" ? live : command === "on";
    if (command !== "" && savedSuccessfully) {
      saved.push(live);
    }
    const timers = before * Number(live);
    expect(host.timerCount()).toBe(timers);
    expect(host.writes.slice(writes)).toStrictEqual(
      command === ""
        ? []
        : [
            {
              customType: type,
              data: { version: 1, enabled: live, sessionId },
              timers,
            },
          ],
    );
    assertPreferenceNotice(host, live, command === "" || savedSuccessfully);
    expect(savedPreferences(manager)).toStrictEqual(
      saved.map((enabled) => ({ version: 1, enabled, sessionId })),
    );
    if (reopen) {
      manager.appendCustomEntry("irrelevant", { version: 1, enabled: !live, sessionId });
      host = rebuild(host, manager);
      live = saved.at(-1) ?? true;
    }
    assertReset(host, reset, live);
  }
  host.fire("session_shutdown", { type: "session_shutdown" });
  expect(pending(host)).toStrictEqual([0, undefined]);
}

describe("ordered preference histories", () => {
  test("reloads the last committed preference across successful and failed live edits", () => {
    assertHegel(propertySettings(12), (tc) => {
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
      assertPreferenceHistory(sequence);
    });
  });
});

function diskSession(onCleanup: (cleanup: () => void) => void) {
  const dir = mkdtempSync(resolve(".resume-session-"));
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

  test("a disk reopen reads off across branches, but a fork copying it starts on", ({
    onTestFinished,
  }) => {
    const { dir, sessions, manager } = diskSession(onTestFinished);
    const h = resumeScenario(fakePi("rpc", manager));
    const branch = manager.appendMessage({ role: "user", content: "branch point", timestamp: 1 });
    manager.appendMessage({ role: "user", content: "old branch", timestamp: 2 });
    h.resume.command("on", h.ctx);
    h.resume.command("off", h.ctx);
    const toggleId = manager.getLeafId();
    manager.branch(branch);
    h.fire("session_tree", { type: "session_tree" });
    manager.appendMessage({ role: "user", content: "new branch", timestamp: 3 });
    h.fire("session_shutdown", { type: "session_shutdown" });
    const path = String(manager.getSessionFile());
    const reopened = SessionManager.open(path, sessions, dir);
    expect(reopened.getSessionId()).toBe(manager.getSessionId());
    expect(reopened.getBranch().map(({ id }) => id)).not.toContain(toggleId);
    expect(reopened.getEntries().map(({ id }) => id)).toContain(toggleId);
    const same = resumeScenario(fakePi("rpc", reopened));
    expect(same.fail()).toBeUndefined();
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
    const fresh = resumeScenario(fakePi("rpc", fork));
    expect(fresh.fail()).toStrictEqual(edit);
    fresh.advanceTo(60_000);
    expect(fresh.sent.map(({ at }) => at)).toStrictEqual([60_000]);
  });

  test("a new ID over a clone of the parent's entries does not inherit off", () => {
    const parent = SessionManager.inMemory();
    const old = resumeScenario(fakePi("rpc", parent));
    old.resume.command("off", old.ctx);
    const copied = parent.getEntries();
    const clone = SessionManager.inMemory(parent.getCwd(), undefined, copied);
    expect(clone.getSessionId()).not.toBe(parent.getSessionId());
    expect(clone.getEntries()).toStrictEqual(copied);
    expect(old.fail()).toBeUndefined();
    const fresh = resumeScenario(fakePi("rpc", clone));
    expect(fresh.fail()).toStrictEqual(edit);
    fresh.advanceTo(60_000);
    expect(fresh.sent.map(({ at }) => at)).toStrictEqual([60_000]);
    expect(pending(fresh)).toStrictEqual(empty);
  });

  test("turning off before the first message creates no file, and a new session defaults on", ({
    onTestFinished,
  }) => {
    const { dir, sessions, manager } = diskSession(onTestFinished);
    const h = resumeScenario(fakePi("tui", manager));
    h.resume.command("off", h.ctx);
    h.fire("session_shutdown", { type: "session_shutdown" });
    expect(existsSync(String(manager.getSessionFile()))).toBe(false);
    expect(readdirSync(sessions)).toStrictEqual([]);
    const rebuilt = resumeScenario(fakePi("tui", manager));
    expect(rebuilt.fail()).toBeUndefined();
    expect(pending(rebuilt)).toStrictEqual(empty);
    const newManager = SessionManager.create(dir, sessions);
    const fresh = resumeScenario(fakePi("tui", newManager));
    expect(newManager.getSessionId()).not.toBe(manager.getSessionId());
    const before = newManager.getEntries();
    expect(fresh.fail()).toStrictEqual(edit);
    expect(newManager.getEntries()).toStrictEqual(before);
    fresh.fire("session_shutdown", { type: "session_shutdown" });
    fresh.advanceTo(660_000);
    expect(fresh.sent).toStrictEqual([]);
    expect(pending(fresh)).toStrictEqual(empty);
    expect(readdirSync(sessions)).toStrictEqual([]);
  });
});
