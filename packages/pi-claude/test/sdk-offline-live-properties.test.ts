import assert from "node:assert/strict";
import { arrays, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { reachRun } from "../../../test-support/hegel-reach";
import { runOfflineSdk } from "./offline-sdk-launcher";
import { ledgerSchema, resultSchema } from "./offline-sdk-observations";
import {
  expectRequestLedger,
  offlinePropertySettings,
  printReach,
  skipUnlessSandboxed,
} from "./offline-sdk-property-support";

const reportSchema = z.object({
  observed: z.array(
    z.object({
      results: z.array(resultSchema),
      initMatches: z.boolean(),
      cleanText: z.boolean(),
      deltas: z.number(),
      intactCall: z.boolean(),
    }),
  ),
  wire: z.array(z.object({ modelMatches: z.boolean(), toolAdvertised: z.boolean() })),
  ledger: ledgerSchema,
});
const textLabels = ["fable", "sonnet", "opus", "haiku", "legacy-haiku"] as const;
const toolLabels = ["contract-deferred", "coding-read-deferred", "legacy-bash-deferred"] as const;
const probes = [...textLabels, ...toolLabels];

function assertWire(wire: z.infer<typeof reportSchema>["wire"]) {
  for (const [index, request] of wire.entries()) {
    assert(
      request.modelMatches,
      `${probes[index] ?? "unexpected probe"}: outbound canonical model`,
    );
    assert(request.toolAdvertised, `${probes[index] ?? "unexpected probe"}: tool advertised`);
  }
  expect(wire).toHaveLength(probes.length);
}

function assertCleanResults(observed: z.infer<typeof reportSchema>["observed"]) {
  expect(observed).toHaveLength(8);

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
    "real SDK streams exact text and defers exact tool arguments for advertised selectors",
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
          const { observed, wire, ledger } = await runOfflineSdk(plan, reportSchema);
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
