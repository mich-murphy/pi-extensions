import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import type { Hit } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import { cleanLedgerText, readLedger } from "../ledger.ts";
import type { fakePi } from "./fake-pi.ts";
import { FEEDBACK_TOOL } from "./names.ts";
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

const RUN_STEPS = [
  "fail",
  "fail in flight",
  "succeed",
  "run start",
  "run end",
  "report",
  "report then run start",
  "switch session",
] as const;
const linkCases = [
  "in flight at the report",
  "after agent_end",
  "dropped at the next run",
  "linked",
  "report after a session switch",
  "next run while the report waits",
] as const;

type Failure = {
  readonly id: string;
  readonly run: number;
  readonly session: string;
  settled: boolean;
};

type RunState = {
  run: number;
  session: string;
  sessions: number;
  ended: boolean;
  next: number;
  readonly failures: Array<Failure>;
  readonly inFlight: Array<Promise<void>>;
  reports: number;
};

async function drain(state: RunState): Promise<void> {
  await Promise.all(state.inFlight.splice(0));
}

function startRun(pi: ReturnType<typeof fakePi>, state: RunState): void {
  pi.runStart();
  state.run += 1;
  state.ended = false;
}

function hitLinks(
  state: RunState,
  linked: ReadonlyArray<string>,
  pendingAtReport: boolean,
  hit: Hit<(typeof linkCases)[number]>,
): void {
  const elsewhere = state.failures.filter((failure) => failure.session !== state.session);

  if (pendingAtReport) {
    hit("in flight at the report");
  }

  if (state.ended && linked.length > 0) {
    hit("after agent_end");
  }

  if (state.failures.some((failure) => failure.run < state.run)) {
    hit("dropped at the next run");
  }

  if (linked.length > 0) {
    hit("linked");
  }

  if (elsewhere.some((failure) => failure.run === state.run)) {
    hit("report after a session switch");
  }
}

async function reportLinks(
  pi: ReturnType<typeof fakePi>,
  ledger: string,
  state: RunState,
  hit: Hit<(typeof linkCases)[number]>,
  nextRun = false,
): Promise<void> {
  const current = state.failures.filter(
    (failure) => failure.run === state.run && failure.session === state.session,
  );
  const required = current.map((failure) => failure.id);
  const pendingAtReport = current.some((failure) => !failure.settled);
  const reporting = pi.command(`report ${String(state.reports)}`);

  if (nextRun) {
    startRun(pi, state);
    hit("next run while the report waits");
  }

  await reporting;
  state.reports += 1;
  const { events } = await readLedger(ledger);
  const users = events.filter((event) => event.type === "user");
  assert.equal(users.length, state.reports);
  const linked = users.at(-1)?.toolCallIds ?? [];
  const allowed = new Set(current.map((failure) => failure.id));
  const elsewhere = state.failures.filter((failure) => failure.session !== state.session);

  assert.deepEqual(
    elsewhere.filter((failure) => linked.includes(failure.id)).map((failure) => failure.id),
    [],
  );

  assert.ok(
    required.every((id) => linked.includes(id)),
    JSON.stringify({ required, linked }),
  );
  assert.ok(
    linked.every((id) => allowed.has(id)),
    JSON.stringify({ current, linked }),
  );
  assert.equal(new Set(linked).size, linked.length);

  hitLinks(state, linked, pendingAtReport, hit);
}

async function switchSession(pi: ReturnType<typeof fakePi>, state: RunState): Promise<void> {
  await drain(state);
  state.sessions += 1;
  state.session = `session-${String(state.sessions)}`;
  pi.useSession(state.session);
  pi.start("new");
}

async function runStep(
  tc: TestCase,
  pi: ReturnType<typeof fakePi>,
  ledger: string,
  state: RunState,
  hit: Hit<(typeof linkCases)[number]>,
): Promise<void> {
  const step = tc.draw(sampledFrom([...RUN_STEPS]), "step");

  if (step === "report" || step === "report then run start") {
    await reportLinks(pi, ledger, state, hit, step === "report then run start");
  } else if (step === "switch session") {
    await switchSession(pi, state);
  } else if (step === "run start" || step === "run end") {
    await drain(state);

    if (step === "run start") {
      startRun(pi, state);
    } else {
      await pi.runEnd();
      state.ended = true;
    }
  } else {
    const id = `call-${String(state.next)}`;
    state.next += 1;
    const tool = tc.draw(sampledFrom(["read", "bash"]), "tool");
    const ended = pi.end(tool, step !== "succeed", "ENOENT: no such file", id);

    if (step === "succeed") {
      await ended;

      return;
    }

    const failure: Failure = { id, run: state.run, session: state.session, settled: false };
    state.failures.push(failure);
    const settling = (async () => {
      await ended;
      failure.settled = true;
    })();

    if (step === "fail") {
      await settling;
    } else {
      state.inFlight.push(settling);
    }
  }
}

async function checkLinks(tc: TestCase, hit: Hit<(typeof linkCases)[number]>): Promise<void> {
  await withFeedback(async ({ pi, ledger }) => {
    const state: RunState = {
      run: 0,
      session: pi.sessionManager.getSessionId(),
      sessions: 0,
      ended: false,
      next: 1,
      failures: [],
      inFlight: [],
      reports: 0,
    };
    pi.runStart();
    const steps = tc.draw(integers({ minValue: 1, maxValue: 12 }), "steps");

    for (let index = 0; index < steps; index += 1) {
      await runStep(tc, pi, ledger, state, hit);
    }

    await reportLinks(pi, ledger, state, hit);
    await drain(state);
    const { events } = await readLedger(ledger);
    assert.deepEqual(
      events
        .flatMap((event) => (event.type === "signal" ? [event.toolCallId ?? ""] : []))
        .toSorted(),
      state.failures.map((failure) => failure.id).toSorted(),
    );
  });
}

describe("/feedback <reason>", () => {
  test(
    "any reason other than on or off writes exactly one user row, linked to the run's failures, and never changes the setting",
    async () => reachRun(propertySettings(), cases, check),
    propertyTimeout(5000),
  );

  test(
    "links every failure of the current run, including signals still being written and when the next run starts while the report waits, and none from an earlier run or another session",
    async () => reachRun(propertySettings(500), linkCases, checkLinks),
    propertyTimeout(60_000, 500),
  );
});
