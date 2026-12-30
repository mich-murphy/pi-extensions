import { normalizeContext } from "@earendil-works/pi-ai";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { describe, expect, test, vi } from "vitest";
import { createAgentSdkStream } from "../../pi-claude/bridge.ts";
import { SdkOverageError, SdkQueryError, SdkResultError } from "../../pi-claude/sdk/errors.ts";
import { registerRetry } from "../../pi-retry/retry.ts";
import type {
  RetryContext,
  RetryDependencies,
  RetryHandlers,
  RetryRegistration,
} from "../../pi-retry/retry.ts";
import { ceilMinute, formatLocalTime } from "../usage-limit.ts";

const model: Model<Api> = {
  id: "synthetic",
  name: "Synthetic",
  provider: "claude",
  api: "anthropic-messages",
  baseUrl: "agent-sdk://test",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 1000,
};

const startup = "Claude Code failed to start with an unexpected error.";
const result = "Claude Code stopped with an error but did not say why.";

function retry(mode: RetryContext["mode"]) {
  const hooks: Partial<RetryHandlers> = {};
  const channels = new Map<string, Parameters<RetryRegistration["events"]["on"]>[1]>();
  const appendEntry = vi.fn<RetryRegistration["appendEntry"]>();
  const notify = vi.fn<RetryContext["ui"]["notify"]>();
  const every = vi.fn<RetryDependencies["every"]>(() => () => undefined);
  const pi: RetryRegistration = {
    on: (name: keyof RetryHandlers, handler: RetryHandlers[keyof RetryHandlers]) => {
      Object.assign(hooks, { [name]: handler });
    },
    events: {
      on: (name, handler) => {
        channels.set(name, handler);
        return () => {
          channels.delete(name);
        };
      },
    },
    getSettings: () => ({}),
    appendEntry,
    sendMessage: vi.fn<RetryRegistration["sendMessage"]>(),
    registerCommand: vi.fn<RetryRegistration["registerCommand"]>(),
    registerMessageRenderer: vi.fn<RetryRegistration["registerMessageRenderer"]>(),
  };
  registerRetry(pi, {
    now: () => 0,
    monotonicNow: () => 0,
    after: vi.fn<RetryDependencies["after"]>(() => () => undefined),
    every,
    random: () => 0,
    formatTime: () => "one minute from now",
    writeStderr: vi.fn<RetryDependencies["writeStderr"]>(),
  });
  expect(hooks.turn_start).toBeTypeOf("function");
  hooks.turn_start?.({ type: "turn_start" });
  return {
    appendEntry,
    every,
    notify,
    publish: (name: string, data: unknown) => {
      channels.get(name)?.(data);
    },
    settle: (message: AssistantMessage) => {
      expect(hooks.agent_before_settle).toBeTypeOf("function");
      return hooks.agent_before_settle?.(
        {
          type: "agent_before_settle",
          outcome: "error",
          entries: [],
          context: {
            contextEntries: [
              {
                sourceEntry: {
                  type: "message",
                  id: "failed",
                  parentId: null,
                  timestamp: "",
                  message,
                },
                messages: [message],
              },
            ],
            contextMessages: [message],
            llmMessages: [],
            pendingMessages: [],
            canContinue: true,
          },
        },
        {
          mode,
          isIdle: () => false,
          model,
          sessionManager: { getEntries: () => [], getSessionId: () => "synthetic" },
          ui: { notify, setWidget: vi.fn<RetryContext["ui"]["setWidget"]>() },
        },
      );
    },
  };
}

const omission = { entries: [{ type: "context_edit", targetId: "failed", replacement: null }] };
const retryWarning = [
  [
    "Provider error. Retry planned for one minute from now (attempt 1); `/retry off` cancels.",
    "warning",
  ],
];

function assistant(errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "anthropic-messages",
    provider: "claude",
    model: "synthetic",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { ...model.cost, total: 0 },
    },
    stopReason: "error",
    timestamp: 0,
    errorMessage,
  };
}

const dateTimeFormat = Intl.DateTimeFormat;
const anchors = [
  ["2026-04-04T16:00:00Z", "2026-04-04T16:01:00Z"],
  ["2026-10-03T16:00:00Z", "2026-10-03T16:01:00Z"],
  ["2026-10-04T13:00:00Z", "2026-10-04T13:01:00Z"],
  ["2026-10-05T00:00:00Z", "2026-10-05T00:01:00Z"],
] as const;

function normalize(text: string): string {
  return text.replaceAll(/\s+/gu, " ");
}

function pinLocalDateTime(locale: string, timeZone: string) {
  function localDateTime(
    locales: Intl.LocalesArgument = locale,
    options?: Intl.DateTimeFormatOptions,
  ) {
    return new dateTimeFormat(locales, { timeZone, ...options });
  }
  return vi.spyOn(Intl, "DateTimeFormat").mockImplementation(localDateTime);
}

describe("provider contracts", () => {
  test.each([
    ["startup", SdkQueryError.fromCause("start", new Error("private inner cause")), startup],
    ["result", new SdkResultError({ terminalReason: undefined, category: "provider" }), result],
  ] as const)(
    "Claude publishes an exact safe %s error that Retry accepts",
    async (_name, error, expected) => {
      vi.useFakeTimers({ toFake: ["Date"], now: 0 });
      try {
        const output = await createAgentSdkStream({
          model,
          context: normalizeContext({ messages: [] }),
          options: undefined,
          async *run() {
            yield await Promise.resolve({ type: "failed", error } as const);
          },
        }).result();
        expect({ stopReason: output.stopReason, errorMessage: output.errorMessage }).toStrictEqual({
          stopReason: "error",
          errorMessage: expected,
        });
        const host = retry("rpc");
        expect(host.settle(output)).toStrictEqual(omission);
        expect(host.notify.mock.calls).toStrictEqual(retryWarning);
        expect(host.every).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test.each([startup, result])("Retry still accepts stored safe error text %j", (text) => {
    const host = retry("rpc");
    expect(host.settle(assistant(text))).toStrictEqual(omission);
    expect(host.notify.mock.calls).toStrictEqual(retryWarning);
  });

  test.each([
    "Claude Code failed to start with an unexpected error",
    "Claude Code stopped with an error but did not say why",
  ])("Retry does not treat the punctuation near miss %j as transient", (text) => {
    const host = retry("rpc");
    expect(host.settle(assistant(text))).toBeUndefined();
    expect(host.notify).not.toHaveBeenCalled();
    expect(host.every).not.toHaveBeenCalled();
  });

  test.each([
    [
      "reset object with a provider",
      "usage-limit",
      { resetsAt: 1_792_548_000_000, provider: "claude" },
      [["retry", { resetsAt: 1_792_548_000_000 }]],
    ],
    [
      "reset object without a provider",
      "usage-limit",
      { resetsAt: 1_792_548_000_000 },
      [["retry", { resetsAt: 1_792_548_000_000 }]],
    ],
    ["bare number", "usage-limit", 1_792_548_000_000, []],
    ["null", "usage-limit", null, []],
    ["missing reset", "usage-limit", { provider: "claude" }, []],
    ["unrelated event", "usage-limits", { resetsAt: 1_792_548_000_000, provider: "claude" }, []],
  ])("Retry reads the usage-limit wire shape: %s", (_name, channel, data, expected) => {
    const host = retry("json");
    host.publish(channel, data);
    expect(host.settle(assistant("Plan limit reached"))).toBeUndefined();
    expect(host.appendEntry.mock.calls).toStrictEqual(expected);
  });

  test.each([
    ["en-AU", "Australia/Melbourne"],
    ["en-AU", "Etc/UTC"],
    ["fr-FR", "Australia/Melbourne"],
  ])(
    "Claude rounds before formatting DST and midnight using the active locale %s in %s",
    (locale, timeZone) => {
      const pin = pinLocalDateTime(locale, timeZone);
      try {
        const date = new dateTimeFormat(locale, {
          timeZone,
          weekday: "short",
          month: "short",
          day: "numeric",
        });
        const clock = new dateTimeFormat(locale, {
          timeZone,
          hour: "numeric",
          minute: "2-digit",
          timeZoneName: "short",
        });
        const display = new dateTimeFormat(locale, {
          timeZone,
          weekday: "short",
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
          timeZoneName: "short",
        });
        for (const [boundary, following] of anchors) {
          const at = Date.parse(boundary);
          const next = Date.parse(following);
          for (const [input, rounded] of [
            [at - 60_001, at - 60_000],
            [at - 60_000, at - 60_000],
            [at - 1, at],
            [at, at],
            [at + 1, next],
            [at + 83_000, next + 60_000],
          ] as const) {
            const actual = ceilMinute(input);
            expect(actual).toBe(rounded);
            expect(actual - input).toBeGreaterThanOrEqual(0);
            expect(actual - input).toBeLessThan(60_000);
            const expected = display.format(rounded);
            const formatted = normalize(formatLocalTime(actual));
            expect(formatted).toBe(normalize(expected));
            expect(formatted).toContain(normalize(date.format(rounded)));
            expect(formatted).toContain(normalize(clock.format(rounded)));
            expect(normalize(new SdkOverageError({ resetsAt: input }).message)).toBe(
              normalize(
                `Plan limit reached; resets ${expected}. Stopped to avoid Extra Usage: run /claude extra-usage on and send a message to continue now.`,
              ),
            );
          }
        }
      } finally {
        pin.mockRestore();
      }
    },
  );
});
