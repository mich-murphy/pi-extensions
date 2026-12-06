import { describe, expect, test } from "vitest";
import { runOfflineSdk } from "./offline-sdk-launcher";
import { expectCacheRequestLedger, skipUnlessSandboxed } from "./offline-sdk-property-support";
import { wireReportSchema } from "./offline-sdk-wire";

describe("host isolation on the Messages wire", () => {
  test(
    "advertises only Pi tools without workspace instructions or settings",
    { timeout: 20_000 },
    async (context) => {
      skipUnlessSandboxed(context);
      const { ledger, ...result } = await runOfflineSdk(
        { kind: "isolation" },
        wireReportSchema,
        16_000,
      );
      expectCacheRequestLedger(ledger, 1);
      expect(result).toStrictEqual({
        terminal: "done",
        text: "sdk-wire-fixture-ok",
        tools: ["mcp__pi__read"],
        hostInstructions: false,
        hostSettings: false,
      });
    },
  );
});
