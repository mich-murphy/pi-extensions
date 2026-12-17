import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { stateful } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import type { Hit } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import { ledgerPath } from "../ledger.ts";
import { registerFeedbackToggle } from "../toggle.ts";
import { fakePi } from "./fake-pi.ts";

const TOOL = "harness_feedback";
const ENTRY = "pi-feedback-toggle";
const sessions = ["original", "fork"] as const;
const milestones = [
  "reason after failed save",
  "third toggle",
  "restart before save",
  "restart after save",
  "copied off ignored",
] as const;
type Id = (typeof sessions)[number];
type Model = { saved: boolean | undefined; current: boolean };

function register(root: string, session: SessionManager) {
  const pi = fakePi(join(root, "packages"), root, session);
  const reasons: Array<string> = [];
  const toggle = registerFeedbackToggle(pi.pi, {
    tool: TOOL,
    active: () => true,
    report: async (reason) => {
      reasons.push(reason);
    },
    triage: async () => {
      reasons.push("<triage>");
    },
    changed: () => undefined,
    note: () => ` Ledger: ${ledgerPath(root)}.`,
    expose: (exposure) => {
      pi.registerTestTool(TOOL, exposure);
    },
  });
  pi.registerTestTool(TOOL, "direct");
  pi.start("resume");
  return { ...pi, reasons, enabled: toggle.enabled };
}

class Driver {
  readonly model = new Map<Id, Model>();
  readonly history = new Map<Id, SessionManager>();
  id: Id = "original";
  pi: ReturnType<typeof register>;

  constructor(readonly root: string) {
    this.pi = this.open(this.id);
  }

  open(id: Id) {
    const session = this.history.get(id) ?? SessionManager.inMemory(this.root, { id });
    this.history.set(id, session);
    const saved = this.model.get(id)?.saved;
    this.model.set(id, { saved, current: saved ?? true });
    this.id = id;
    return register(this.root, session);
  }

  get expected(): Model {
    const model = this.model.get(this.id);
    if (model === undefined) {
      throw new Error(`no model for ${this.id}`);
    }
    return model;
  }

  check() {
    const current = this.expected.current;
    assert.equal(this.pi.enabled(), current);
    assert.deepEqual(
      this.pi.active().toSorted(),
      current ? ["bash", TOOL, "read"] : ["bash", "read"],
    );
  }

  async command(tc: TestCase, args: string, next: boolean | undefined, fail: boolean) {
    tc.note(`${this.id}: /feedback ${JSON.stringify(args)} (append fault: ${String(fail)})`);
    const before = this.pi.notes.length;
    const reasonsBefore = this.pi.reasons.length;
    const noticesBefore = this.pi.notifications.length;
    this.pi.failAppends(fail ? new Error("synthetic disk failure") : undefined);
    await this.pi.command(args);
    assert.deepEqual(this.pi.reasons.slice(reasonsBefore), next === undefined ? [args.trim()] : []);
    if (next !== undefined) {
      this.expected.current = next;
    }
    const newNotes = this.pi.notes.slice(before);
    if (next !== undefined && !fail) {
      this.expected.saved = next;
      assert.deepEqual(newNotes, [
        { customType: ENTRY, data: { version: 1, enabled: next, sessionId: this.id } },
      ]);
    } else {
      assert.deepEqual(newNotes, []);
    }
    if (next === undefined) {
      assert.equal(this.pi.notifications.length, noticesBefore);
    } else {
      this.checkNotice(next, fail);
    }
    this.check();
  }

  checkNotice(next: boolean, fail: boolean) {
    const notice = this.pi.notifications.at(-1);
    const state = next ? "on" : "off";
    assert.equal(notice?.level, fail ? "warning" : "info");
    assert.ok(
      notice?.message.includes(
        fail
          ? `is ${state} for now, but the setting could not be saved: synthetic disk failure`
          : `is ${state} for this session.`,
      ),
    );
  }

  restart(tc: TestCase, id: Id) {
    tc.note(`restart ${id}`);
    this.pi = this.open(id);
    this.check();
  }

  inject(tc: TestCase) {
    const data = tc.draw(
      sampledFrom([
        { version: 2, enabled: !this.expected.current, sessionId: this.id },
        { version: 1, enabled: "off", sessionId: this.id },
        { version: 1, enabled: !this.expected.current, sessionId: "obsolete" },
      ]),
      "irrelevant setting",
    );
    this.pi.sessionManager.appendCustomEntry(ENTRY, data);
  }
}

const machine: stateful.StateMachine<Driver> = {
  rules: {
    set: async (tc, driver) => {
      const next = tc.draw(booleans(), "enabled");
      await driver.command(tc, next ? " on " : " off ", next, tc.draw(booleans(), "save fails"));
    },
    toggle: async (tc, driver) => {
      await driver.command(tc, "", !driver.expected.current, tc.draw(booleans(), "save fails"));
    },
    reason: async (tc, driver) => {
      await driver.command(
        tc,
        tc.draw(sampledFrom(["ON", " off extra ", "unknown", "on off"]), "reason"),
        undefined,
        false,
      );
    },
    inject: (tc, driver) => {
      driver.inject(tc);
    },
    restart: (tc, driver) => {
      driver.restart(tc, tc.draw(sampledFrom(sessions), "session to reopen"));
    },
  },
};

async function crossBoundaries(
  tc: TestCase,
  driver: Driver,
  hit: Hit<(typeof milestones)[number]>,
) {
  await driver.command(tc, "off", false, true);
  await driver.command(tc, "off extra", undefined, false);
  hit("reason after failed save");
  driver.restart(tc, "original");
  hit("restart before save");

  await driver.command(tc, "on", true, false);
  for (const next of [false, true, false]) {
    await driver.command(tc, "", next, false);
  }
  hit("third toggle");
  await driver.command(tc, "on", true, true);
  driver.inject(tc);
  driver.restart(tc, "original");
  hit("restart after save");
  const fork = SessionManager.inMemory(driver.root, { id: "fork" });
  fork.appendCustomEntry(ENTRY, { version: 1, enabled: false, sessionId: "original" });
  driver.history.set("fork", fork);
  driver.restart(tc, "fork");
  hit("copied off ignored");
}

describe("session feedback setting", () => {
  test(
    "restores each session's latest saved recording setting independently of temporary changes",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "pi-feedback-toggle-property-"));
      try {
        await reachRun(propertySettings(), milestones, async (tc, hit) => {
          const driver = new Driver(root);
          expect(driver.pi.enabled()).toBe(true);
          await crossBoundaries(tc, driver, hit);
          await stateful.runAsync(tc, machine, driver, { stepCount: 12 });
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    propertyTimeout(5000),
  );
});
