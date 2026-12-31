import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import type { CacheRequestDiagnostic } from "../cache-tracker";
import { diagnosticTracker, emptyQuery } from "./diagnostics-fixture";
import { textBlock } from "./fixtures";

const other = { model: "other" };
const sonnet = { model: "claude/sonnet", minimumCacheableTokens: 512 };
const haiku = { model: "claude/claude-haiku-4-5", minimumCacheableTokens: 4096 };
const failed = { ...emptyQuery, outcome: "failed" } as const;

function withoutHashValues(request: CacheRequestDiagnostic) {
  const fields = Object.entries(request).map(([field, value]) => {
    if (!field.endsWith("Fingerprint")) {
      return [field, value];
    }
    assert.ok(typeof value === "string");
    assert.match(value, /^[0-9a-f]{16}$/u);
    return [field, "digest"];
  });
  return Object.fromEntries(fields) as unknown;
}

function trace(tc: TestCase, name: string) {
  const h = tc.draw(sampledFrom(["a", "aa"]), `${name} preamble`);
  const a = tc.draw(sampledFrom(["", "a", "aa"]), `${name} history text`);
  const z = tc.draw(sampledFrom(["", "a", "aa"]), `${name} closing text`);
  const image = tc.draw(sampledFrom(["", "x", "yy"]), `${name} PNG data`);
  const ttl = tc.draw(sampledFrom([undefined, "none", "5m", "1h"] as const), `${name} TTL`);
  const limit = integers({ minValue: 0, maxValue: 2_000_000 });
  const input = tc.draw(limit, `${name} input`);
  const output = tc.draw(limit, `${name} output`);
  const read = tc.draw(limit, `${name} cache read`);
  const writePairIndex = tc.draw(
    integers({ minValue: 0, maxValue: 999_999 }),
    `${name} cache write pair index`,
  );
  const write = 2 * writePairIndex + (1 - ((input + read) % 2));
  const ticks = Array.from({ length: 14 }, (_, index) =>
    tc.draw(
      sampledFrom([0, 1000, 300_000, 300_001, 3_600_000, 3_600_001]),
      `${name} tick ${index + 1}`,
    ),
  );
  const report = tc.draw(integers({ minValue: 0, maxValue: 13 }), `${name} earlier completion`);
  const { track, rows, time } = diagnosticTracker();

  const header = textBlock(h);
  const entry = textBlock(a, image === "" ? [] : [{ mediaType: "image/png", data: image }]);
  const short = [header, entry];
  const full = [...short, textBlock("b"), textBlock(z)];
  const lastChanged = [...short, textBlock("b"), textBlock("bb")];
  const middleChanged = [header, textBlock("b"), textBlock("b"), textBlock("bb")];
  const headerChanged = [textBlock("b"), textBlock("b"), textBlock("b"), textBlock("bb")];
  const plain = {};
  const low = { reasoning: "low" };
  const high = { reasoning: "high" };
  const oneTool = { toolDescription: "t1" };
  const twoTools = { toolDescription: "t2" };
  const steps = [
    () =>
      track(
        other.model,
        { promptBlocks: [], cacheBreakpoints: [] },
        ttl === undefined ? undefined : { ttl },
      ),
    () => track(other.model, { promptBlocks: [header], cacheBreakpoints: [] }),
    () => track(other.model, { promptBlocks: full, cacheBreakpoints: [0, 3] }),
    () => track(other.model, { promptBlocks: full, cacheBreakpoints: [0, 3] }),
    () => track(other.model, { promptBlocks: short, cacheBreakpoints: [0] }),
    () => track(other.model, { promptBlocks: full, cacheBreakpoints: [3] }),
    () => track(other.model, { promptBlocks: lastChanged, cacheBreakpoints: [] }),
    () => track(other.model, { promptBlocks: middleChanged, cacheBreakpoints: [] }),
    () => track(other.model, { promptBlocks: headerChanged, cacheBreakpoints: [] }),
    () => track(sonnet.model, { promptBlocks: headerChanged, cacheBreakpoints: [] }, low),
    () => track(sonnet.model, { promptBlocks: headerChanged, cacheBreakpoints: [] }, high),
    () =>
      track(sonnet.model, { promptBlocks: headerChanged, cacheBreakpoints: [], ...oneTool }, high),
    () =>
      track(sonnet.model, { promptBlocks: headerChanged, cacheBreakpoints: [], ...twoTools }, high),
    () =>
      track(haiku.model, { promptBlocks: headerChanged, cacheBreakpoints: [], ...twoTools }, plain),
    () =>
      track(haiku.model, { promptBlocks: headerChanged, cacheBreakpoints: [], ...twoTools }, plain),
    () => track(haiku.model, { promptBlocks: headerChanged, cacheBreakpoints: [] }, plain),
  ];
  const absolutePrefix = h.length + a.length + image.length;
  const fullText = h.length + a.length + 1 + z.length;
  const base = {
    type: "request",
    ttl: "5m",
    contentFingerprint: "digest",
    systemFingerprint: "digest",
    breakpoints: [],
    imageBase64Characters: 0,
  };
  const imageFields = { imageBase64Characters: image.length };
  const marked = { reusablePrefixFingerprint: "digest" };
  const toolHash = { toolsFingerprint: "digest" };
  const expected = [
    {
      ...base,
      ...other,
      ttl: ttl ?? "5m",
      blocks: 0,
      textCharacters: 0,
      commonPrefixBlocks: 0,
      commonPrefixCharacters: 0,
      prefixChange: "first",
    },
    {
      ...base,
      ...other,
      blocks: 1,
      textCharacters: h.length,
      commonPrefixBlocks: 0,
      commonPrefixCharacters: 0,
      prefixChange: "system-changed",
    },
    {
      ...base,
      ...other,
      ...imageFields,
      ...marked,
      breakpoints: [0, 3],
      blocks: 4,
      textCharacters: fullText,
      commonPrefixBlocks: 1,
      commonPrefixCharacters: h.length,
      prefixChange: "appended",
    },
    {
      ...base,
      ...other,
      ...imageFields,
      ...marked,
      breakpoints: [0, 3],
      blocks: 4,
      textCharacters: fullText,
      commonPrefixBlocks: 4,
      commonPrefixCharacters: fullText + image.length,
      prefixChange: "appended",
    },
    {
      ...base,
      ...other,
      ...imageFields,
      ...marked,
      breakpoints: [0],
      blocks: 2,
      textCharacters: h.length + a.length,
      commonPrefixBlocks: 2,
      commonPrefixCharacters: absolutePrefix,
      prefixChange: "appended",
    },
    {
      ...base,
      ...other,
      ...imageFields,
      ...marked,
      breakpoints: [3],
      blocks: 4,
      textCharacters: fullText,
      commonPrefixBlocks: 2,
      commonPrefixCharacters: absolutePrefix,
      prefixChange: "appended",
    },
    {
      ...base,
      ...other,
      ...imageFields,
      blocks: 4,
      textCharacters: h.length + a.length + 3,
      commonPrefixBlocks: 3,
      commonPrefixCharacters: absolutePrefix + 1,
      prefixChange: "appended",
    },
    {
      ...base,
      ...other,
      blocks: 4,
      textCharacters: h.length + 4,
      commonPrefixBlocks: 1,
      commonPrefixCharacters: h.length,
      prefixChange: "history-rewritten",
    },
    {
      ...base,
      ...other,
      blocks: 4,
      textCharacters: 5,
      commonPrefixBlocks: 0,
      commonPrefixCharacters: 0,
      prefixChange: "system-changed",
    },
    {
      ...base,
      ...sonnet,
      blocks: 4,
      textCharacters: 5,
      commonPrefixBlocks: 4,
      commonPrefixCharacters: 5,
      prefixChange: "model-changed",
      reasoning: "low",
    },
    {
      ...base,
      ...sonnet,
      blocks: 4,
      textCharacters: 5,
      commonPrefixBlocks: 4,
      commonPrefixCharacters: 5,
      prefixChange: "reasoning-changed",
      reasoning: "high",
    },
    {
      ...base,
      ...sonnet,
      ...toolHash,
      blocks: 4,
      textCharacters: 5,
      commonPrefixBlocks: 4,
      commonPrefixCharacters: 5,
      prefixChange: "tools-changed",
      reasoning: "high",
    },
    {
      ...base,
      ...sonnet,
      ...toolHash,
      blocks: 4,
      textCharacters: 5,
      commonPrefixBlocks: 4,
      commonPrefixCharacters: 5,
      prefixChange: "tools-changed",
      reasoning: "high",
    },
    {
      ...base,
      ...haiku,
      ...toolHash,
      blocks: 4,
      textCharacters: 5,
      commonPrefixBlocks: 4,
      commonPrefixCharacters: 5,
      prefixChange: "model-changed",
    },
    {
      ...base,
      ...haiku,
      ...toolHash,
      blocks: 4,
      textCharacters: 5,
      commonPrefixBlocks: 4,
      commonPrefixCharacters: 5,
      prefixChange: "appended",
    },
    {
      ...base,
      ...haiku,
      blocks: 4,
      textCharacters: 5,
      commonPrefixBlocks: 4,
      commonPrefixCharacters: 5,
      prefixChange: "tools-changed",
    },
  ];
  const recorders: Array<ReturnType<typeof track>> = [];
  const send = (index: number) => {
    time.ms += ticks[index - 1] ?? 0;
    const record = steps[index]?.();
    assert.ok(record);
    recorders.push(record);
  };
  const complete = () => {
    recorders[15]?.({ input, output, cacheRead: read, cacheWrite: write });
    recorders[report]?.(undefined, { query: failed });
    const promptTokens = input + read + write;
    const lowRead = 2 * read < promptTokens;
    const below = input > 0 && input < 4096 && read === 0 && write === 0;
    assert.deepEqual(
      rows.map((row) => (row.type === "request" ? withoutHashValues(row) : row)),
      [
        ...expected.map((row, index) => ({
          ...row,
          turn: index + 1,
          ...(index === 0 ? null : { msSincePreviousRequest: ticks[index - 1] ?? 0 }),
        })),
        {
          type: "usage",
          turn: 16,
          input,
          output,
          cacheRead: read,
          cacheWrite: write,
          promptTokens,
          cacheReadPercent: Math.floor((20_000 * read + promptTokens) / (2 * promptTokens)) / 100,
          possibleCollapse: promptTokens >= 20_000 && lowRead,
          expectedReusableCharacters: 5,
          minimumCacheableTokens: 4096,
          ...(lowRead ? { likelyMissCause: below ? "below-minimum" : "prefix-changed" } : null),
        },
        { type: "query", turn: report + 1, query: failed },
      ],
    );
  };
  return { send, complete, length: steps.length };
}

describe("cache diagnostics across histories", () => {
  test("keeps request history and late query attribution local to each interleaved recorder", () => {
    assertHegel(propertySettings(40), (tc) => {
      const a = trace(tc, "first tracker");
      const b = trace(tc, "second tracker");
      const split = tc.draw(integers({ minValue: 1, maxValue: a.length - 1 }), "interleave point");
      for (let index = 0; index < split; index++) {
        a.send(index);
      }
      for (let index = 0; index < b.length; index++) {
        b.send(index);
      }
      b.complete();
      for (let index = split; index < a.length; index++) {
        a.send(index);
      }
      a.complete();
    });
  });
});
