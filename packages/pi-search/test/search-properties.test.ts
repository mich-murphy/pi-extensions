import assert from "node:assert/strict";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { stateful } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import type { Hit } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import { registerSearch } from "../search.ts";
import { fakePi, manualScheduler } from "./fake-pi.ts";
import { newSession, user } from "./session.ts";

const SEARCH_TOOL = "search_history";
const READ_TOOL = "read_history";
const SETTING_TYPE = "pi-search-toggle";

const BASE = ["read", "bash"];
const STEPS = 16;
const UNSAVED = " Saving it failed, so it lasts only until this session is reloaded or reopened.";
const PENDING = " The search tools appear after the first compaction.";

const LABELS = [
  "declared after a compaction",
  "withdrawn by /tree",
  "off while declared",
  "on before a compaction",
  "restart restored off",
  "failed save",
  "foreign or malformed setting ignored",
  "invalid argument",
  "warm-up drained",
] as const;

type Label = (typeof LABELS)[number];

class Driver {
  readonly session: SessionManager = newSession();
  fake = fakePi(this.session, BASE);
  scheduler = manualScheduler();
  saved: boolean | undefined;
  enabled = true;

  constructor(readonly hit: Hit<Label>) {
    user(this.session, "start");
    this.start();
  }

  start(): void {
    this.fake = fakePi(this.session, BASE);
    this.scheduler = manualScheduler();
    registerSearch(this.fake.pi, this.scheduler.scheduler);
    this.enabled = this.saved ?? true;
    this.fake.emit("session_start");
  }

  compacted(): boolean {
    return this.session.getBranch().some((entry) => entry.type === "compaction");
  }

  declared(): boolean {
    return this.enabled && this.compacted();
  }

  check(tc: TestCase): void {
    const active = this.fake.active();
    tc.note(
      `enabled=${String(this.enabled)} compacted=${String(this.compacted())} active=${active.join(",")}`,
    );
    assert.deepEqual(active, this.declared() ? [...BASE, SEARCH_TOOL, READ_TOOL] : BASE);

    if (this.declared()) {
      this.hit("declared after a compaction");
    }
  }

  async command(tc: TestCase, args: string, next: boolean | undefined): Promise<void> {
    const fail = next !== undefined && tc.draw(booleans(), "save fails");
    const wasDeclared = this.declared();
    this.fake.failSaves(fail);
    await this.fake.command(args);
    this.fake.failSaves(false);
    const notice = this.fake.notices.at(-1);

    if (next === undefined) {
      assert.deepEqual(notice, { message: "Usage: /search [on|off]", level: "warning" });
      this.hit("invalid argument");
      return;
    }

    this.enabled = next;

    if (!fail) {
      this.saved = next;
    }

    const pending = next && !this.compacted() ? PENDING : "";
    assert.deepEqual(notice, {
      message: `History search is ${next ? "on" : "off"} for this session.${pending}${fail ? UNSAVED : ""}`,
      level: fail ? "warning" : "info",
    });
    this.reachedBy(next, wasDeclared, fail);
  }

  reachedBy(next: boolean, wasDeclared: boolean, fail: boolean): void {
    if (fail) {
      this.hit("failed save");
    }

    if (!next && wasDeclared) {
      this.hit("off while declared");
    }

    if (next && !this.compacted()) {
      this.hit("on before a compaction");
    }
  }
}

const machine: stateful.StateMachine<Driver> = {
  rules: {
    set: async (tc, driver) => {
      const next = tc.draw(booleans(), "on");
      await driver.command(tc, next ? "on" : " off ", next);
    },
    toggle: async (tc, driver) => {
      await driver.command(tc, "", !driver.enabled);
    },
    invalid: async (tc, driver) => {
      await driver.command(
        tc,
        tc.draw(sampledFrom(["ON", "off now", "maybe"]), "argument"),
        undefined,
      );
    },
    append: (_tc, driver) => {
      user(driver.session, "more work");
    },
    compact: (tc, driver) => {
      const ids = driver.session.getBranch().map((entry) => entry.id);
      driver.session.appendCompaction("Summary.", tc.draw(sampledFrom(ids), "first kept"), 100);
      driver.fake.emit("session_compact");
    },
    tree: (tc, driver) => {
      const wasDeclared = driver.declared();
      const ids = driver.session.getBranch().map((entry) => entry.id);
      driver.session.branch(tc.draw(sampledFrom(ids), "branch to"));
      driver.fake.emit("session_tree");

      if (wasDeclared && !driver.declared()) {
        driver.hit("withdrawn by /tree");
      }
    },
    restart: (_tc, driver) => {
      driver.start();

      if (driver.saved === false) {
        driver.hit("restart restored off");
      }
    },
    foreign: (tc, driver) => {
      driver.session.appendCustomEntry(
        SETTING_TYPE,
        tc.draw(
          sampledFrom([
            { version: 1, enabled: !driver.enabled, sessionId: "another-session" },
            { version: 2, enabled: !driver.enabled, sessionId: "session-a" },
            { version: 1, enabled: "off", sessionId: "session-a" },
          ]),
          "foreign setting",
        ),
      );
      driver.start();
      driver.hit("foreign or malformed setting ignored");
    },
    drain: (_tc, driver) => {
      driver.scheduler.runAll();
      assert.equal(driver.scheduler.runAll(), 0);

      if (driver.declared()) {
        driver.hit("warm-up drained");
      }
    },
  },
  invariants: {
    toolsFollowSettingAndBranch: (tc, driver) => {
      driver.check(tc);
    },
  },
};

describe("search registration properties", () => {
  test(
    "the tools are declared exactly when search is on and the branch has a compaction, across commands, failed saves, restarts and /tree",
    async () => {
      const hits = await reachRun(propertySettings(), LABELS, async (tc, hit) => {
        await stateful.runAsync(tc, machine, new Driver(hit), { stepCount: STEPS });
      });

      expect(hits.size).toBe(LABELS.length);
    },
    propertyTimeout(30_000),
  );
});
