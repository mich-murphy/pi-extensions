import { integers } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import { scenarioSchema } from "./offline-sdk-contract";
import { offlineSdkSkipReason, runOfflineSdk } from "./offline-sdk-launcher";
import { attemptSchema } from "./offline-sdk-transport";

const report = z.object({
  scenario: scenarioSchema,
  requests: z.number(),
  preHooks: z.number(),
  executions: z.number(),
  fallbackCalls: z.number(),
  ledger: z.object({ count: z.number(), attempts: z.array(attemptSchema) }),
});

function skipUnlessSandboxed(context: { skip: (condition: boolean, reason?: string) => void }) {
  const reason = offlineSdkSkipReason();
  context.skip(reason !== undefined, reason);
}

describe("production Pi loop through actual offline SDK", () => {
  test.for(scenarioSchema.options)(
    "%s preserves execution ownership, durable recovery and one terminal per turn",
    { timeout: 60_000 },
    async (scenario, context) => {
      skipUnlessSandboxed(context);
      await expect(runOfflineSdk(scenario, report)).resolves.toMatchObject({
        scenario,
        fallbackCalls: 0,
      });
    },
  );

  test(
    "generated siblings preserve their count through the same child entry point",
    { timeout: 60_000 },
    async (context) => {
      skipUnlessSandboxed(context);
      await reachRun(
        { ...propertySettings(1), testCases: 1 },
        ["batch executed"],
        async (tc, hit) => {
          const count = tc.draw(integers({ minValue: 2, maxValue: 4 }), "sibling count");
          tc.note(`sibling count: ${count}`);
          await expect(runOfflineSdk({ kind: "siblings", count }, report)).resolves.toMatchObject({
            scenario: "siblings",
            requests: 2,
            preHooks: count,
            executions: count,
          });
          hit("batch executed");
        },
      );
    },
  );
});
