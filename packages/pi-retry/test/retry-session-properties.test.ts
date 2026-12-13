import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, integers, record, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { USAGE_LIMIT_CHANNEL } from "../../shared/usage-limit";
import { registerRetry } from "../retry";
import { assistantEntry, fakePi } from "./fake-pi";

const RETRY_TYPE = "retry";
const SETTING_TYPE = "pi-retry-toggle";

const args = ["", "  ", "on", "off"] as const;
type Argument = (typeof args)[number];
type Host = ReturnType<typeof fakePi>;

function sessionHost(session: SessionManager, reason: Parameters<Host["startSession"]>[0]) {
  const pi = fakePi("rpc", {}, session);
  registerRetry(pi.pi, pi.deps);
  pi.startSession(reason);
  return pi;
}

function toggleRecord(sessionId: string, enabled: boolean) {
  return { version: 1, enabled, sessionId };
}

function checkToggleNotice(pi: Host, enabled: boolean, failed: boolean): void {
  const warning = failed
    ? " Saving it failed, so it lasts only until this session is reloaded or reopened."
    : "";
  assert.deepEqual(pi.notifications.at(-1), {
    level: "info",
    message: `Retry is ${enabled ? "on" : "off"} for this session.${warning}`,
  });
}

class History {
  private readonly saved = new Map<string, boolean>();
  private pi: Host;
  private enabled = true;
  private pending = false;

  session: SessionManager;
  private readonly delay: number;

  constructor(session: SessionManager, delay: number) {
    this.session = session;
    this.delay = delay;
    this.pi = sessionHost(session, "startup");
  }

  say(message: string): string {
    return this.session.appendMessage({ role: "user", content: message, timestamp: 0 });
  }

  async toggle(choice: Argument, failWrite: boolean): Promise<void> {
    const next = choice.trim() === "" ? !this.enabled : choice === "on";
    const sessionId = this.session.getSessionId();
    const append = this.pi.pi.appendEntry;
    const writes: Array<unknown> = [];
    this.pi.pi.appendEntry = (customType, data) => {
      writes.push({ customType, data, timers: this.pi.timerCount() });
      if (failWrite) {
        throw new Error("synthetic append failure");
      }
      append(customType, data);
    };
    try {
      await this.pi.command(choice);
    } finally {
      this.pi.pi.appendEntry = append;
    }
    this.enabled = next;
    this.pending = next && this.pending;
    assert.deepEqual(writes, [
      {
        customType: SETTING_TYPE,
        data: toggleRecord(sessionId, next),
        timers: Number(this.pending),
      },
    ]);
    if (!failWrite) {
      this.saved.set(sessionId, next);
    }
    checkToggleNotice(this.pi, next, failWrite);
    this.checkWait();
    this.probe();
  }

  probe(): void {
    const entryCount = this.session.getEntries().length;
    this.pi.startRun();
    this.pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: this.pi.deps.now() + this.delay });
    const result = this.pi.settle("error", [assistantEntry("failed", "error")]);
    assert.equal(
      this.session.getEntries().length,
      entryCount,
      "waiting does not persist a session entry",
    );
    this.pending = this.enabled;
    assert.deepEqual(
      result,
      this.enabled
        ? { entries: [{ type: "context_edit", targetId: "failed", replacement: null }] }
        : undefined,
    );
    this.checkWait();
  }

  private checkWait(): void {
    assert.equal(this.pi.timerCount(), Number(this.pending), "active wait in current runtime");
    assert.equal(this.pi.widgetText(RETRY_TYPE) !== undefined, this.pending);
    assert.deepEqual(this.pi.sent, [], "no background submission");
  }

  rebuild(reason: Parameters<Host["startSession"]>[0], reopen = () => this.session): void {
    this.dispose();
    this.session = reopen();
    this.enabled = this.saved.get(this.session.getSessionId()) ?? true;
    this.pi = sessionHost(this.session, reason);
    this.pi.advanceTo(this.delay);
    this.checkWait();
    this.probe();
  }

  tree(first: string): void {
    this.session.branch(first);
    this.pi.navigateTree();
    this.pending = false;
    this.checkWait();
    this.probe();
  }

  noise(kind: (typeof decorations)[number]): void {
    const sessionId = this.session.getSessionId();
    const data = toggleRecord(sessionId, !(this.saved.get(sessionId) ?? true));
    const noise = {
      "future-version": () => this.session.appendCustomEntry(SETTING_TYPE, { ...data, version: 2 }),
      "wrong-value": () =>
        this.session.appendCustomEntry(SETTING_TYPE, { ...data, enabled: "off" }),
      "foreign-session": () =>
        this.session.appendCustomEntry(SETTING_TYPE, { ...data, sessionId: "foreign" }),
      "other-extension": () => this.session.appendCustomEntry("fixture", data),
      "non-custom-noise": () =>
        this.session.appendCustomMessageEntry(SETTING_TYPE, "not a setting", false, data),
      "null-data": () => this.session.appendCustomEntry(SETTING_TYPE, null),
    };
    noise[kind]();
  }

  dispose(): void {
    this.pi.shutdown();
    this.pending = false;
    this.pi.advanceTo(this.pi.deps.now() + this.delay);
    this.checkWait();
  }
}

const scenarios = [
  "tree-before-toggle-then-reopen",
  "fork-copies-off",
  "compact-while-off",
  "no-first-message-file",
  "failed-on-then-rebuilt",
  "failed-off-then-successful-on",
] as const;
const decorations = [
  "future-version",
  "wrong-value",
  "foreign-session",
  "other-extension",
  "non-custom-noise",
  "null-data",
] as const;
const labels = [
  ...scenarios,
  ...decorations,
  "failed-save-with-armed-wait",
  "reload-with-armed-wait",
] as const;
type HistoryHit = Hit<(typeof labels)[number]>;

function diskPath(session: SessionManager): string {
  const path = session.getSessionFile();
  assert.ok(path !== undefined);
  return path;
}

function newSession(history: History): SessionManager {
  history.session.newSession();
  return history.session;
}

async function finishHistory(
  history: History,
  scenario: (typeof scenarios)[number],
  first: string,
  dir: string,
  hit: HistoryHit,
): Promise<void> {
  const finishes = {
    "tree-before-toggle-then-reopen": () => {
      const toggleId = history.session.getLeafId();
      history.tree(first);
      history.say("new branch before the toggle");
      assert.equal(
        history.session.getBranch().some(({ id }) => id === toggleId),
        false,
      );
      history.rebuild("resume", () => SessionManager.open(diskPath(history.session), dir, dir));
    },
    "fork-copies-off": () => {
      const parent = history.session.getSessionId();
      const toggleId = history.session.getLeafId();
      const leaf = history.say("fork from here");
      history.rebuild("fork", () => {
        history.session.createBranchedSession(leaf);
        assert.notEqual(history.session.getSessionId(), parent);
        assert.ok(
          history.session.getEntries().some(({ id }) => id === toggleId),
          "the fork actually copied the parent's off entry",
        );
        return history.session;
      });
    },
    "compact-while-off": () => {
      const kept = history.say("first retained message");
      history.session.appendCompaction("older work summarized", kept, 4000);
      history.rebuild("reload");
    },
    "no-first-message-file": () => {
      assert.equal(
        existsSync(diskPath(history.session)),
        false,
        "toggles alone do not write a session file",
      );
      history.rebuild("reload");
      history.rebuild("new", () => newSession(history));
    },
    "failed-on-then-rebuilt": async () => {
      await history.toggle("on", true);
      history.rebuild("reload");
      hit("reload-with-armed-wait");
    },
    "failed-off-then-successful-on": async () => {
      await history.toggle("on", false);
      await history.toggle("off", true);
      hit("failed-save-with-armed-wait");
      await history.toggle("on", false);
      history.rebuild("reload");
      hit("reload-with-armed-wait");
    },
  };
  await history.toggle("off", false);
  await finishes[scenario]();
  hit(scenario);
}

function drawHistory(tc: TestCase) {
  return tc.draw(
    record({
      scenario: sampledFrom(scenarios),
      delay: integers({ minValue: 1, maxValue: 240_000 }),
      firstBranch: booleans(),
      steps: arrays(
        record({
          choice: sampledFrom(args),
          failWrite: booleans(),
          decoration: sampledFrom(decorations),
          reload: booleans(),
        }),
        { minSize: 1, maxSize: 8 },
      ),
    }),
  );
}

function branchTarget(history: History, firstBranch: boolean): string {
  const first = history.say("first message");
  const second = history.say("second message");
  return firstBranch ? first : second;
}

async function assertHistory(tc: TestCase, hit: HistoryHit, dir: string): Promise<void> {
  const trace = drawHistory(tc);
  tc.note(JSON.stringify(trace));
  const { scenario, steps, delay, firstBranch } = trace;
  const onDisk =
    scenario === "tree-before-toggle-then-reopen" || scenario === "no-first-message-file";
  const session = onDisk ? SessionManager.create(dir, dir) : SessionManager.inMemory(dir);
  const history = new History(session, delay);
  try {
    const first = scenario === "no-first-message-file" ? "" : branchTarget(history, firstBranch);
    for (const step of steps) {
      await history.toggle(step.choice, step.failWrite);
      history.noise(step.decoration);
      if (step.reload) {
        history.rebuild("reload");
        hit(step.decoration);
      }
    }
    await finishHistory(history, scenario, first, dir, hit);
  } finally {
    history.dispose();
  }
}

const cases = 100;

describe("retry session history properties", () => {
  test(
    "RT15 and RT16 reconstruct only successful same-session toggles, without pending waits",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "pi-retry-history-"));
      try {
        await reachRun(propertySettings(cases), labels, async (tc, hit) =>
          assertHistory(tc, hit, dir),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    propertyTimeout(5000, cases),
  );
});
