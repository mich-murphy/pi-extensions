import { describe, expect, test } from "vitest";
import { runOfflineSdk } from "./offline-sdk-launcher";
import { expectCacheRequestLedger, skipUnlessSandboxed } from "./offline-sdk-property-support";
import { retryReportSchema } from "./offline-sdk-wire";

describe("zero SDK retry budget on the Messages wire", () => {
  test.for([503, 529] as const)(
    "leaves HTTP %s before output to Pi without sending a second request",
    { timeout: 13_000 },
    async (status, context) => {
      skipUnlessSandboxed(context);
      const { ledger, ...outcome } = await runOfflineSdk(
        { kind: "retry", status },
        retryReportSchema,
        11_000,
      );
      expectCacheRequestLedger(ledger, 1);
      expect(outcome).toStrictEqual({ text: "", terminal: "failed", error: "SdkResultError" });
    },
  );
});
