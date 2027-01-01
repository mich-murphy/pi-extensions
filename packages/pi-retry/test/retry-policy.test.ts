import process from "node:process";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, onTestFinished as afterCurrentTest, test, vi } from "vitest";
import { createAgentSdkStream } from "../../pi-claude/bridge";
import { SdkQueryError, SdkResultError } from "../../pi-claude/sdk/errors";
import retry from "../index";
import type { RetrySettingsInput } from "../retry";
import { assistantEntry, fakePi, userEntry } from "./fake-pi";
import {
  closeTurn,
  fail,
  observation,
  pending,
  scenario,
  withWriteProbe,
} from "./support/scenario";

const error = assistantEntry("a1", "error", "Connection error.");
const older = assistantEntry("old", "error", "Connection error.");
const metadata: ProjectedSessionEntry = {
  sourceEntry: { type: "custom", id: "meta", parentId: "a1", timestamp: "", customType: "other" },
  messages: [],
};
const custom: ProjectedSessionEntry = {
  sourceEntry: {
    type: "custom_message",
    id: "note",
    parentId: "a1",
    timestamp: "",
    customType: "other",
    content: "newer",
    display: true,
  },
  messages: [
    { role: "custom", customType: "other", content: "newer", display: true, timestamp: 0 },
  ],
};
const edit = { entries: [{ type: "context_edit", targetId: "a1", replacement: null }] };
const transientWidget = "⏸ Provider error · attempt 1 · target @60000 · /retry off to cancel";
const transientWarning = {
  message: "Provider error. Retry planned for @60000 (attempt 1); `/retry off` cancels.",
  level: "warning",
};
const usageWidget = "⏸ Usage limit reached · target @5400000 · /retry off to cancel";
const omitted = (entry: ProjectedSessionEntry): ProjectedSessionEntry => ({
  ...entry,
  messages: [],
});
const usageWarning = {
  message: "Usage limit reached. Retry planned for @5400000; `/retry off` cancels.",
  level: "warning",
};
const reset = { provider: "claude", resetsAt: 5_400_000 };
const quiet = {
  timers: 0,
  widget: undefined,
  notifications: [],
  sent: [],
  stderr: [],
  appended: [],
};

const waitingForUsage = { ...quiet, timers: 1, widget: usageWidget, notifications: [usageWarning] };
const waitingForTransient = {
  ...quiet,
  timers: 1,
  widget: transientWidget,
  notifications: [transientWarning],
};

describe("selecting the failed attempt", () => {
  test("walks past metadata and omits the latest visible failed assistant", () => {
    const h = scenario("rpc");
    closeTurn(h);
    const latest = assistantEntry("latest-generated-id-7", "error", "Connection error.");
    expect(h.settle("error", [older, latest, metadata])).toStrictEqual({
      entries: [{ type: "context_edit", targetId: "latest-generated-id-7", replacement: null }],
    });
    expect(observation(h)).toStrictEqual(waitingForTransient);
  });

  test.each([
    ["newer user", "error", [older, userEntry("u2"), metadata]],
    ["newer custom message", "error", [older, custom]],
    ["successful assistant", "error", [older, assistantEntry("stop", "stop")]],
    [
      "omitted overflow",
      "error",
      [older, omitted(assistantEntry("overflow", "error", "prompt is too long"))],
    ],
    ["omitted connection failure", "error", [omitted(error)]],
    ["metadata alone", "error", [metadata]],
    ["completed outcome", "completed", [error]],
    ["already-aborted outcome", "aborted", [error]],
  ] as const)("does not retry past this tail: %s", (_label, outcome, context) => {
    for (const mode of ["tui", "rpc"] as const) {
      const h = scenario(mode);
      closeTurn(h, reset);
      expect(h.settle(outcome, [...context])).toBeUndefined();
      h.tick(600_000);
      expect(observation(h)).toStrictEqual(quiet);
    }
  });
});

function unscopedReset(provider: null | undefined): { resetsAt: number } {
  const fields = { provider };
  return { resetsAt: 5_400_000, ...fields };
}

describe("foreground usage notices", () => {
  test.each([
    [
      "transient without a foreground notice",
      undefined,
      "Connection error.",
      edit,
      waitingForTransient,
    ],
    ["permanent without a foreground notice", undefined, "Invalid API key", undefined, quiet],
    ["matching foreground notice", reset, "Invalid API key", edit, waitingForUsage],
    [
      "mismatched foreground notice",
      { ...reset, provider: "other" },
      "Connection error.",
      undefined,
      quiet,
    ],
  ] as const)(
    "does not let a post-turn reset change a %s",
    (_label, foreground, text, result, expected) => {
      for (const mode of ["tui", "rpc"] as const) {
        for (const late of [[], [{ resetsAt: 5_400_000 }], [{ resetsAt: 7_200_000 }]]) {
          const h = scenario(mode);
          closeTurn(h, foreground);
          for (const notice of late) {
            h.publish("usage-limit", notice);
          }
          expect(h.settle("error", [assistantEntry("a1", "error", text)])).toStrictEqual(result);
          expect(observation(h)).toStrictEqual(expected);
        }
      }
    },
  );

  test.each([
    {
      name: "current turn",
      publish: (h: ReturnType<typeof scenario>) => {
        h.publish("usage-limit", reset);
      },
      result: edit,
      expected: waitingForUsage,
    },
    {
      name: "valid replacement",
      publish: (h: ReturnType<typeof scenario>) => {
        h.publish("usage-limit", { ...reset, provider: "other" });
        h.publish("usage-limit", reset);
      },
      result: edit,
      expected: waitingForUsage,
    },
    {
      name: "malformed replacement",
      publish: (h: ReturnType<typeof scenario>) => {
        h.publish("usage-limit", reset);
        h.publish("usage-limit", { resetsAt: "not an epoch" });
      },
      result: undefined,
      expected: quiet,
    },
    {
      name: "old turn",
      publish: (h: ReturnType<typeof scenario>) => {
        h.publish("usage-limit", reset);
        h.endTurn();
        h.startTurn();
      },
      result: undefined,
      expected: quiet,
    },
    {
      name: "old run",
      publish: (h: ReturnType<typeof scenario>) => {
        h.publish("usage-limit", reset);
        h.endTurn();
        h.startRun();
      },
      result: undefined,
      expected: quiet,
    },
    {
      name: "abandoned branch",
      publish: (h: ReturnType<typeof scenario>) => {
        h.publish("usage-limit", reset);
        h.navigateTree();
      },
      result: undefined,
      expected: quiet,
    },
    {
      name: "shut down runtime",
      publish: (h: ReturnType<typeof scenario>) => {
        h.publish("usage-limit", reset);
        h.shutdown();
      },
      result: undefined,
      expected: quiet,
    },
    {
      name: "unrelated channel",
      publish: (h: ReturnType<typeof scenario>) => {
        h.publish("account-limit", reset);
      },
      result: undefined,
      expected: quiet,
    },
  ])("consumes only the latest valid notice from the $name", ({ publish, result, expected }) => {
    const h = scenario("rpc");
    h.startRun();
    publish(h);
    h.endTurn();
    const tail = [assistantEntry("a1", "error", "Invalid API key")];
    expect(h.settle("error", tail)).toStrictEqual(result);
    expect(observation(h)).toStrictEqual(expected);
    expect(h.settle("error", tail)).toBeUndefined();
    expect(observation(h)).toStrictEqual(expected);
  });

  test("ignores a reset published before the first turn", () => {
    const h = scenario("rpc");
    h.publish("usage-limit", reset);
    expect(h.settle("error", [assistantEntry("a1", "error", "Invalid API key")])).toBeUndefined();
    expect(observation(h)).toStrictEqual(quiet);
  });

  test("a second failure in the same run replaces the first wait instead of adding one", () => {
    const h = scenario("rpc");
    closeTurn(h);
    expect(h.settle("error", [error])).toStrictEqual(edit);
    expect(h.settle("error", [error])).toStrictEqual(edit);
    expect(h.timerCount()).toBe(1);
    h.tick(600_000);
    expect(h.sentTimes).toStrictEqual([60_000]);
    expect(pending(h)).toStrictEqual([0, undefined]);
  });

  test.each(["not an epoch", "5400000"])(
    "a string reset %s discards the earlier reset and restores transient classification",
    (resetsAt) => {
      const h = scenario("rpc");
      h.startRun();
      h.publish("usage-limit", reset);
      h.publish("usage-limit", { resetsAt });
      h.endTurn();
      expect(h.settle("error", [error])).toStrictEqual(edit);
      expect(observation(h)).toStrictEqual(waitingForTransient);
      h.tick(60_000);
      h.tick(600_000);
      expect(h.sentTimes).toStrictEqual([60_000]);
      expect(pending(h)).toStrictEqual([0, undefined]);
    },
  );

  test.each([
    ["aborted", [error]],
    ["completed", [error]],
    ["error", [error, userEntry("newer")]],
  ] as const)("a rejected %s settlement still consumes the notice", (outcome, tail) => {
    const h = scenario();
    closeTurn(h, reset);
    expect(h.settle(outcome, [...tail])).toBeUndefined();
    expect(h.settle("error", [assistantEntry("a1", "error", "Invalid API key")])).toBeUndefined();
    expect(observation(h)).toStrictEqual(quiet);
  });

  test.each([
    ["no provider", { resetsAt: 5_400_000 }, "cerebras"],
    ["a null provider", unscopedReset(null), "cerebras"],
    ["an explicitly undefined provider", unscopedReset(undefined), "cerebras"],
    ["exact non-Claude provider", { provider: "cerebras", resetsAt: 5_400_000 }, "cerebras"],
    ["Claude SDK notice for Claude", { provider: "claude-sdk", resetsAt: 5_400_000 }, "claude"],
    ["Claude notice for Claude SDK", reset, "claude-sdk"],
  ] as const)(
    "accepts a reset with %s even for a non-transient error",
    (_label, notice, failed) => {
      const h = scenario();
      expect(fail(h, notice, "Invalid API key", failed)).toStrictEqual(edit);
      expect(observation(h)).toStrictEqual(waitingForUsage);
    },
  );
});

function assertAssistant(
  message: unknown,
): asserts message is Parameters<typeof isRetryableAssistantError>[0] {
  if (
    typeof message !== "object" ||
    message === null ||
    !("role" in message) ||
    message.role !== "assistant"
  ) {
    throw new TypeError("Expected the fixture to project an assistant message");
  }
}

describe("retryable provider failures", () => {
  test.each([
    ["Provider response: 503 Service Unavailable (request id abc)", "openai"],
    ["OAuth refresh failed for openai: fetch failed", "openai"],
    ["Connection error.", "claude"],
    ["Upstream: terminated [request xyz]", "cerebras"],
    ["fetch failed", "cerebras"],
    ["Our servers are currently overloaded. Please try again later.", "claude"],
    ["OpenAI Responses stream ended before a terminal response event", "openai"],
  ])("arms when the latest error is %s", (text, provider) => {
    const h = scenario("rpc");
    closeTurn(h);
    expect(h.settle("error", [older, assistantEntry("a1", "error", text, provider)])).toStrictEqual(
      edit,
    );
    expect(observation(h)).toStrictEqual(waitingForTransient);
  });

  test.each([
    [
      "unexplained result",
      new SdkResultError({ terminalReason: undefined, category: "provider" }),
      "Claude Code stopped with an error but did not say why.",
    ],
    [
      "unexplained startup",
      SdkQueryError.fromCause("start", new Error("offline unclassified failure")),
      "Claude Code failed to start with an unexpected error.",
    ],
  ])(
    "matches the emitted %s exactly, not its request-ID variant",
    async (_label, failure, expected) => {
      vi.useFakeTimers({ now: 0, toFake: ["Date"] });
      const diagnostic = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      afterCurrentTest(() => {
        diagnostic.mockRestore();
        vi.useRealTimers();
      });
      const stream = createAgentSdkStream({
        model: {
          id: "offline",
          name: "Offline",
          api: "claude-sdk",
          provider: "claude-sdk",
          baseUrl: "offline://synthetic",
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          reasoning: false,
          contextWindow: 200_000,
          maxTokens: 1024,
        },
        context: normalizeContext({ messages: [] }),
        options: undefined,
        async *run() {
          yield { type: "failed", error: failure };
        },
      });
      const emitted = await stream.result();
      expect(emitted.errorMessage).toBe(expected);
      expect(emitted.stopReason).toBe("error");
      const h = scenario("rpc");
      closeTurn(h);
      expect(
        h.settle("error", [
          {
            sourceEntry: {
              type: "message",
              id: "a1",
              parentId: null,
              timestamp: "",
              message: emitted,
            },
            messages: [emitted],
          },
        ]),
      ).toStrictEqual(edit);
      expect(observation(h)).toStrictEqual(waitingForTransient);
      const near = scenario();
      expect(fail(near, undefined, `${expected} (request id abc)`, "claude-sdk")).toBeUndefined();
      expect(observation(near)).toStrictEqual(quiet);
    },
  );

  test.each([
    '429 {"code":"insufficient_quota"}',
    "prompt is too long: fetch failed",
    "401 Unauthorized: invalid x-api-key",
    "400 invalid_request_error: messages: field required",
    "Claude reached its budget limit and stopped.",
    "Request was cancelled by the user.",
    "prompt is too long: 213000 tokens > 200000 maximum",
    "context_length_exceeded: terminated",
    "Something unexpected happened",
    "Claude kept going without Pi",
  ])("does not fall back to an older error when the latest says %s", (text) => {
    const h = scenario();
    closeTurn(h);
    expect(h.settle("error", [older, assistantEntry("a1", "error", text)])).toBeUndefined();
    expect(observation(h)).toStrictEqual(quiet);
  });

  test("a failed reply without error text leaves no wait or retry", () => {
    const h = scenario("rpc");
    closeTurn(h);
    expect(h.settle("error", [older, assistantEntry("a1", "error")])).toBeUndefined();
    h.tick(600_000);
    expect(observation(h)).toStrictEqual(quiet);
  });

  test("keeps an HTTP 413 visible even when Pi classifies it as retryable", () => {
    const h = scenario("rpc");
    const entry = assistantEntry("a1", "error", "413 Connection error.");
    expect(entry.messages).toHaveLength(1);
    const [message] = entry.messages;
    assertAssistant(message);
    expect(isRetryableAssistantError(message)).toBe(true);
    expect(fail(h, undefined, "413 Connection error.")).toBeUndefined();
    expect(observation(h)).toStrictEqual(quiet);
  });
});

const invalid = {
  message: "Invalid piRetry.transient settings; using the defaults.",
  level: "warning",
};
const exhausted = {
  message: "Provider error persists after 0 automatic retries. Send a message to continue.",
  level: "warning",
};

function warning(target: number, attempt = 1) {
  return {
    message: `Provider error. Retry planned for @${String(target)} (attempt ${String(attempt)}); \`/retry off\` cancels.`,
    level: "warning",
  };
}

function settings(transient: unknown): RetrySettingsInput {
  return { piRetry: { transient } };
}

const nullFields = { enabled: null, delaysMinutes: null, maxAttempts: null, windowMinutes: null };
const legacy = { transient: { delaysMinutes: [0.125], windowMinutes: 0.125, maxAttempts: 1 } };
const inherited = <T extends object>(own: T, proto: object): T => {
  Object.setPrototypeOf(own, proto);
  return own;
};
const junk = {
  ["__proto__"]: { enabled: false },
  constructor: false,
  prototype: true,
  toString: 0,
  unknownKey: false,
};

describe("reading transient settings", () => {
  test.each([
    ["missing root", undefined, 60_000],
    ["null root", null, 60_000],
    ["array root", [], 60_000],
    ["false root", false, 60_000],
    ["string root", "settings", 60_000],
    ["no sections", {}, 60_000],
    ["null transient fields", settings(nullFields), 60_000],
    ["null transient object", settings(null), 60_000],
    ["legacy only", { autoResume: legacy }, 7500],
    ["null current with legacy", { piRetry: null, autoResume: legacy }, 7500],
    ["undefined current with legacy", { piRetry: undefined, autoResume: legacy }, 7500],
    ["empty current over legacy", { piRetry: {}, autoResume: legacy }, 60_000],
    [
      "partial current over legacy",
      { piRetry: { transient: { delaysMinutes: [0.375] } }, autoResume: legacy },
      22_500,
    ],
    [
      "inherited section ignored",
      inherited({ autoResume: legacy }, { piRetry: { transient: { enabled: false } } }),
      7500,
    ],
    [
      "inherited transient ignored",
      { piRetry: inherited({ ...junk }, { transient: { enabled: false } }) },
      60_000,
    ],
    [
      "own fields amid inherited settings and junk",
      {
        ...junk,
        piRetry: {
          ...junk,
          transient: inherited(
            { ...junk, delaysMinutes: [0.25], windowMinutes: null },
            { enabled: false, delaysMinutes: [9], maxAttempts: 0, windowMinutes: 0.125 },
          ),
        },
      },
      15_000,
    ],
    [
      "large valid window and delay beyond 300 minutes",
      settings({ delaysMinutes: [300.125], windowMinutes: 301 }),
      18_007_500,
    ],
  ] as const)("resolves %s without a validation warning", (_label, configuration, due) => {
    const h = scenario("rpc");
    h.setSettings(configuration);
    expect(fail(h)).toStrictEqual(edit);
    expect(h.notifications).toStrictEqual([warning(due)]);
    h.tick(due - 1);
    expect(h.sent).toStrictEqual([]);
    h.tick(due);
    h.tick(due + 60_000);
    expect(h.sentTimes).toStrictEqual([due]);
    expect(pending(h)).toStrictEqual([0, undefined]);
  });

  test.each([
    ["boolean section", { piRetry: true, autoResume: legacy }],
    ["function section", { piRetry: () => ({}) }],
    ["transient array", settings([])],
    ["enabled string", settings({ enabled: "false", delaysMinutes: [7] })],
    ["empty delays", settings({ delaysMinutes: [] })],
    ["zero delay", settings({ delaysMinutes: [1, 0] })],
    ["negative delay", settings({ delaysMinutes: [-1] })],
    ["NaN delay", settings({ delaysMinutes: [Number.NaN] })],
    ["infinite delay", settings({ delaysMinutes: [Infinity] })],
    ["string delay", settings({ delaysMinutes: ["1"] })],
    ["zero count", settings({ maxAttempts: 0 })],
    ["negative count", settings({ maxAttempts: -1 })],
    ["fractional count", settings({ maxAttempts: 0.5 })],
    ["infinite count", settings({ maxAttempts: Infinity })],
    ["zero window", settings({ windowMinutes: 0 })],
    ["negative window", settings({ windowMinutes: -1 })],
    ["negative infinite window", settings({ windowMinutes: -Infinity })],
    ["NaN window", settings({ windowMinutes: Number.NaN })],
    ["boolean window", settings({ windowMinutes: true })],
  ] as const)("uses all defaults for %s", (_label, configuration) => {
    const h = scenario("tui", configuration);
    expect(fail(h)).toStrictEqual(edit);
    expect(h.notifications).toStrictEqual([invalid, warning(60_000)]);
    h.tick(59_999);
    expect(h.sent).toStrictEqual([]);
    h.tick(60_000);
    expect(h.sentTimes).toStrictEqual([60_000]);
    expect(pending(h)).toStrictEqual([0, undefined]);
  });

  test.each([
    ["piRetry", { enabled: "false" }, { delaysMinutes: [1, 0] }],
    ["autoResume", { maxAttempts: 0.5 }, { windowMinutes: -1 }],
  ] as const)(
    "rereads %s and warns only once even after different invalid updates",
    (section, firstBad, secondBad) => {
      const h = scenario("rpc", { [section]: { transient: { enabled: false } } });
      const entries = [
        [{ delaysMinutes: [4] }, 240_000, 1],
        [{ delaysMinutes: [9], enabled: false, ...firstBad }, 360_000, 2],
        [{ delaysMinutes: [9], enabled: false, ...secondBad }, 660_000, 3],
        [{ delaysMinutes: [5] }, 960_000, 4],
      ] as const;
      for (const [transient, due, attempt] of entries) {
        h.setSettings({ [section]: { transient } });
        expect(fail(h)).toStrictEqual(edit);
        h.tick(due - 1);
        expect(h.sent).toHaveLength(attempt - 1);
        h.tick(due);
        expect(h.sent.at(-1)?.message.content).toBe(
          `Retried after a transient provider error (attempt ${String(attempt)})`,
        );
        expect(pending(h)).toStrictEqual([0, undefined]);
      }
      expect(h.notifications).toStrictEqual([
        warning(240_000),
        invalid,
        warning(360_000, 2),
        warning(660_000, 3),
        warning(960_000, 4),
      ]);
      expect(h.sentTimes).toStrictEqual([240_000, 360_000, 660_000, 960_000]);
    },
  );

  test("disabling only transient retry still permits a usage wait until retry is turned off", async () => {
    const h = scenario("rpc", settings({ enabled: false }));
    expect(fail(h)).toBeUndefined();
    expect(h.notifications).toStrictEqual([]);
    const notice = { resetsAt: 60_000 };
    expect(fail(h, notice, "Invalid API key")).toStrictEqual(edit);
    expect(h.timerCount()).toBe(1);
    await h.command("off");
    expect(fail(h, notice, "Invalid API key")).toBeUndefined();
    expect(pending(h)).toStrictEqual([0, undefined]);
    h.tick(660_000);
    expect(h.sent).toStrictEqual([]);
  });

  test.each([
    ["historic large finite delay", 0, 1e12],
    ["overflowing multiplication", 0, Number.MAX_VALUE],
    ["one millisecond beyond the maximum date", 8_639_999_999_940_001, 1],
  ] as const)("gives up cleanly before formatting %s", (_label, now, delay) => {
    const h = scenario(
      "tui",
      settings({ delaysMinutes: [delay], windowMinutes: delay, maxAttempts: Number.MAX_VALUE }),
    );
    h.jumpWallBy(now);
    expect(fail(h)).toBeUndefined();
    expect(h.notifications).toStrictEqual([exhausted]);
    expect(pending(h)).toStrictEqual([0, undefined]);
    expect(h.sent).toStrictEqual([]);
  });

  test.each([
    ["exact maximum date", 8_639_999_999_940_000, 1, 8_640_000_000_000_000],
    ["exact minimum date", -8_640_000_000_000_000, Number.MIN_VALUE, -8_640_000_000_000_000],
    ["a very large but representable deadline", 0, 1e10, 600_000_000_000_000],
  ] as const)("arms a wait for %s without clamping valid settings", (_label, now, delay, label) => {
    const h = scenario(
      "rpc",
      settings({ delaysMinutes: [delay], windowMinutes: delay, maxAttempts: Number.MAX_VALUE }),
    );
    h.jumpWallBy(now);
    expect(fail(h)).toStrictEqual(edit);
    expect(h.notifications).toStrictEqual([warning(label)]);
    expect(pending(h)).toStrictEqual([
      1,
      `⏸ Provider error · attempt 1 · target @${String(label)} · /retry off to cancel`,
    ]);
    h.shutdown();
    expect(pending(h)).toStrictEqual([0, undefined]);
  });
});

const visibleOverflow = assistantEntry("overflow", "error", "prompt is too long");
const overflow = omitted(visibleOverflow);

describe("non-interactive reporting", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  test.each(["print", "json"] as const)(
    "%s leaves a transient error visible without reporting or retrying",
    (mode) => {
      const h = scenario(mode);
      expect(fail(h)).toBeUndefined();
      h.tick(600_000);
      expect(observation(h)).toStrictEqual(quiet);
    },
  );

  test.each([5_400_000, 172_800_000, 8_640_000_000_000_000])(
    "JSON appends raw reset %s even after the turn, with retry off and the overflow omitted",
    async (resetsAt) => {
      const manager = SessionManager.inMemory();
      const h = scenario("json", {}, 0, manager);
      await h.command("off");
      closeTurn(h);
      h.publish("usage-limit", { provider: "claude", resetsAt });
      expect(
        h.settle("error", [assistantEntry("old", "error", "Connection error."), overflow]),
      ).toBeUndefined();
      h.tick(600_000);
      expect(manager.getEntries().map((entry) => entry.type)).toStrictEqual(["custom", "custom"]);
      expect(observation(h)).toStrictEqual({
        ...quiet,
        appended: [
          {
            customType: "pi-retry-toggle",
            data: { version: 1, enabled: false, sessionId: manager.getSessionId() },
          },
          { customType: "retry", data: { resetsAt } },
        ],
        notifications: [{ message: "Retry is off for this session.", level: "info" }],
      });
    },
  );

  test.each([
    ["UTC", 0, 5_400_000, "Usage limit resets at 1970-01-01T01:30:00.000+00:00\n"],
    [
      "Australia/Melbourne",
      Date.UTC(2026, 11, 1),
      Date.UTC(2026, 11, 19, 2, 40),
      "Usage limit resets at 2026-12-19T13:40:00.000+11:00\n",
    ],
    ["Asia/Tokyo", 0, 8_640_000_000_000_000, "Usage limit resets at +275760-09-13T00:00:00.000Z\n"],
  ] as const)(
    "prints the exact newline-terminated reset on stderr in %s",
    async (tz, now, resetsAt, line) => {
      vi.stubEnv("TZ", tz);
      vi.useFakeTimers({ now });
      const h = fakePi("print");
      retry(h.pi);
      await h.command("off");
      closeTurn(h);
      h.publish("usage-limit", { resetsAt });
      const out = vi.spyOn(process.stdout, "write");
      const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      expect(h.settle("error", [overflow])).toBeUndefined();
      expect(err.mock.calls).toStrictEqual([[line]]);
      expect(out).not.toHaveBeenCalled();
      expect(h.appended).toHaveLength(1);
      expect(h.sent).toStrictEqual([]);
      expect(h.widgetText("retry")).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  const matchingReports = [
    ["print", { ...quiet, stderr: ["Usage limit resets at 1970-01-01T01:30:00.000+00:00"] }],
    ["json", { ...quiet, appended: [{ customType: "retry", data: { resetsAt: 5_400_000 } }] }],
  ] as const;
  const noReports = [
    ["print", quiet],
    ["json", quiet],
  ] as const;

  test.each([
    ["report a matching reset for a visible overflow", "claude", visibleOverflow, matchingReports],
    ["report a matching reset for an omitted overflow", "claude", overflow, matchingReports],
    [
      "ignore an unrelated provider's reset for a visible overflow",
      "unrelated",
      visibleOverflow,
      noReports,
    ],
    [
      "ignore an unrelated provider's reset for an omitted overflow",
      "unrelated",
      overflow,
      noReports,
    ],
  ] as const)(
    "print and JSON %s without starting another turn",
    (_label, provider, failure, reports) => {
      vi.stubEnv("TZ", "UTC");
      for (const [mode, expected] of reports) {
        const h = scenario(mode);
        closeTurn(h);
        h.publish("usage-limit", { provider, resetsAt: 5_400_000 });
        expect(h.settle("error", [failure])).toBeUndefined();
        expect(h.timerCount()).toBe(0);
        h.tick(6_000_000);
        expect(observation(h)).toStrictEqual(expected);
      }
    },
  );

  test.each([
    ["NaN", { resetsAt: Number.NaN }],
    ["positive infinity", { resetsAt: Infinity }],
    ["negative infinity", { resetsAt: -Infinity }],
    ["past maximum date", { resetsAt: 8_640_000_000_000_001 }],
    ["before minimum date", { resetsAt: -8_640_000_000_000_001 }],
    ["largest finite number", { resetsAt: Number.MAX_VALUE }],
    ["null", null],
    ["a string epoch", { resetsAt: "not an epoch" }],
    ["a numeric string epoch", { resetsAt: "5400000" }],
    ["no date", {}],
  ] as const)("ignores a reset payload with %s", (_label, notice) => {
    for (const mode of ["print", "json"] as const) {
      const h = scenario(mode);
      expect(fail(h, notice, "Invalid API key")).toBeUndefined();
      expect(observation(h)).toStrictEqual(quiet);
    }
  });
});

const noWait = [0, undefined];
const persistReset = { resetsAt: 60_000 };
const off = { message: "Retry is off for this session.", level: "info" };
const on = { message: "Retry is on for this session.", level: "info" };
const type = "pi-retry-toggle";

describe("session commands and persistence", () => {
  test.each([
    ["no argument", "", false, off, 0, undefined],
    ["whitespace", " \t ", false, off, 0, undefined],
    ["explicit off", "off", false, off, 0, undefined],
    ["explicit on", "on", true, on, 1, edit],
  ] as const)(
    "%s updates the live preference and writes one same-session record",
    async (_label, args, enabled, notice, timers, next) => {
      const manager = SessionManager.inMemory();
      const h = withWriteProbe(manager);
      expect(fail(h, persistReset)).toStrictEqual(edit);
      await h.command(args);
      expect(h.notifications.at(-1)).toStrictEqual(notice);
      expect(h.writes).toStrictEqual([
        {
          customType: type,
          data: { version: 1, enabled, sessionId: manager.getSessionId() },
          timers,
        },
      ]);
      expect(fail(h, persistReset)).toStrictEqual(next);
      expect(h.timerCount()).toBe(timers);
      h.shutdown();
    },
  );

  test("retry completion offers on and off, while an invalid command warns without cancelling or saving", async () => {
    const h = scenario();
    expect(fail(h, persistReset)).toStrictEqual(edit);
    const command = await h.command("later");
    expect(command.description).toBe(
      "Turn automatic retry after usage limits and transient provider errors on or off for this session",
    );
    expect(command.getArgumentCompletions("")).toStrictEqual([
      { value: "on", label: "on" },
      { value: "off", label: "off" },
    ]);
    expect(command.getArgumentCompletions("of")).toStrictEqual([{ value: "off", label: "off" }]);
    expect(h.notifications.at(-1)).toStrictEqual({
      message: "Usage: /retry [on|off]",
      level: "warning",
    });
    expect(h.appended).toStrictEqual([]);
    expect(h.timerCount()).toBe(1);
    h.tick(60_000);
    expect(h.sentTimes).toStrictEqual([60_000]);
  });

  test("a failed on applies immediately but an armed runtime reload trusts the last saved off", async () => {
    const manager = SessionManager.inMemory();
    const h = withWriteProbe(manager);
    await h.command("off");
    h.writable(false);
    await h.command("on");
    expect(h.notifications).toStrictEqual([
      off,
      {
        message:
          "Retry is on for this session. Saving it failed, so it lasts only until this session is reloaded or reopened.",
        level: "warning",
      },
    ]);
    expect(fail(h, persistReset)).toStrictEqual(edit);
    expect(h.timerCount()).toBe(1);
    expect(manager.getEntries()).toHaveLength(1);
    h.shutdown();
    const rebuilt = scenario("rpc", {}, 0, manager);
    expect(pending(rebuilt)).toStrictEqual(noWait);
    expect(fail(rebuilt)).toBeUndefined();
    h.tick(660_000);
    rebuilt.tick(660_000);
    expect(h.sent).toStrictEqual([]);
    expect(rebuilt.sent).toStrictEqual([]);
    expect(pending(h)).toStrictEqual(noWait);
  });

  test("a failed off cancels before writing and a later successful on restores the saved preference", async () => {
    const manager = SessionManager.inMemory();
    const h = withWriteProbe(manager);
    expect(fail(h, persistReset)).toStrictEqual(edit);
    h.writable(false);
    await h.command("off");
    expect(pending(h)).toStrictEqual(noWait);
    expect(h.notifications.at(-1)).toStrictEqual({
      message:
        "Retry is off for this session. Saving it failed, so it lasts only until this session is reloaded or reopened.",
      level: "warning",
    });
    expect(fail(h, persistReset)).toBeUndefined();
    h.writable(true);
    await h.command("on");
    expect(h.notifications.at(-1)).toStrictEqual(on);
    const sessionId = manager.getSessionId();
    expect(h.writes).toStrictEqual([
      { customType: type, data: { version: 1, enabled: false, sessionId }, timers: 0 },
      { customType: type, data: { version: 1, enabled: true, sessionId }, timers: 0 },
    ]);
    expect(h.appended).toStrictEqual([
      { customType: type, data: { version: 1, enabled: true, sessionId } },
    ]);
    const rebuilt = scenario("rpc", {}, 0, manager);
    expect(fail(rebuilt, persistReset)).toStrictEqual(edit);
    h.tick(660_000);
    rebuilt.tick(660_000);
    expect(h.sent).toStrictEqual([]);
    expect(rebuilt.sentTimes).toStrictEqual([60_000]);
  });

  test.each([
    [
      "wrong version",
      (m: SessionManager, id: string) =>
        m.appendCustomEntry(type, { version: 2, enabled: true, sessionId: id }),
    ],
    [
      "non-boolean enabled",
      (m: SessionManager, id: string) =>
        m.appendCustomEntry(type, { version: 1, enabled: "off", sessionId: id }),
    ],
    [
      "foreign ID",
      (m: SessionManager) =>
        m.appendCustomEntry(type, { version: 1, enabled: true, sessionId: "foreign" }),
    ],
    [
      "other custom type",
      (m: SessionManager, id: string) =>
        m.appendCustomEntry("other", { version: 1, enabled: true, sessionId: id }),
    ],
    [
      "custom message",
      (m: SessionManager, id: string) =>
        m.appendCustomMessageEntry(type, "not a toggle", false, {
          version: 1,
          enabled: true,
          sessionId: id,
        }),
    ],
    ["null data", (m: SessionManager) => m.appendCustomEntry(type, null)],
  ] as const)("reload ignores a trailing record with %s", async (_label, decorate) => {
    const m = SessionManager.inMemory();
    const h = scenario("tui", {}, 0, m);
    await h.command("on");
    await h.command("off");
    decorate(m, m.getSessionId());
    h.shutdown();
    const fresh = scenario("tui", {}, 0, m);
    expect(fail(fresh, persistReset)).toBeUndefined();
    expect(pending(fresh)).toStrictEqual(noWait);
    expect(fresh.notifications).toStrictEqual([]);
  });

  test("compaction preserves the same-session setting on rebuild", async () => {
    const m = SessionManager.inMemory();
    m.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
    const h = scenario("tui", {}, 0, m);
    await h.command("off");
    const keep = m.appendMessage({ role: "user", content: "retain this task", timestamp: 2 });
    m.appendCompaction("summary", keep, 4000);
    h.shutdown();
    expect(m.buildSessionProjection().messages).toStrictEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "user", content: "retain this task" }),
      ]),
    );
    const fresh = scenario("tui", {}, 0, m);
    expect(fail(fresh)).toBeUndefined();
    expect(pending(fresh)).toStrictEqual(noWait);
    expect(fresh.notifications).toStrictEqual([]);
  });
});
