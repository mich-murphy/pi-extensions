import assert from "node:assert/strict";
import { integers } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { reachRun } from "../../../test-support/hegel-reach";
import { runOfflineSdk } from "./offline-sdk-launcher";
import { ledgerSchema, resultSchema } from "./offline-sdk-observations";
import {
  expectCacheRequestLedger,
  offlinePropertySettings,
  printReach,
  skipUnlessSandboxed,
} from "./offline-sdk-property-support";

const usage = z.object({
  input: z.number(),
  output: z.number(),
  read: z.number(),
  write: z.number(),
});
const reportSchema = z.object({
  ledger: ledgerSchema,
  turns: z.array(
    z.object({ done: z.boolean(), usage: usage.nullable(), results: z.array(resultSchema) }),
  ),
  wire: z.array(
    z.object({
      marksMatch: z.boolean(),
      contentMatches: z.boolean(),
      observed: z.array(z.number()),
      expectedPositions: z.array(z.number()),
      resultCounts: z.array(z.number()),
      providerBlocks: z.number(),
    }),
  ),
  comparisons: z.array(
    z
      .object({
        toolsEqual: z.boolean(),
        systemDifferences: z.array(
          z.object({ index: z.number(), category: z.enum(["billing-attribution", "other"]) }),
        ),
        prefixEqual: z.boolean(),
        previousAnchor: z.boolean(),
        advancedTail: z.boolean(),
      })
      .nullable(),
  ),
});

function assertUsage(turns: z.infer<typeof reportSchema>["turns"], baseInput: number) {
  expect(turns).toHaveLength(7);

  for (const [index, turn] of turns.entries()) {
    const step = index + 1;
    const input = baseInput + step;
    const read = 181 + step;
    const write = 43 + step;
    expect(turn.done).toBe(true);
    expect(turn.usage).toStrictEqual({ input, output: 19 + step, read, write });
    expect(turn.results).toMatchObject([
      {
        numTurns: 1,
        isError: false,
        models: 1,
        mainPrompt: input + read + write,
        modelPrompt: input + read + write,
      },
    ]);
  }
}

const boundaries = [
  [1, "steady-second"],
  [2, "steady-third"],
  [3, "fresh-cross-session"],
  [5, "fanout-second"],
  [6, "fanout-third"],
] as const;

describe("offline SDK cache wire property", () => {
  test(
    "real Claude Code preserves cache breakpoints and the previous reusable prefix",
    { timeout: 60_000 },
    async (context) => {
      skipUnlessSandboxed(context);
      const hits = await reachRun(
        offlinePropertySettings(),
        [...boundaries.map(([, label]) => label), "over-lookback", "grouped-25"],
        async (tc, hit) => {
          const plan = {
            kind: "cache" as const,
            suffix: tc
              .draw(integers({ minValue: 0, maxValue: 1_000_000 }), "preamble suffix")
              .toString(36),
            padding: tc.draw(integers({ minValue: 120, maxValue: 260 }), "preamble padding"),
            extraHistory: tc.draw(
              integers({ minValue: 0, maxValue: 3 }),
              "extra fanout history pairs",
            ),
            baseInput: tc.draw(integers({ minValue: 20, maxValue: 50 }), "synthetic input usage"),
          };
          tc.note(JSON.stringify(plan));
          const result = await runOfflineSdk(plan, reportSchema);
          tc.note(JSON.stringify(result));
          expectCacheRequestLedger(result.ledger, 7);
          assertUsage(result.turns, plan.baseInput);
          expect(result.wire).toHaveLength(7);

          for (const [index, turn] of result.wire.entries()) {
            assert(turn.contentMatches, `turn ${index + 1}: exact provider content`);
            assert(turn.marksMatch, `turn ${index + 1}: exact wire cache_control placement`);
          }
          expect(result.wire[4]?.providerBlocks).toBeGreaterThan(20);
          expect(result.wire[4]?.observed).toHaveLength(4);
          hit("over-lookback");
          expect(result.wire[6]?.resultCounts).toStrictEqual([25, 25]);
          hit("grouped-25");

          for (const [index, label] of boundaries) {
            assert.deepEqual(
              result.comparisons[index],
              {
                toolsEqual: true,
                systemDifferences: [],
                prefixEqual: true,
                previousAnchor: true,
                advancedTail: true,
              },
              label,
            );
            hit(label);
          }
        },
      );
      printReach("BC", hits);
    },
  );
});
