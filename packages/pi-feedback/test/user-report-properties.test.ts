import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import type { Hit } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import { FEEDBACK_TOOL } from "../feedback.ts";
import { cleanLedgerText, readLedger } from "../ledger.ts";
import { withFeedback } from "./property-fixture.ts";

const cases = ["recording on", "recording off", "redacted"] as const;
const SETTINGS: ReadonlySet<string> = new Set(["", "on", "off"]);

function drawReason(tc: TestCase): string {
  const words = tc.draw(
    sampledFrom(["read broke", "ON", "off now", "password=hunter2", "on off", "Ünïcode 12"]),
    "reason seed",
  );
  const reason = `${words}${tc.draw(text({ maxSize: 12 }), "extra text")}`;
  tc.assume(!SETTINGS.has(reason.trim()));

  return reason;
}

async function check(tc: TestCase, hit: Hit<(typeof cases)[number]>): Promise<void> {
  const reason = drawReason(tc);
  const off = tc.draw(booleans(), "recording off first");

  await withFeedback(async ({ pi, ledger }) => {
    pi.runStart();
    await pi.command(off ? "off" : "on");
    await pi.end("read", true, "ENOENT", "read-1");
    await pi.command(`  ${reason}\n`);
    assert.equal(pi.active().includes(FEEDBACK_TOOL), !off);

    const { events } = await readLedger(ledger);
    const users = events.filter((event) => event.type === "user");
    assert.equal(users.length, 1);
    assert.equal(users[0]?.reason, cleanLedgerText(reason.trim()));
    assert.deepEqual(users[0]?.toolCallIds, off ? undefined : ["read-1"]);
    hit(off ? "recording off" : "recording on");
    hit(users[0]?.reason.includes("<secret>") ? "redacted" : "recording on");
  });
}

describe("/feedback <reason>", () => {
  test(
    "any reason other than on or off writes exactly one user row, linked to the run's failures, and never changes the setting",
    async () => reachRun(propertySettings(), cases, check),
    propertyTimeout(5000),
  );
});
