import { readFile } from "node:fs/promises";
import type { TestCase } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import { readLedger } from "../ledger.ts";
import type { LedgerEvent } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { withFeedback } from "./property-fixture.ts";

const endings = ["exit", "timeout", "aborted", "no exit code", "owned exit", "cut off"] as const;
const sizes = ["short", "long"] as const;
const fieldLimit = 2000;
const headLimit = 1679;
const tailLimit = 320;
const secretFragment = "QZX";
const maskedToken = " <secret> ";
const sessions = ["first-session", "second-session"];

function bashOutput(tc: TestCase) {
  const ending = tc.draw(sampledFrom(endings), "ending");
  const size = tc.draw(sampledFrom(sizes), "output size");
  const padding = tc.draw(integers({ minValue: 200, maxValue: 720 }), "padding units");
  const offset = tc.draw(integers({ minValue: -1, maxValue: 1 }), "surrogate boundary offset");
  const astral = tc.draw(sampledFrom(["🌱", "𐍈", "🛠"]), "astral character");
  const code = tc.draw(integers({ minValue: 1, maxValue: 255 }), "exit status");
  const token = `sk-${secretFragment.repeat(tc.draw(integers({ minValue: 10, maxValue: 20 }), "token repetitions"))}`;
  const exitLine = `Command exited with code ${code}`;
  const status = {
    exit: exitLine,
    timeout: `Command timed out after ${code} seconds`,
    aborted: "Command aborted",
    "no exit code": "Command terminated without an exit code",
    "owned exit": exitLine,
    "cut off": "[output cut off]",
  }[ending];
  const diagnostic =
    ending === "owned exit" ? "ENOENT: /tmp/claude-501/x/scratchpad/a" : "Command output:";
  const trailer = ending === "cut off" ? `\n${exitLine}\n${status}` : `\n${status}`;
  const headUnits = size === "long" ? headLimit - 1 + offset : padding;
  const tailUnits = size === "long" ? tailLimit + 1 + offset - astral.length : padding;
  const head = `${diagnostic}\n`.padEnd(headUnits - maskedToken.length, "h");
  const tail = trailer.padStart(tailUnits - maskedToken.length, "t");
  return {
    ending,
    size,
    offset,
    status,
    diagnostic,
    output: `${head} ${token} ${astral}${size === "long" ? "\nmiddle output".repeat(padding) : ""}\n${astral} ${token} ${tail}`,
  };
}

function assertSignal(event: LedgerEvent, sample: ReturnType<typeof bashOutput>) {
  if (event.type !== "signal") {
    throw new Error(`Expected a signal, got ${event.type}`);
  }
  expect(event.owner).toBe(sample.ending === "owned exit" ? "pi-claude" : "unattributed");
  expect(event.error.slice(-(sample.status.length + 1)), "saved final status line").toBe(
    `\n${sample.status}`,
  );
  expect(event.error.startsWith(`${sample.diagnostic}\n`), "saved opening diagnostic").toBe(true);
  for (const [field, value] of Object.entries(event)) {
    if (typeof value === "string") {
      expect(value.isWellFormed(), `${field} must be well formed`).toBe(true);
      expect(value.length, `${field} exceeds the field limit`).toBeLessThanOrEqual(fieldLimit);
    }
  }
  return event.session;
}

async function checkBashSignal(sample: ReturnType<typeof bashOutput>) {
  await withFeedback(async ({ pi, ledger }) => {
    for (const session of sessions) {
      pi.useSession(session);
      pi.start("new");
      await pi.end("bash", true, sample.output, session);
    }

    const { events, skipped } = await readLedger(ledger);
    expect(skipped).toBe(0);
    expect(events, "one saved signal per session").toHaveLength(sessions.length);
    const raw = await readFile(ledger, "utf8");
    const rows = raw.trimEnd().split("\n");
    expect(rows).toHaveLength(events.length);
    for (const [index, line] of rows.entries()) {
      expect(JSON.parse(line)).toStrictEqual(events[index]);
    }
    expect(raw.split(secretFragment), "ledger leaked part of a synthetic token").toHaveLength(1);
    expect(events.map((event) => assertSignal(event, sample))).toStrictEqual(sessions);

    const live = sample.ending === "exit" ? 0 : sessions.length;
    expect(deriveGroups(events)).toMatchObject([
      {
        records: live,
        excluded: sessions.length - live,
        sessions: live,
        ready: sample.ending === "owned exit",
        rank: live ** 2,
      },
    ]);
  });
}

const scenarios = sizes.flatMap((size) => endings.map((ending) => `${size}: ${ending}` as const));
const splitPairs = "both cuts cross surrogate pairs";

function markScenario(
  sample: ReturnType<typeof bashOutput>,
  hit: (label: (typeof scenarios)[number] | typeof splitPairs) => void,
) {
  hit(`${sample.size}: ${sample.ending}`);
  if (sample.size === "long" && sample.offset === 0) {
    hit(splitPairs);
  }
}

describe("bash failure lifecycle properties", () => {
  test(
    "preserves and classifies bash failures from tool event through ledger to queue",
    async () =>
      reachRun(propertySettings(), [...scenarios, splitPairs], async (tc, hit) => {
        const sample = bashOutput(tc);
        expect(sample.output.length > fieldLimit).toBe(sample.size === "long");
        await checkBashSignal(sample);
        markScenario(sample, hit);
      }),
    propertyTimeout(5000),
  );
});
