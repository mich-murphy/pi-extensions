import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { USAGE_LIMIT_CHANNEL } from "../../shared/usage-limit";
import {
  RETRY_TYPE,
  CHECK_INTERVAL_MS,
  LEGACY_RETRY_TYPE,
  MAX_WAIT_MS,
  registerRetry,
} from "../retry";
import { assistantEntry, fakePi, userEntry } from "./fake-pi";
import type { TestUsageNotice } from "./fake-pi";

const MINUTE = CHECK_INTERVAL_MS;
const RESETS_AT = 90 * MINUTE;
const NOTICE = { provider: "claude", resetsAt: RESETS_AT };

function harness(mode: ExtensionContext["mode"] = "tui") {
  const pi = fakePi(mode);
  registerRetry(pi.pi, pi.deps);

  return pi;
}

function failOnUsageLimit(pi: ReturnType<typeof harness>, notice: TestUsageNotice = NOTICE) {
  pi.startRun();
  pi.publish(USAGE_LIMIT_CHANNEL, notice);

  return pi.settle("error", [userEntry("u1"), assistantEntry("a1", "error")]);
}

const marker: AgentMessage = {
  role: "custom",
  customType: RETRY_TYPE,
  content: "Retried",
  display: true,
  timestamp: 0,
};

describe("waiting for a usage limit to reset", () => {
  test("omits the failed attempt and shows when Pi will continue", () => {
    const pi = harness();

    const result = failOnUsageLimit(pi);

    expect(result).toStrictEqual({
      entries: [{ type: "context_edit", targetId: "a1", replacement: null }],
    });
    expect(pi.notifications).toStrictEqual([
      {
        message: "Usage limit reached. Pi will continue at t+90m; `/retry off` cancels.",
        level: "warning",
      },
    ]);
    expect(pi.widgetText(RETRY_TYPE)).toBe(
      "⏸ Usage limit reached · retry at t+90m · /retry off to cancel",
    );
    expect(pi.timerCount()).toBe(1);
  });
});

describe("cancelling a scheduled resume", () => {
  test("a new prompt takes over", () => {
    const pi = harness();
    failOnUsageLimit(pi);

    expect(pi.input("interactive")).toStrictEqual({ action: "continue" });

    expect(pi.notifications.at(-1)).toStrictEqual({
      message: "Retry cancelled: your new prompt takes over.",
      level: "info",
    });
    expect(pi.widgetText(RETRY_TYPE)).toBeUndefined();
    pi.advanceTo(RESETS_AT);
    expect(pi.sent).toStrictEqual([]);

    expect(
      failOnUsageLimit(pi, { provider: "claude", resetsAt: RESETS_AT + MINUTE }),
    ).toBeDefined();
    expect(pi.input("rpc")).toStrictEqual({ action: "continue" });
    expect(pi.timerCount()).toBe(0);
    expect(pi.widgetText(RETRY_TYPE)).toBeUndefined();
    pi.advanceTo(RESETS_AT + MINUTE);
    expect(pi.sent).toStrictEqual([]);
  });

  test("input with nothing scheduled is passed through silently", () => {
    const pi = harness();

    expect(pi.input("rpc")).toStrictEqual({ action: "continue" });
    expect(pi.notifications).toStrictEqual([]);
  });
});

describe("/retry", () => {
  test("rejects other arguments", async () => {
    const pi = harness();

    await pi.command("later");

    expect(pi.notifications).toStrictEqual([
      { message: "Usage: /retry [on|off]", level: "warning" },
    ]);
  });
});

describe("the resume marker", () => {
  test("is hidden from the model", () => {
    const pi = harness();
    const user: AgentMessage = { role: "user", content: "go", timestamp: 0 };

    const other: AgentMessage = { ...marker, customType: "other" };

    expect(pi.context([user, marker])).toStrictEqual({ messages: [user] });
    expect(pi.context([user])).toBeUndefined();
    expect(pi.context([other])).toBeUndefined();
  });

  test("hides markers saved under the old type from the model", () => {
    const pi = harness();
    const user: AgentMessage = { role: "user", content: "go", timestamp: 0 };
    const legacy: AgentMessage = { ...marker, customType: LEGACY_RETRY_TYPE };

    expect(LEGACY_RETRY_TYPE).toBe("auto-resume");
    expect(pi.context([user, legacy, marker])).toStrictEqual({ messages: [user] });
  });

  test("renders as a dim transcript line", () => {
    const pi = harness();

    expect(pi.renderMarker("Retried after the usage limit reset at t+90m")).toBe(
      "↻ Retried after the usage limit reset at t+90m",
    );
    expect(pi.renderMarker([{ type: "text", text: "x" }])).toBe("↻");
    expect(pi.renderMarker("Auto-resumed after the usage limit reset", LEGACY_RETRY_TYPE)).toBe(
      "↻ Auto-resumed after the usage limit reset",
    );
  });
});

describe("print and JSON modes", () => {
  test("JSON mode records the reset as a session entry", () => {
    const pi = harness("json");

    expect(failOnUsageLimit(pi, { resetsAt: MAX_WAIT_MS * 2 })).toBeUndefined();

    expect(pi.appended).toStrictEqual([
      { customType: RETRY_TYPE, data: { resetsAt: MAX_WAIT_MS * 2 } },
    ]);
    expect(pi.stderr).toStrictEqual([]);
  });
});

describe("malformed reset dates", () => {
  test.each(["print", "json"] as const)("rejects invalid dates in %s mode", (mode) => {
    const pi = harness(mode);

    for (const resetsAt of [
      Number.NaN,
      Infinity,
      -Infinity,
      8.64e15 + 1,
      -8.64e15 - 1,
      Number.MAX_VALUE,
    ]) {
      expect(failOnUsageLimit(pi, { resetsAt })).toBeUndefined();
    }
    expect(failOnUsageLimit(pi, null)).toBeUndefined();

    expect(pi.timerCount()).toBe(0);
    expect(pi.notifications).toStrictEqual([]);
    expect(pi.stderr).toStrictEqual([]);
    expect(pi.appended).toStrictEqual([]);
  });
});
