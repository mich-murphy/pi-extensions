import { expect } from "vitest";
import type { z } from "zod";
import { propertySettings } from "../../../test-support/hegel-settings";
import { offlineSdkSkipReason } from "./offline-sdk-launcher";
import type { ledgerSchema } from "./offline-sdk-observations";

export function offlinePropertySettings() {
  const base = propertySettings(3);

  return {
    ...base,
    testCases: Math.min(3, base.testCases ?? 3),
    reportMultipleFailures: false,
    stopOnFirstFailure: true,
  };
}

export function skipUnlessSandboxed(context: {
  skip: (condition: boolean, reason?: string) => void;
}) {
  const reason = offlineSdkSkipReason();
  context.skip(reason !== undefined, reason);
}

export function expectRequestLedger(ledger: z.infer<typeof ledgerSchema>, queries: number) {
  expect(ledger.count, "every attempted HTTP request").toBe(queries);
  expect(ledger.attempts).toStrictEqual(
    Array.from({ length: queries }, (_, index) => ({
      query: index + 1,
      method: "post",
      route: "messages",
      auth: "dummy",
      size: "bounded",
      outcome: "accepted",
    })),
  );
}

export function expectCacheRequestLedger(ledger: z.infer<typeof ledgerSchema>, queries: number) {
  const warmups = ledger.attempts.filter((attempt) => attempt.route === "hello");
  const messages = ledger.attempts.filter((attempt) => attempt.route !== "hello");
  expect(ledger.count).toBe(ledger.attempts.length);
  expectRequestLedger({ count: messages.length, attempts: messages }, queries);
  expect(new Set(warmups.map((attempt) => attempt.query)).size).toBe(warmups.length);

  for (const warmup of warmups) {
    expect(warmup).toMatchObject({
      method: "head",
      auth: "absent",
      size: "empty",
      outcome: "warmup",
    });
    expect(warmup.query).toBeGreaterThanOrEqual(1);
    expect(warmup.query).toBeLessThanOrEqual(queries);
  }
}

export function printReach(title: string, hits: ReadonlyMap<string, number>) {
  if (process.env.PI_CLAUDE_OFFLINE_GATE === "1") {
    process.stdout.write(`${title} reach: ${JSON.stringify(Object.fromEntries(hits))}\n`);
  }
}
