import { describe, expect, test } from "vitest";
import { runOfflineSdk } from "./offline-sdk-launcher";
import { expectCacheRequestLedger, skipUnlessSandboxed } from "./offline-sdk-property-support";
import { refusalReportSchema } from "./offline-sdk-wire";

describe("a refusal on the Messages wire", () => {
  test(
    "reports a refusal after partial output as declined, with its category",
    { timeout: 13_000 },
    async (context) => {
      skipUnlessSandboxed(context);
      const { ledger, ...outcome } = await runOfflineSdk(
        { kind: "refusal", category: "cyber" },
        refusalReportSchema,
        11_000,
      );
      expectCacheRequestLedger(ledger, 1);
      expect(outcome).toStrictEqual({
        text: "partial",
        terminal: "failed",
        error: "SdkResultError",
        message:
          "Claude declined to answer this request. Switch model with `/model` and send `continue`, or rephrase it in a new session. Category: cyber.",
      });
    },
  );
});
