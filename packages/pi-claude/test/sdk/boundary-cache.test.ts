import { Clock, Effect } from "effect";
import { describe, expect, test } from "vitest";
import { buildAgentRequest } from "../../agent-request";
import { createCacheDiagnosticTracker } from "../../cache-tracker";
import type { CacheDiagnostic } from "../../cache-tracker";
import modelIds from "../../model-ids.json";
import { textBlock, transcriptFixture } from "../fixtures";

function cacheFixture() {
  const events: Array<CacheDiagnostic> = [];
  const time = { ms: 0 };
  const nanos = () => BigInt(time.ms) * 1_000_000n;
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => time.ms,
    currentTimeMillis: Effect.sync(() => time.ms),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: () => Effect.void,
  };
  const track = Effect.runSync(
    createCacheDiagnosticTracker((event) => events.push(event)).pipe(
      Effect.provideService(Clock.Clock, clock),
    ),
  );
  return { track, events, time };
}

function diagnosticFor(model: string, input: number) {
  const { events, track } = cacheFixture();
  track(model, { promptBlocks: [textBlock("offline private prefix")], cacheBreakpoints: [0] })({
    input,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  });
  return events;
}

function missAfterUncachedRequest() {
  const { track, events, time } = cacheFixture();
  const model = `claude/${modelIds.sonnet}`;
  const preamble = textBlock("private cached instructions");
  const counts = { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 };
  track(model, { promptBlocks: [preamble], cacheBreakpoints: [] }, { ttl: "none" })(counts);
  time.ms = 3_600_001;
  track(
    model,
    { promptBlocks: [preamble, textBlock("appended entry")], cacheBreakpoints: [0, 1] },
    { ttl: "5m" },
  )(counts);
  return events;
}

describe("cache planning and diagnostics", () => {
  test.each([
    [0, [0]],
    [1, [0, 1]],
    [19, [0, 19]],
    [20, [0, 20]],
    [21, [0, 1, 21]],
  ] as const)("marks the exact anchors with %i user entries", (count, expected) => {
    const transcript = transcriptFixture(
      Array.from({ length: count }, (_, index) => ({ role: "user", content: `request ${index}` })),
    );
    expect(buildAgentRequest(transcript).cacheBreakpoints).toStrictEqual(expected);
  });

  test("does not duplicate the preamble breakpoint when the transcript starts with an assistant", () => {
    const request = buildAgentRequest(
      transcriptFixture([
        { role: "assistant", content: [{ type: "text", text: "An initial status" }] },
        { role: "user", content: "Continue" },
      ]),
    );
    expect(request.cacheBreakpoints).toStrictEqual([0, 2]);
  });

  test("keeps the four most useful anchors in a conversation with more than four lookback windows", () => {
    const request = buildAgentRequest(
      transcriptFixture(
        Array.from({ length: 85 }, (_, index) => ({ role: "user", content: `entry ${index}` })),
      ),
    );
    expect(request.cacheBreakpoints).toStrictEqual([0, 45, 65, 85]);
  });

  test("uses an older gap when the most recent block is too large to bridge", () => {
    const image = { type: "image", data: "YQ==", mimeType: "image/png" } as const;
    const request = buildAgentRequest(
      transcriptFixture([
        ...Array.from({ length: 25 }, (_, index) => ({
          role: "user" as const,
          content: `entry ${index}`,
        })),
        { role: "assistant", content: [{ type: "text", text: "previous answer" }] },
        { role: "user", content: Array.from({ length: 20 }, () => image) },
      ]),
    );
    expect(request.cacheBreakpoints).toStrictEqual([0, 5, 25, 27]);
  });

  test.each([
    [modelIds.sonnet, 511, "below-minimum"],
    [`${modelIds.sonnet}-20270115`, 512, "first"],
    [modelIds.opus, 512, "first"],
    [`${modelIds.opus}-20270115`, 511, "below-minimum"],
  ] as const)(
    "uses the exact 512-token breakpoint for %s with %i tokens",
    (model, input, cause) => {
      const [request, usage] = diagnosticFor(`claude/${model}`, input);
      expect(request).toMatchObject({ type: "request", minimumCacheableTokens: 512 });
      expect(usage).toMatchObject({
        type: "usage",
        promptTokens: input,
        minimumCacheableTokens: 512,
        likelyMissCause: cause,
      });
      expect(JSON.stringify([request, usage])).not.toContain("offline private prefix");
    },
  );

  test("zero prompt tokens is not evidence of a below-minimum request", () => {
    const [, usage] = diagnosticFor(`claude/${modelIds.sonnet}`, 0);
    expect(usage).toMatchObject({
      type: "usage",
      promptTokens: 0,
      minimumCacheableTokens: 512,
      likelyMissCause: "first",
    });
  });

  test("does not expire an uncached previous request", () => {
    const events = missAfterUncachedRequest();
    expect(events[2]).toMatchObject({ type: "request", prefixChange: "appended", ttl: "5m" });
    expect(events[3]).toMatchObject({ type: "usage", promptTokens: 1000 });
    expect(events[3]).not.toHaveProperty("likelyMissCause");
  });
});
