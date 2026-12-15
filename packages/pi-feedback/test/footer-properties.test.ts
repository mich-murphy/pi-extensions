import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import type { Hit } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import { registerFeedback } from "../feedback.ts";
import { groupId } from "../fingerprint.ts";
import { ledgerPath } from "../ledger.ts";
import type { LedgerEvent } from "../ledger.ts";
import { selectCandidate } from "../triage-select.ts";
import { fakeClock, signal } from "./events.ts";
import { fakePi } from "./fake-pi.ts";

const SHOWN = "<dim>feedback </dim><accent>●</accent>";
const OWNERS = ["pi-claude", "pi-skills", "unattributed"] as const;
const SESSIONS = ["a", "b", "c"] as const;
const STEPS = ["toggle", "on", "off", "compact", "triage", "reload"] as const;
const cases = ["shown", "hidden while on", "hidden while off"] as const;

function verdict(n: number, group: string): LedgerEvent {
  return {
    type: "triage",
    id: `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`,
    at: new Date(Date.UTC(2026, 10, 25, 0, 0, 0, n)).toISOString(),
    group,
    verdict: {
      decision: "cannot-reproduce",
      tried: "ran the pi-peers tests",
      missing: "whether the recipient restarted",
    },
    promptVersion: "0123456789abcdef",
    ledgerDigest: "a".repeat(64),
    model: "claude/claude-5.5-opus",
    outcome: "recorded",
    extensions: [],
    trace: "/trace",
  };
}

function drawEvents(tc: TestCase): Array<LedgerEvent> {
  const count = tc.draw(integers({ minValue: 0, maxValue: 8 }), "count");
  const events: Array<LedgerEvent> = [];

  for (let n = 1; n <= count; n += 1) {
    const owner = tc.draw(sampledFrom([...OWNERS]), "owner");
    const session = tc.draw(sampledFrom([...SESSIONS]), "session");
    const isVerdict = tc.draw(booleans(), "verdict");
    events.push(
      isVerdict ? verdict(n, groupId(owner, "read: ENOENT")) : signal({ n, session, owner }),
    );
  }

  return events;
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
}

function outcome(recording: boolean, available: boolean): (typeof cases)[number] {
  if (!recording) {
    return "hidden while off";
  }

  return available ? "shown" : "hidden while on";
}

async function apply(
  pi: ReturnType<typeof fakePi>,
  step: (typeof STEPS)[number],
  recording: boolean,
): Promise<boolean> {
  if (step === "compact") {
    pi.compacted();
  } else if (step === "triage") {
    await pi.command("triage");
  } else if (step === "reload") {
    pi.start("reload");
  } else {
    await pi.command(step === "toggle" ? "" : step);

    return step === "toggle" ? !recording : step === "on";
  }

  return recording;
}

async function check(tc: TestCase, hit: Hit<(typeof cases)[number]>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "feedback-footer-property-"));

  try {
    let events = drawEvents(tc);
    const pi = fakePi(root, root);
    registerFeedback(pi.pi, {
      ledger: ledgerPath(root),
      packagesDir: root,
      ownPackages: ["pi-claude", "pi-skills"],
      agentDir: root,
      home: root,
      piVersion: "test",
      clock: fakeClock(100),
      read: async () => ({ events, skipped: 0 }),
      triage: async () => ({ code: 0, text: "triaged" }),
    });
    let recording = true;
    pi.start("startup");
    const steps = tc.draw(integers({ minValue: 1, maxValue: 6 }), "steps");

    for (let index = 0; index < steps; index += 1) {
      const step = tc.draw(sampledFrom([...STEPS]), "step");

      if (step === "compact" || step === "triage") {
        events = drawEvents(tc);
      }

      recording = await apply(pi, step, recording);

      await settle();
      const available = selectCandidate(events) !== undefined;
      assert.equal(pi.status("feedback"), recording && available ? SHOWN : undefined);
      hit(outcome(recording, available));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("footer status", () => {
  test(
    "is `feedback ●` exactly when recording is on and triage would pick a group",
    async () => reachRun(propertySettings(), cases, check),
    propertyTimeout(10_000),
  );
});
