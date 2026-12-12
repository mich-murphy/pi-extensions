import assert from "node:assert/strict";
import { arrays, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import type { z } from "zod";
import { reachRun } from "../../../test-support/hegel-reach";
import { models } from "../models";
import { runOfflineSdk } from "./offline-sdk-launcher";
import { liveModelsReportSchema, liveReportSchema } from "./offline-sdk-live";
import type { resultSchema } from "./offline-sdk-observations";
import {
  expectRequestLedger,
  offlinePropertySettings,
  printReach,
  skipUnlessSandboxed,
} from "./offline-sdk-property-support";
import { assertModelMetadata } from "./sdk-model-metadata";

type LiveReport = z.infer<typeof liveReportSchema>;
type LiveModelsReport = z.infer<typeof liveModelsReportSchema>;

const textLabels = ["sonnet", "opus", "fable", "haiku", "legacy-haiku"] as const;
const toolLabels = ["contract-deferred", "coding-read-deferred", "legacy-bash-deferred"] as const;
const probes = [...textLabels, ...toolLabels];

function assertModelContracts(report: LiveModelsReport) {
  assertModelMetadata(
    report.supportedModels,
    models.filter((entry) => entry.canonicalModel !== "claude-haiku-4-5"),
  );
  expectRequestLedger(report.ledger, models.length);
  expect(report.observed).toHaveLength(models.length);
  expect(report.wire).toHaveLength(models.length);

  for (const [index, entry] of models.entries()) {
    const turn = report.observed[index];
    const wire = report.wire[index];
    const adaptive = entry.canonicalModel !== "claude-haiku-4-5";

    assert(turn !== undefined, `${entry.id}: missing model probe observation`);
    assert(wire !== undefined, `${entry.id}: missing wire request`);
    expect(turn.id, `${entry.id}: probe identity`).toBe(entry.id);
    expect(turn.initMatches, `${entry.id}: CLI version from actual system/init`).toBe(true);
    expect(turn.results, `${entry.id}: clean SDK result`).toMatchObject([
      { numTurns: 1, isError: false },
    ]);
    expect(turn.observationCount, `${entry.id}: modelObserver count`).toBe(1);
    expect(turn.observation, `${entry.id}: modelObserver limits`).toStrictEqual({
      canonicalModel: entry.canonicalModel,
      contextWindow: entry.contextWindow,
      maxOutputTokens: entry.maxTokens,
    });
    expect(
      {
        model: wire.model,
        maxTokens: wire.maxTokens,
        thinkingType: wire.thinkingType,
        thinkingBudget: wire.thinkingBudget,
        effort: wire.effort,
      },
      `${entry.id}: outbound canonical model, max_tokens, thinking, and effort`,
    ).toStrictEqual({
      model: entry.canonicalModel,
      maxTokens: entry.maxTokens,
      thinkingType: adaptive ? "adaptive" : "enabled",
      thinkingBudget: adaptive ? null : 8192,
      effort: adaptive ? "medium" : null,
    });
  }
}

function assertWire(wire: LiveReport["wire"]) {
  for (const [index, request] of wire.entries()) {
    assert(
      request.modelMatches,
      `${probes[index] ?? "unexpected probe"}: outbound canonical model`,
    );
    assert(request.toolAdvertised, `${probes[index] ?? "unexpected probe"}: tool advertised`);
  }
  expect(wire).toHaveLength(probes.length);
}

function assertCleanResults(observed: LiveReport["observed"]) {
  expect(observed).toHaveLength(probes.length);

  for (const turn of observed) {
    assert(turn.initMatches, "CLI version from actual system/init");
    expect(turn.results).toMatchObject([{ numTurns: 1, isError: false }]);
  }
}

function assertDeferred(result: z.infer<typeof resultSchema> | undefined, label: string) {
  assert(
    result?.terminal === "tool_deferred" || result?.stop === "tool_deferred",
    `${label}: raw SDK tool_deferred`,
  );
}

describe("offline SDK live-contract proxies", () => {
  test(
    "real SDK matches advertised model metadata, limits, and reasoning wire contract",
    { timeout: 30_000 },
    async (context) => {
      skipUnlessSandboxed(context);
      const report = await runOfflineSdk({ kind: "live-models" }, liveModelsReportSchema);
      assertModelContracts(report);
    },
  );

  test(
    "real SDK streams exact text and defers exact tool arguments",
    { timeout: 60_000 },
    async (context) => {
      skipUnlessSandboxed(context);
      const hits = await reachRun(
        offlinePropertySettings(),
        [...textLabels, ...toolLabels, "split-text", "escaped-json"],
        async (tc, hit) => {
          const plan = {
            kind: "live" as const,
            suffix: tc
              .draw(integers({ minValue: 0, maxValue: 1_000_000 }), "text suffix")
              .toString(36),
            split: tc.draw(integers({ minValue: 1, maxValue: 16 }), "SSE fragment boundary"),
            escapes: tc.draw(
              arrays(sampledFrom(["'", '"', "\\", "\n", "(x)", "λ"] as const), {
                minSize: 1,
                maxSize: 8,
              }),
              "inert escaped argument pieces",
            ),
          };
          tc.note(JSON.stringify(plan));
          const { observed, wire, ledger } = await runOfflineSdk(plan, liveReportSchema);
          assertWire(wire);
          expectRequestLedger(ledger, 8);
          assertCleanResults(observed);

          for (const [index, label] of textLabels.entries()) {
            assert(observed[index]?.cleanText === true, `${label}: exact text and stop`);
            expect(observed[index]?.deltas).toBeGreaterThanOrEqual(2);
            hit(label);
          }
          hit("split-text");

          for (const [index, label] of toolLabels.entries()) {
            const position = textLabels.length + index;
            const turn = observed[position];
            assert(turn?.intactCall === true, `${label}: intact arguments and deferred call`);
            assertDeferred(turn.results[0], label);
            hit(label);
          }
          hit("escaped-json");
        },
      );
      printReach("BL", hits);
    },
  );
});
