import { Effect, Tracer } from "effect";
import { describe, expect, test } from "vitest";
import { blockedUntil, ClaudeUsageQueries, inspectClaudeUsage } from "../../sdk-usage";

const reset = "2026-12-20T12:00:00Z";
const payload = {
  subscription_type: "max",
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 100, resets_at: reset },
    model_scoped: [
      { display_name: "Stra\u00dfe", utilization: 14, resets_at: reset },
      { display_name: "STRA\u1e9eE", utilization: 22, resets_at: reset },
      { display_name: "STRASSE", utilization: 31, resets_at: reset },
    ],
  },
};
const queries = ClaudeUsageQueries.fromStart(() => ({
  readUsage: async () => payload,
  close: async () => undefined,
}));

describe("Claude usage projection", () => {
  test("preserves different model names whose uppercase spellings collide", async () => {
    const status = await Effect.runPromise(inspectClaudeUsage().pipe(Effect.provide(queries)));
    expect(status.windows.map(({ name, usedPercent }) => [name, usedPercent])).toStrictEqual([
      ["Current session", 100],
      ["Stra\u00dfe weekly", 14],
      ["STRASSE weekly", 31],
    ]);
    expect(status.reportedWindows).toHaveLength(4);
  });

  test("makes the plan check, usage inspection and query start identifiable in a trace", async () => {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    await expect(
      Effect.runPromise(
        blockedUntil("claude-opus").pipe(
          Effect.provide(queries),
          Effect.provideService(Tracer.Tracer, tracer),
        ),
      ),
    ).resolves.toBe(Date.parse(reset));
    expect(spans.map(({ name }) => name).join("\n")).toMatch(
      /blocked.*\n.*inspect.*usage\n.*query|blocked.*\n.*inspect.*usage\n.*queries/iu,
    );
    expect(spans.map(({ status }) => status._tag)).toStrictEqual(["Ended", "Ended", "Ended"]);
  });
});
