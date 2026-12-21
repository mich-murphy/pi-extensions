import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";
import { USAGE_LIMIT_CHANNEL } from "../../shared/usage-limit";
import { registerRetry } from "../retry";
import { assistantEntry, fakePi, userEntry } from "./fake-pi";
import type { TestUsageNotice } from "./fake-pi";

const RETRY_TYPE = "retry";
const MINUTE = 60_000;
const MAX_WAIT_MS = 24 * 60 * 60 * 1000;
const RESETS_AT = 90 * MINUTE;
const NOTICE = { provider: "claude", resetsAt: RESETS_AT };

function harness(mode: ExtensionContext["mode"] = "tui", random = () => 0) {
  const pi = fakePi(mode);
  registerRetry(pi.pi, { ...pi.deps, random });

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
  test.each([
    ["usage limit", NOTICE, undefined],
    ["transient", null, "Connection error."],
  ] as const)(
    "preserves preceding independent settlement drafts on a %s omission",
    (_reason, notice, error) => {
      const pi = harness();
      pi.startRun();
      pi.publish("usage-limit", notice);
      const metadata = { type: "custom" as const, customType: "other-owner", data: { count: 1 } };
      const update = { ...metadata, data: { count: 2 } };
      const entries = [metadata, update];

      expect(
        pi.settle("error", [userEntry("u1"), assistantEntry("a1", "error", error)], entries),
      ).toStrictEqual({
        entries: [metadata, update, { type: "context_edit", targetId: "a1", replacement: null }],
      });
      expect(entries).toStrictEqual([metadata, update]);
    },
  );

  test.each(["tui", "rpc"] as const)(
    "does not attach a compaction reset to an overflow Pi already omitted in %s mode",
    (mode) => {
      const pi = harness(mode);
      pi.startRun();
      const overflow = assistantEntry("overflow", "error", "prompt is too long");
      pi.endTurn();
      pi.publish(USAGE_LIMIT_CHANNEL, NOTICE);
      const result = pi.settle("error", [
        assistantEntry("earlier", "error", "Connection error."),
        { ...overflow, messages: [] },
      ]);

      expect(result).toBeUndefined();
      expect(pi.timerCount()).toBe(0);
      expect(pi.notifications).toStrictEqual([]);
      expect(pi.appended).toStrictEqual([]);
      expect(pi.stderr).toStrictEqual([]);
    },
  );

  test("does not rearm a connection failure Pi omitted during retry cancellation", () => {
    const pi = harness();
    pi.startRun();
    const failure = assistantEntry("failure", "error", "Connection error.");
    expect(pi.settle("error", [{ ...failure, messages: [] }])).toBeUndefined();
    expect(pi.timerCount()).toBe(0);
  });

  test("a late reset cannot replace the foreground retry delay", () => {
    const pi = harness();
    pi.startRun();
    pi.endTurn();
    pi.publish(USAGE_LIMIT_CHANNEL, NOTICE);
    pi.settle("error", [assistantEntry("a", "error", "Connection error.")]);
    pi.advanceTo(MINUTE);
    expect(pi.sent).toHaveLength(1);
  });

  test("a summary reset cannot turn an authentication error into a retry", () => {
    const pi = harness();
    pi.startRun();
    pi.endTurn();
    pi.publish(USAGE_LIMIT_CHANNEL, NOTICE);
    expect(pi.settle("error", [assistantEntry("a", "error", "Invalid API key")])).toBeUndefined();
    expect(pi.timerCount()).toBe(0);
  });

  test("omits the failed attempt and shows the retry target", () => {
    const pi = harness();

    const result = failOnUsageLimit(pi);

    expect(result).toStrictEqual({
      entries: [{ type: "context_edit", targetId: "a1", replacement: null }],
    });
    expect(pi.notifications).toStrictEqual([
      {
        message: "Usage limit reached. Retry planned for t+90m; `/retry off` cancels.",
        level: "warning",
      },
    ]);
    expect(pi.widgetText(RETRY_TYPE)).toBe(
      "⏸ Usage limit reached · target t+90m · /retry off to cancel",
    );
    expect(pi.timerCount()).toBe(1);
  });
});

describe("usage reset deadlines", () => {
  test.each([MAX_WAIT_MS - 15_000, MAX_WAIT_MS])(
    "waits for minute rounding and jitter at reset %d",
    (resetsAt) => {
      const pi = harness("tui", () => 0.75);
      expect(failOnUsageLimit(pi, { resetsAt })).toBeDefined();
      const due = MAX_WAIT_MS + 45_000;
      pi.advanceTo(due - 1, "scheduled");
      expect(pi.sentTimes).toStrictEqual([]);
      pi.advanceTo(due + 2 * MINUTE, "scheduled");
      expect(pi.sentTimes).toStrictEqual([due]);
    },
  );

  test("leaves a reset more than 24 h away visible without waiting", () => {
    const pi = harness();
    expect(failOnUsageLimit(pi, { resetsAt: MAX_WAIT_MS + 1 })).toBeUndefined();
    expect(pi.timerCount()).toBe(0);
    expect(pi.notifications).toStrictEqual([]);
  });
});

describe("cancelling a scheduled resume", () => {
  test("switching providers during a Claude lookup prevents a later wait", () => {
    const pi = harness("rpc");
    pi.startRun();
    pi.selectModel("different-provider");
    pi.publish(USAGE_LIMIT_CHANNEL, NOTICE);
    pi.settle("error", [assistantEntry("a1", "error")]);
    expect(pi.timerCount()).toBe(0);
    pi.advanceTo(RESETS_AT + MINUTE);
    expect(pi.sent).toStrictEqual([]);
  });

  test("switching providers during a failing Claude turn prevents a transient retry", () => {
    const pi = harness("rpc");
    pi.startRun();
    pi.selectModel("different-provider");
    pi.endTurn();
    pi.settle("error", [assistantEntry("a1", "error", "Connection error.")]);
    expect(pi.timerCount()).toBe(0);
    pi.startRun();
    pi.endTurn();
    pi.settle("error", [assistantEntry("a2", "error", "Connection error.", "different-provider")]);
    expect(pi.timerCount()).toBe(1);
  });

  test("only a switch away from the Claude providers cancels a wait", () => {
    const pi = harness();
    failOnUsageLimit(pi);
    pi.selectModel("claude-sdk");
    expect(pi.timerCount()).toBe(1);
    pi.selectModel("different-provider");
    expect(pi.timerCount()).toBe(0);
    expect(pi.widgetText(RETRY_TYPE)).toBeUndefined();
    pi.advanceTo(RESETS_AT + MINUTE);
    expect(pi.sent).toStrictEqual([]);
  });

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
    const legacy: AgentMessage = { ...marker, customType: "auto-resume" };

    expect(pi.context([user, legacy, marker])).toStrictEqual({ messages: [user] });
  });

  test("renders as a dim transcript line", () => {
    const pi = harness();

    expect(pi.renderMarker("Retried after the usage limit reset at t+90m")).toBe(
      "↻ Retried after the usage limit reset at t+90m",
    );
    expect(pi.renderMarker([{ type: "text", text: "x" }])).toBe("↻");
    expect(pi.renderMarker("Auto-resumed after the usage limit reset", "auto-resume")).toBe(
      "↻ Auto-resumed after the usage limit reset",
    );
  });
});

describe("print and JSON modes", () => {
  test.each([
    {
      mode: "print",
      stderr: [`Usage limit resets at 1970-01-01T01:30:00.000+00:00`],
      entries: [],
    },
    {
      mode: "json",
      stderr: [],
      entries: [{ customType: RETRY_TYPE, data: { resetsAt: RESETS_AT } }],
    },
  ] as const)(
    "still reports the provider reset after a failed summary in $mode mode",
    ({ mode, stderr, entries }) => {
      vi.stubEnv("TZ", "Etc/UTC");
      const pi = harness(mode);
      pi.startRun();
      pi.endTurn();
      pi.publish(USAGE_LIMIT_CHANNEL, NOTICE);
      const overflow = assistantEntry("overflow", "error", "prompt is too long");
      expect(pi.settle("error", [{ ...overflow, messages: [] }])).toBeUndefined();
      expect(pi.timerCount()).toBe(0);
      expect(pi.stderr).toStrictEqual(stderr);
      vi.unstubAllEnvs();
      expect(pi.appended).toStrictEqual(entries);
    },
  );

  test("JSON mode records a far reset as a session entry", () => {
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
