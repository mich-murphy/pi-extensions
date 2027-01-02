import { normalizeContext } from "@earendil-works/pi-ai";
import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, test, vi } from "vitest";
import { createAgentSdkStream } from "../bridge.ts";
import { SdkOverageError, SdkQueryError, SdkResultError } from "../sdk/errors.ts";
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
  ] as const)("Claude publishes an exact safe %s error", async (_name, error, expected) => {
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
    } finally {
      vi.useRealTimers();
    }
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
