import { describe, expect, test } from "vitest";
import type { CacheRequestDiagnostic } from "../cache-tracker";
import { diagnosticTracker, fingerprint } from "./diagnostics-fixture";
import { textBlock } from "./fixtures";

const privateText = "synthetic-private-preamble";
const privateTools = "synthetic-private-tools";
const known = "claude/sonnet";
const preamble = textBlock(privateText);
const simpleRequest = { promptBlocks: [preamble], cacheBreakpoints: [] };
const markedRequest = {
  promptBlocks: [preamble],
  cacheBreakpoints: [0],
  toolDescription: privateTools,
};
const firstRequest = {
  type: "request",
  turn: 1,
  ttl: "5m",
  blocks: 1,
  textCharacters: 26,
  imageBase64Characters: 0,
  breakpoints: [],
  commonPrefixBlocks: 0,
  commonPrefixCharacters: 0,
  contentFingerprint: fingerprint,
  systemFingerprint: fingerprint,
  prefixChange: "first",
};
const firstUsage = {
  type: "usage",
  turn: 1,
  possibleCollapse: false,
  expectedReusableCharacters: 0,
};
const cachedUsage = { input: 10_000, output: 0, cacheRead: 0, cacheWrite: 1024 };
const cachedUsageRow = {
  input: 10_000,
  output: 0,
  cacheRead: 0,
  cacheWrite: 1024,
  promptTokens: 11_024,
  cacheReadPercent: 0,
  possibleCollapse: false,
  minimumCacheableTokens: 512,
};

describe("cache miss attribution", () => {
  test.each([
    { model: "claude/claude-haiku-4-5", tokens: 4096, min: { minimumCacheableTokens: 4096 } },
    { model: "claude/haiku", tokens: 512, min: { minimumCacheableTokens: 512 } },
    { model: "custom", tokens: 10, min: {} },
  ])(
    "records the first miss for $model without assuming every model has a minimum",
    ({ model, tokens, min }) => {
      const { track, rows } = diagnosticTracker();
      track(model, simpleRequest)({ input: tokens, output: 99, cacheRead: 0, cacheWrite: 0 });
      expect(rows).toStrictEqual([
        { ...firstRequest, model, ...min },
        {
          ...firstUsage,
          input: tokens,
          output: 99,
          cacheRead: 0,
          cacheWrite: 0,
          promptTokens: tokens,
          cacheReadPercent: 0,
          likelyMissCause: "first",
          ...min,
        },
      ]);
      expect(JSON.stringify(rows)).not.toContain(privateText);
    },
  );

  test.each([
    {
      label: "no caching evidence",
      read: 0,
      write: 0,
      prompt: 500,
      percent: 0,
      cause: "below-minimum",
    },
    { label: "one read token", read: 1, write: 0, prompt: 501, percent: 0.2, cause: "first" },
    { label: "one write token", read: 0, write: 1, prompt: 501, percent: 0, cause: "first" },
  ])("respects $label below the Haiku cache minimum", ({ read, write, prompt, percent, cause }) => {
    const { track, rows } = diagnosticTracker();
    track(
      "claude/claude-haiku-4-5",
      simpleRequest,
    )({ input: 500, output: 1, cacheRead: read, cacheWrite: write });
    expect(rows).toStrictEqual([
      { ...firstRequest, model: "claude/claude-haiku-4-5", minimumCacheableTokens: 4096 },
      {
        ...firstUsage,
        input: 500,
        output: 1,
        cacheRead: read,
        cacheWrite: write,
        promptTokens: prompt,
        cacheReadPercent: percent,
        minimumCacheableTokens: 4096,
        likelyMissCause: cause,
      },
    ]);
  });

  test.each([
    {
      label: "one below twenty thousand",
      input: 14_999,
      write: 1,
      prompt: 19_999,
      percent: 25,
      read: 4999,
      collapse: false,
      miss: { likelyMissCause: "first" },
    },
    {
      label: "exactly twenty thousand with one quarter read",
      input: 14_999,
      write: 1,
      prompt: 20_000,
      percent: 25,
      read: 5000,
      collapse: true,
      miss: { likelyMissCause: "first" },
    },
    {
      label: "the rounded percentage is 50 but the underlying ratio is lower",
      input: 10_000,
      write: 1,
      prompt: 20_001,
      percent: 50,
      read: 10_000,
      collapse: true,
      miss: { likelyMissCause: "first" },
    },
    {
      label: "exactly half read",
      input: 9999,
      write: 1,
      prompt: 20_000,
      percent: 50,
      read: 10_000,
      collapse: false,
      miss: {},
    },
    {
      label: "above half read",
      input: 3333,
      write: 3333,
      prompt: 20_000,
      percent: 66.67,
      read: 13_334,
      collapse: false,
      miss: {},
    },
  ])(
    "uses prompt totals and the unrounded reuse ratio when $label",
    ({ input, write, prompt, percent, read, collapse, miss }) => {
      const { track, rows } = diagnosticTracker();
      track(known, simpleRequest)({ input, output: 2_000_000, cacheRead: read, cacheWrite: write });
      expect(rows).toStrictEqual([
        { ...firstRequest, model: known, minimumCacheableTokens: 512 },
        {
          ...firstUsage,
          input,
          output: 2_000_000,
          cacheRead: read,
          cacheWrite: write,
          promptTokens: prompt,
          cacheReadPercent: percent,
          possibleCollapse: collapse,
          minimumCacheableTokens: 512,
          ...miss,
        },
      ]);
    },
  );

  test.each([
    {
      label: "disabled outranks below-minimum and expiry",
      ttl: "none",
      ms: 300_001,
      promptText: "changed",
      input: 10,
      read: 0,
      promptTokens: 10,
      percent: 0,
      prefixChange: "system-changed",
      miss: { likelyMissCause: "caching-disabled" },
    },
    {
      label: "below-minimum outranks expiry",
      ttl: "5m",
      ms: 300_001,
      promptText: "changed",
      input: 10,
      read: 0,
      promptTokens: 10,
      percent: 0,
      prefixChange: "system-changed",
      miss: { likelyMissCause: "below-minimum" },
    },
    {
      label: "expiry outranks a rewritten prefix",
      ttl: "5m",
      ms: 300_001,
      promptText: "changed",
      input: 1000,
      read: 0,
      promptTokens: 1000,
      percent: 0,
      prefixChange: "system-changed",
      miss: { likelyMissCause: "ttl-expired" },
    },
    {
      label: "the prefix changed within the previous TTL",
      ttl: "5m",
      ms: 300_000,
      promptText: "changed",
      input: 1000,
      read: 0,
      promptTokens: 1000,
      percent: 0,
      prefixChange: "system-changed",
      miss: { likelyMissCause: "prefix-changed" },
    },
    {
      label: "observed caching outranks disabled, expired and changed",
      ttl: "none",
      ms: 300_001,
      promptText: "changed",
      input: 1000,
      read: 1000,
      promptTokens: 2000,
      percent: 50,
      prefixChange: "system-changed",
      miss: {},
    },
  ] as const)(
    "attributes the miss in precedence order when $label",
    ({ ttl, ms, promptText, input, read, promptTokens, percent, prefixChange, miss }) => {
      const { track, rows, time } = diagnosticTracker();
      track(known, simpleRequest);
      time.ms = ms;
      track(
        known,
        { promptBlocks: [textBlock(promptText)], cacheBreakpoints: [] },
        { ttl },
      )({ input, output: 5, cacheRead: read, cacheWrite: 0 });
      expect(rows).toStrictEqual([
        { ...firstRequest, model: known, minimumCacheableTokens: 512 },
        {
          ...firstRequest,
          model: known,
          turn: 2,
          minimumCacheableTokens: 512,
          textCharacters: 7,
          ttl,
          msSincePreviousRequest: ms,
          prefixChange,
        },
        {
          ...firstUsage,
          turn: 2,
          input,
          output: 5,
          cacheRead: read,
          cacheWrite: 0,
          promptTokens,
          cacheReadPercent: percent,
          minimumCacheableTokens: 512,
          ...miss,
        },
      ]);
    },
  );

  test("an appended request without earlier marks has no lookback miss", () => {
    const { track, rows } = diagnosticTracker();
    track(known, simpleRequest);
    track(known, { promptBlocks: [preamble, textBlock("append")], cacheBreakpoints: [1] })(
      cachedUsage,
    );
    expect(rows).toStrictEqual([
      { ...firstRequest, model: known, minimumCacheableTokens: 512 },
      {
        ...firstRequest,
        model: known,
        turn: 2,
        minimumCacheableTokens: 512,
        blocks: 2,
        textCharacters: 32,
        breakpoints: [1],
        commonPrefixBlocks: 1,
        commonPrefixCharacters: 26,
        reusablePrefixFingerprint: fingerprint,
        prefixChange: "appended",
        msSincePreviousRequest: 0,
      },
      { type: "usage", turn: 2, ...cachedUsageRow, expectedReusableCharacters: 26 },
    ]);
  });
});

function png(data: string) {
  return { mediaType: "image/png" as const, data };
}

const markedRow = {
  ...firstRequest,
  model: known,
  minimumCacheableTokens: 512,
  breakpoints: [0],
  toolsFingerprint: fingerprint,
  reusablePrefixFingerprint: fingerprint,
};

const tail = (data: string) => ({
  ...markedRequest,
  promptBlocks: [preamble, textBlock("tail", [png(data)])],
});

describe("cache expiry and wire-block lookback", () => {
  test.each([
    { prior: "5m", ttl: "5m", elapsed: 300_000, blocks: 18, images: 2, miss: {} },
    { prior: "5m", ttl: "5m", elapsed: 300_000, blocks: 16, images: 5, miss: {} },
    {
      prior: "5m",
      ttl: "5m",
      elapsed: 300_000,
      blocks: 14,
      images: 8,
      miss: { likelyMissCause: "lookback" },
    },
    { prior: "1h", ttl: "1h", elapsed: 3_600_000, blocks: 12, images: 8, miss: {} },
    { prior: "1h", ttl: "1h", elapsed: 3_600_000, blocks: 19, images: 2, miss: {} },
    {
      prior: "1h",
      ttl: "1h",
      elapsed: 3_600_000,
      blocks: 17,
      images: 5,
      miss: { likelyMissCause: "lookback" },
    },
    {
      prior: "5m",
      ttl: "1h",
      elapsed: 300_001,
      blocks: 18,
      images: 2,
      miss: { likelyMissCause: "ttl-expired" },
    },
    { prior: "1h", ttl: "5m", elapsed: 300_001, blocks: 18, images: 2, miss: {} },
    {
      prior: "1h",
      ttl: "1h",
      elapsed: 3_600_001,
      blocks: 14,
      images: 8,
      miss: { likelyMissCause: "ttl-expired" },
    },
    {
      prior: "5m",
      ttl: "none",
      elapsed: 300_001,
      blocks: 14,
      images: 8,
      miss: { likelyMissCause: "caching-disabled" },
    },
  ] as const)(
    "uses prior $prior at $elapsed ms for $blocks entries and $images images with current $ttl",
    ({ prior, ttl, elapsed, blocks, images, miss }) => {
      const { track, rows, time } = diagnosticTracker();
      track(known, markedRequest, { ttl: prior })(cachedUsage);
      time.ms = elapsed;
      const appended = Array.from({ length: blocks - 1 }, () => textBlock("x"));
      appended[0] = textBlock(
        "x",
        Array.from({ length: images }, () => png("synthetic-private-image")),
      );
      track(
        known,
        {
          promptBlocks: [preamble, ...appended],
          cacheBreakpoints: [blocks - 1],
          toolDescription: privateTools,
        },
        { ttl },
      )(cachedUsage);
      expect(rows).toStrictEqual([
        { ...markedRow, ttl: prior },
        {
          type: "usage",
          turn: 1,
          ...cachedUsageRow,
          expectedReusableCharacters: 0,
          likelyMissCause: "first",
        },
        {
          ...markedRow,
          turn: 2,
          ttl,
          blocks,
          textCharacters: 25 + blocks,
          imageBase64Characters: 23 * images,
          breakpoints: [blocks - 1],
          commonPrefixBlocks: 1,
          commonPrefixCharacters: 26,
          prefixChange: "appended",
          msSincePreviousRequest: elapsed,
        },
        { type: "usage", turn: 2, ...cachedUsageRow, expectedReusableCharacters: 26, ...miss },
      ]);
      const [first, second] = rows.filter(
        (row): row is CacheRequestDiagnostic => row.type === "request",
      );
      expect(second?.systemFingerprint).toBe(first?.systemFingerprint);
      expect(second?.toolsFingerprint).toBe(first?.toolsFingerprint);
      expect(second?.contentFingerprint).not.toBe(first?.contentFingerprint);
      expect(second?.reusablePrefixFingerprint).not.toBe(first?.reusablePrefixFingerprint);
      expect(JSON.stringify(rows)).not.toContain("synthetic-private");
    },
  );

  test.each([
    { prior: "5m", current: "1h", cause: { likelyMissCause: "ttl-expired" } },
    { prior: "1h", current: "5m", cause: {} },
  ] as const)(
    "uses $prior rather than the new $current TTL at the same breakpoint",
    ({ prior, current, cause }) => {
      const { track, time, rows } = diagnosticTracker();
      track(known, markedRequest, { ttl: prior })(cachedUsage);
      time.ms = 300_001;
      track(known, markedRequest, { ttl: current })(cachedUsage);
      expect(rows).toStrictEqual([
        { ...markedRow, ttl: prior },
        {
          type: "usage",
          turn: 1,
          ...cachedUsageRow,
          expectedReusableCharacters: 0,
          likelyMissCause: "first",
        },
        {
          ...markedRow,
          turn: 2,
          ttl: current,
          prefixChange: "appended",
          commonPrefixBlocks: 1,
          commonPrefixCharacters: 26,
          msSincePreviousRequest: 300_001,
        },
        { type: "usage", turn: 2, ...cachedUsageRow, expectedReusableCharacters: 26, ...cause },
      ]);
    },
  );

  test.each([
    [1, {}, "5462cbc595f756a5"],
    [2, { likelyMissCause: "lookback" }, "534a053d3438e91c"],
  ])(
    "uses the later shared mark when appending %i wire blocks",
    (added, miss, savedFingerprint) => {
      const { track, rows } = diagnosticTracker();
      const shared = [
        preamble,
        textBlock("middle"),
        ...Array.from({ length: 19 }, () => textBlock("x")),
      ];
      track(known, { promptBlocks: shared, cacheBreakpoints: [0, 1] })(cachedUsage);
      const promptBlocks = [...shared, ...Array.from({ length: added }, () => textBlock("y"))];
      track(known, { promptBlocks, cacheBreakpoints: [20 + added] })(cachedUsage);
      expect(rows.at(-2)).toMatchObject({
        type: "request",
        turn: 2,
        contentFingerprint: savedFingerprint,
        commonPrefixBlocks: 21,
        breakpoints: [20 + added],
      });
      expect(rows.at(-1)).toStrictEqual({
        type: "usage",
        turn: 2,
        ...cachedUsageRow,
        expectedReusableCharacters: 51,
        ...miss,
      });
    },
  );

  test("can reuse a write when only one of the new breakpoints reaches it", () => {
    const { track, rows } = diagnosticTracker();
    const shared = [preamble, textBlock("middle")];
    track(known, { promptBlocks: shared, cacheBreakpoints: [0, 1] });
    const promptBlocks = [...shared, ...Array.from({ length: 21 }, () => textBlock("x"))];
    track(known, { promptBlocks, cacheBreakpoints: [2, 22] })(cachedUsage);
    expect(rows.at(-1)).toMatchObject({ type: "usage", expectedReusableCharacters: 32 });
    expect(rows.at(-1)).not.toHaveProperty("likelyMissCause");
  });

  test.each([
    ["the replaced closing block", [1], "new closing", [1]],
    ["a shared write after the only new mark", [1], "old closing", [0]],
  ] as const)(
    "does not claim that the warm prefix reaches %s",
    (_label, written, closing, newMarks) => {
      const { track, rows } = diagnosticTracker();
      track(known, {
        promptBlocks: [preamble, textBlock("old closing")],
        cacheBreakpoints: written,
      })(cachedUsage);
      track(known, { promptBlocks: [preamble, textBlock(closing)], cacheBreakpoints: newMarks })(
        cachedUsage,
      );
      expect(rows.at(-2)).toMatchObject({ type: "request", prefixChange: "appended" });
      expect(rows.at(-1)).toMatchObject({ type: "usage", likelyMissCause: "lookback" });
    },
  );

  test("keeps the cache share finite if scaling a finite usage count would overflow", () => {
    const { track, rows } = diagnosticTracker();
    const cacheRead = Number.MAX_VALUE / 4;
    track(known, markedRequest)({ input: cacheRead * 3, output: 0, cacheRead, cacheWrite: 0 });
    expect(rows.at(-1)).toMatchObject({
      type: "usage",
      cacheReadPercent: 25,
      possibleCollapse: true,
    });
  });

  test("changing an image beyond the last mark changes only the full fingerprint", () => {
    const { track, rows } = diagnosticTracker();
    track(known, tail("synthetic-private-image-a"));
    track(known, tail("synthetic-private-image-b"));
    const base = { ...markedRow, blocks: 2, textCharacters: 30, imageBase64Characters: 25 };
    expect(rows).toStrictEqual([
      base,
      {
        ...base,
        turn: 2,
        commonPrefixBlocks: 1,
        commonPrefixCharacters: 26,
        prefixChange: "appended",
        msSincePreviousRequest: 0,
      },
    ]);
    const [first, second] = rows.filter(
      (row): row is CacheRequestDiagnostic => row.type === "request",
    );
    expect(second?.contentFingerprint).not.toBe(first?.contentFingerprint);
    expect(second?.reusablePrefixFingerprint).toBe(first?.reusablePrefixFingerprint);
    expect(second?.systemFingerprint).toBe(first?.systemFingerprint);
    expect(second?.toolsFingerprint).toBe(first?.toolsFingerprint);
    expect(JSON.stringify(rows)).not.toContain("synthetic-private");
  });
});

const failed = {
  outcome: "failed",
  modelRequests: 0,
  models: [],
  modelEntriesOmitted: 0,
  assistantToolUses: 0,
  maxAssistantToolUses: 0,
  errorToolResults: 0,
  invalidGatewayCalls: 0,
  unexpectedToolCalls: 0,
  fallbackCalls: 0,
} as const;
const counts = { input: 1000, output: 2, cacheRead: 0, cacheWrite: 0 };

describe("late cache diagnostic completion", () => {
  test.each([
    {
      label: "the requested model",
      metadata: {},
      index: 1,
      fields: { minimumCacheableTokens: 512 },
    },
    {
      label: "a known observed model",
      metadata: { observedModel: "claude-haiku-4-5-20251001" },
      index: 2,
      fields: { minimumCacheableTokens: 4096, likelyMissCause: "below-minimum" },
    },
    {
      label: "an unknown observed model",
      metadata: { observedModel: "synthetic-private-observed" },
      index: 1,
      fields: {},
    },
  ])(
    "associates late usage and query-only completion with their original turns for $label",
    ({ metadata, index, fields }) => {
      const { track, rows, time } = diagnosticTracker();
      const pending = [track(known, simpleRequest), track(known, simpleRequest)];
      time.ms = 1000;
      const last = track(known, simpleRequest);
      last(counts, metadata);
      pending[index - 1]?.(undefined, { query: failed });
      pending[2 - index]?.(undefined);
      const base = { ...firstRequest, model: known, minimumCacheableTokens: 512 };
      const appended = {
        ...base,
        commonPrefixBlocks: 1,
        commonPrefixCharacters: 26,
        prefixChange: "appended",
      };
      expect(rows).toStrictEqual([
        base,
        { ...appended, turn: 2, msSincePreviousRequest: 0 },
        { ...appended, turn: 3, msSincePreviousRequest: 1000 },
        {
          type: "usage",
          turn: 3,
          input: 1000,
          output: 2,
          cacheRead: 0,
          cacheWrite: 0,
          promptTokens: 1000,
          cacheReadPercent: 0,
          possibleCollapse: false,
          expectedReusableCharacters: 26,
          ...fields,
        },
        { type: "query", turn: index, query: failed },
      ]);
      expect(JSON.stringify(rows)).not.toContain("synthetic-private");
    },
  );

  test("a throwing sink does not interrupt either recorder or the next request", () => {
    const emitted: Array<unknown> = [];
    const { track } = diagnosticTracker((row) => {
      emitted.push(row);
      throw new Error("private sink write failure");
    });
    const early = track(known, simpleRequest);
    track(known, simpleRequest)(counts);
    early(undefined, { query: failed });
    const base = { ...firstRequest, model: known, minimumCacheableTokens: 512 };
    expect(emitted).toStrictEqual([
      base,
      {
        ...base,
        turn: 2,
        prefixChange: "appended",
        commonPrefixBlocks: 1,
        commonPrefixCharacters: 26,
        msSincePreviousRequest: 0,
      },
      {
        type: "usage",
        turn: 2,
        input: 1000,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        promptTokens: 1000,
        cacheReadPercent: 0,
        possibleCollapse: false,
        expectedReusableCharacters: 26,
        minimumCacheableTokens: 512,
      },
      { type: "query", turn: 1, query: failed },
    ]);
  });
});
