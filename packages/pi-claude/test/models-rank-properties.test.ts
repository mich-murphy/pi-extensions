import assert from "node:assert/strict";
import { fuzzyFilter, fuzzyMatch } from "@earendil-works/pi-tui";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, oneOf, sampledFrom } from "@hegeldev/hegel/generators";
import { absurd } from "effect/Function";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { models, providerModel } from "../models";
import type { ChatModelConfig } from "../models";

type RankedModel = ChatModelConfig & { readonly provider: "claude" };
type ModelRankReach =
  | "query matches both haiku"
  | "query matches label only"
  | "query matches one model";

const REGISTERED_MODELS: ReadonlyArray<RankedModel> = models.map((entry) => ({
  ...providerModel(entry),
  provider: "claude",
}));

const RANK_SEARCH_PENALTY = 5;
const LEGACY_HAIKU = "claude-4.5-haiku";
const CURRENT_HAIKU = "claude-5.5-haiku";
const LEGACY_SUFFIX = "(official Agent SDK)";

function selectorSearchText(model: RankedModel, includeLabel = true): string {
  const name = model.name.length > 0 ? ` ${model.name}` : "";
  const label =
    includeLabel && model.label !== undefined && model.label.length > 0 ? ` ${model.label}` : "";

  return `${model.provider} ${model.provider}/${model.id} ${model.provider} ${model.id}${name}${label}`;
}

function listSearchText(model: RankedModel): string {
  const label = model.label !== undefined && model.label.length > 0 ? ` ${model.label}` : "";

  return `${model.provider} ${model.id}${label}`;
}

function selectorPenalty(model: { readonly rank?: number }): number {
  return (model.rank ?? 0) * RANK_SEARCH_PENALTY;
}

function listModelsRanking(
  candidates: ReadonlyArray<RankedModel>,
  query: string,
): Array<RankedModel> {
  const filtered =
    query.length > 0 ? fuzzyFilter([...candidates], query, listSearchText) : [...candidates];

  return filtered.toSorted(
    (left, right) =>
      left.provider.localeCompare(right.provider) ||
      (left.rank ?? 0) - (right.rank ?? 0) ||
      left.id.localeCompare(right.id),
  );
}

function selectorRanking(
  candidates: ReadonlyArray<RankedModel>,
  query: string,
): Array<RankedModel> {
  return query.length > 0
    ? fuzzyFilter([...candidates], query, (model) => selectorSearchText(model), selectorPenalty)
    : [...candidates];
}

const SOURCE_STRINGS: ReadonlyArray<string> = [
  ...new Set(
    REGISTERED_MODELS.flatMap((model) => [
      model.id,
      model.name,
      model.label ?? "",
      `${model.provider}/${model.id}`,
    ]).filter((value) => value.length > 0),
  ),
];

function applyCaseVariant(tc: TestCase, value: string): string {
  const mode = tc.draw(sampledFrom(["raw", "lower", "upper", "alternating"] as const), "case mode");

  switch (mode) {
    case "raw": {
      return value;
    }

    case "lower": {
      return value.toLowerCase();
    }

    case "upper": {
      return value.toUpperCase();
    }

    case "alternating": {
      return value
        .split("")
        .map((ch, index) => (index % 2 === 0 ? ch.toUpperCase() : ch.toLowerCase()))
        .join("");
    }

    default: {
      return absurd(mode);
    }
  }
}

function drawSubstring(tc: TestCase, source: string): string {
  const tokenIndices = source.split("").flatMap((ch, index) => (/[\s/]/u.test(ch) ? [] : [index]));
  const start = tc.draw(sampledFrom(tokenIndices), "substring start");
  const maxLength = Math.min(source.length - start, 12);
  const length = tc.draw(integers({ minValue: 1, maxValue: maxLength }), "substring length");

  return source.slice(start, start + length);
}

function drawQuery(tc: TestCase): string {
  const kind = tc.draw(
    oneOf(
      sampledFrom(["substring", "pair", "label", "exact-id"] as const),
      sampledFrom(["substring", "label"] as const),
    ),
    "query kind",
  );

  if (kind === "label") {
    const label = tc.draw(sampledFrom(["Agent SDK", "Agent", "SDK", "agent sdk"]), "label query");

    return applyCaseVariant(tc, label);
  }

  if (kind === "exact-id") {
    const model = tc.draw(sampledFrom(REGISTERED_MODELS), "exact model");

    return applyCaseVariant(tc, model.id);
  }

  const first = drawSubstring(tc, tc.draw(sampledFrom(SOURCE_STRINGS), "first source"));

  if (kind === "substring") {
    return applyCaseVariant(tc, first);
  }

  const second = drawSubstring(tc, tc.draw(sampledFrom(SOURCE_STRINGS), "second source"));

  return applyCaseVariant(tc, `${first} ${second}`);
}

function haikuOrder(ids: ReadonlyArray<string>, label: string): void {
  const currentIndex = ids.indexOf(CURRENT_HAIKU);
  const legacyIndex = ids.indexOf(LEGACY_HAIKU);

  if (currentIndex !== -1 && legacyIndex !== -1) {
    assert.ok(
      currentIndex < legacyIndex,
      `${label}: expected ${CURRENT_HAIKU} (${String(currentIndex)}) before ${LEGACY_HAIKU} (${String(legacyIndex)})`,
    );
  }
}

function rawSelectorScore(model: RankedModel, query: string): number {
  const tokens = query
    .trim()
    .split(/[\s/]+/u)
    .filter((token) => token.length > 0);
  const text = selectorSearchText(model);

  return tokens.reduce((total, token) => total + fuzzyMatch(token, text).score, 0);
}

function assertRegisteredLabels(): void {
  for (const model of REGISTERED_MODELS) {
    assert.equal(model.label, "Agent SDK", model.id);
    assert.ok(!model.name.includes(LEGACY_SUFFIX), `${model.id}: ${model.name}`);
  }
}

function assertDemotionPreservesMembership(
  tc: TestCase,
  ordered: ReadonlyArray<RankedModel>,
  query: string,
  selectorIds: ReadonlyArray<string>,
  listIds: ReadonlyArray<string>,
): void {
  const unrankedSelectorIds = (
    query.length > 0
      ? fuzzyFilter([...ordered], query, (model) => selectorSearchText(model))
      : [...ordered]
  ).map((model) => model.id);

  assert.deepEqual(
    selectorIds.toSorted(),
    unrankedSelectorIds.toSorted(),
    `rank penalty must not remove models for ${JSON.stringify(query)}`,
  );

  const extraRank = tc.draw(integers({ minValue: 1, maxValue: 20 }), "demotion rank");
  const demotedIndex = tc.draw(
    integers({ minValue: 0, maxValue: ordered.length - 1 }),
    "demoted model index",
  );
  const demoted = ordered.map((model, index) =>
    index === demotedIndex ? { ...model, rank: (model.rank ?? 0) + extraRank } : model,
  );
  const demotedSelectorIds = selectorRanking(demoted, query).map((model) => model.id);
  const demotedListIds = listModelsRanking(demoted, query).map((model) => model.id);

  assert.deepEqual(
    demotedSelectorIds.toSorted(),
    selectorIds.toSorted(),
    `extra rank demotion removed selector model for ${JSON.stringify(query)}`,
  );
  assert.deepEqual(
    demotedListIds.toSorted(),
    listIds.toSorted(),
    `extra rank demotion removed list-models entry for ${JSON.stringify(query)}`,
  );
}

function assertSelectorHaikuOrder(query: string, selectorIds: ReadonlyArray<string>): void {
  const currentHaiku = REGISTERED_MODELS.find((model) => model.id === CURRENT_HAIKU);
  const legacyHaiku = REGISTERED_MODELS.find((model) => model.id === LEGACY_HAIKU);
  assert.ok(currentHaiku !== undefined && legacyHaiku !== undefined);

  if (rawSelectorScore(currentHaiku, query) <= rawSelectorScore(legacyHaiku, query)) {
    haikuOrder(selectorIds, `selector(${JSON.stringify(query)})`);
  }
}

function matchesLabelOnly(
  ordered: ReadonlyArray<RankedModel>,
  query: string,
  selectorIds: ReadonlyArray<string>,
): boolean {
  return (
    query.trim().length > 0 &&
    selectorIds.length > 0 &&
    fuzzyFilter([...ordered], query, (model) => selectorSearchText(model, false)).length === 0
  );
}

function recordModelRankReach(
  ordered: ReadonlyArray<RankedModel>,
  query: string,
  selectorIds: ReadonlyArray<string>,
  hit: Hit<ModelRankReach>,
): void {
  const reached: ReadonlyArray<readonly [ModelRankReach, boolean]> = [
    [
      "query matches both haiku",
      selectorIds.includes(CURRENT_HAIKU) && selectorIds.includes(LEGACY_HAIKU),
    ],
    ["query matches label only", matchesLabelOnly(ordered, query, selectorIds)],
    ["query matches one model", selectorIds.length === 1],
  ];

  for (const [label, isReached] of reached) {
    if (isReached) {
      hit(label);
    }
  }
}

function checkModelRankCase(tc: TestCase, hit: Hit<ModelRankReach>): void {
  assertRegisteredLabels();

  const reverse = tc.draw(booleans(), "reverse input order");
  const ordered = reverse ? REGISTERED_MODELS.toReversed() : REGISTERED_MODELS;
  const query = drawQuery(tc);
  const selectorIds = selectorRanking(ordered, query).map((model) => model.id);
  const listIds = listModelsRanking(ordered, query).map((model) => model.id);

  haikuOrder(listIds, `list-models(${JSON.stringify(query)})`);
  assertSelectorHaikuOrder(query, selectorIds);
  assertDemotionPreservesMembership(tc, ordered, query, selectorIds, listIds);
  recordModelRankReach(ordered, query, selectorIds, hit);
}

const PROPERTY_TIMEOUT = propertyTimeout(30_000);

describe("model label and rank properties", () => {
  test(
    "labels, haiku ranking, and rank-only demotion hold across generated queries",
    { timeout: PROPERTY_TIMEOUT },
    async () => {
      await reachRun<ModelRankReach>(
        propertySettings(200),
        ["query matches both haiku", "query matches label only", "query matches one model"],
        checkModelRankCase,
      );
    },
  );
});
