import { integers } from "@hegeldev/hegel/generators";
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

const turnSchema = z.object({
  pre: z.number(),
  batch: z.number(),
  unhooked: z.number(),
  errorResults: z.number(),
  parseErrors: z.number(),
  stopped: z.boolean(),
  results: z.array(resultSchema),
});

const journeySchema = z.object({
  ledger: ledgerSchema,
  turns: z.array(turnSchema),
  queries: z.number(),
  diagnostics: z.array(z.number().nullable()),
  terminals: z.array(z.number()),
  executions: z.number(),
  corrected: z.boolean(),
  durableBeforeCorrection: z.boolean(),
  durableCorrection: z.boolean(),
  fallbackCalls: z.number(),
  reservedExecutions: z.number(),
  injections: z.number(),
  invalidResponses: z.number(),
  finalClean: z.boolean(),
});
const reportSchema = z.object({ schema: journeySchema, malformed: journeySchema });

function assertJourney(journey: z.infer<typeof journeySchema>) {
  expectRequestLedger(journey.ledger, 3);
  expect(journey).toMatchObject({
    queries: 3,
    diagnostics: [1, 1, 1],
    terminals: [1, 1, 1],
    executions: 1,
    corrected: true,
    durableBeforeCorrection: true,
    durableCorrection: true,
    fallbackCalls: 0,
    reservedExecutions: 0,
    finalClean: true,
  });
  expect(journey.turns).toHaveLength(3);
  expect(journey.turns[1]).toMatchObject({
    pre: 1,
    batch: 0,
    errorResults: 0,
    results: [expect.objectContaining({ terminal: "tool_deferred" })],
  });
  expect(journey.turns[2]).toMatchObject({
    pre: 0,
    batch: 0,
    errorResults: 0,
    results: [expect.objectContaining({ stop: "end_turn" })],
  });

  for (const turn of journey.turns) {
    expect(turn.results).toHaveLength(1);
    const [result] = turn.results;
    expect(result).toMatchObject({ isError: false, models: 1, mainPrompt: 100, modelPrompt: 100 });
    expect(result?.numTurns).toBeGreaterThanOrEqual(1);
  }
}

describe("offline SDK recovery property", () => {
  test(
    "real SDK parser and hook rejection leave correction to the durable Pi loop",
    { timeout: 60_000 },
    async (context) => {
      skipUnlessSandboxed(context);
      const hits = await reachRun(
        offlinePropertySettings(),
        [
          "hook-replacement",
          "pre-hook-parse-failure",
          "batch-stop",
          "durable-before-correction",
          "corrected-once",
          "final-clean-stop",
        ],
        async (tc, hit) => {
          const plan = {
            kind: "recovery" as const,
            suffix: tc
              .draw(integers({ minValue: 0, maxValue: 1_000_000 }), "marker suffix")
              .toString(36),
            split: tc.draw(integers({ minValue: 1, maxValue: 32 }), "tool JSON fragment boundary"),
          };
          tc.note(JSON.stringify(plan));
          const { schema, malformed } = await runOfflineSdk(plan, reportSchema);

          expect(schema).toMatchObject({ injections: 1, invalidResponses: 0 });
          expect(schema.turns[0]).toMatchObject({
            pre: 1,
            batch: 0,
            results: [expect.objectContaining({ terminal: "tool_deferred" })],
          });
          hit("hook-replacement");
          expect(malformed).toMatchObject({ injections: 0, invalidResponses: 1 });
          expect(malformed.turns[0]).toMatchObject({
            pre: 0,
            batch: 1,
            unhooked: 1,
            errorResults: 1,
            parseErrors: 1,
          });
          hit("pre-hook-parse-failure");
          expect(malformed.turns[0]).toMatchObject({
            stopped: true,
            results: [
              expect.objectContaining({
                terminal: "hook_stopped",
                stop: "tool_use",
                isError: false,
              }),
            ],
          });
          hit("batch-stop");
          assertJourney(schema);
          assertJourney(malformed);
          hit("durable-before-correction");
          hit("corrected-once");
          hit("final-clean-stop");
        },
      );
      printReach("BR", hits);
    },
  );
});
