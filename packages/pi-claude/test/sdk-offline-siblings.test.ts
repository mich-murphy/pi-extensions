import { describe, expect, test } from "vitest";
import { z } from "zod";
import { scenarioSchema } from "./offline-sdk-contract";
import { runOfflineSdk } from "./offline-sdk-launcher";
import { ledgerSchema } from "./offline-sdk-observations";
import { expectRequestLedger, skipUnlessSandboxed } from "./offline-sdk-property-support";

const report = z.object({
  scenario: scenarioSchema,
  requests: z.number(),
  fallbackCalls: z.number(),
  ledger: ledgerSchema,
});

describe("production Pi loop through actual offline SDK", () => {
  test.for(scenarioSchema.options)(
    "%s preserves execution ownership, durable recovery and one terminal per turn",
    { timeout: 60_000 },
    async (scenario, context) => {
      skipUnlessSandboxed(context);
      const result = await runOfflineSdk(scenario, report);
      expect(result).toMatchObject({ scenario, fallbackCalls: 0 });
      expectRequestLedger(result.ledger, result.requests);
    },
  );
});
