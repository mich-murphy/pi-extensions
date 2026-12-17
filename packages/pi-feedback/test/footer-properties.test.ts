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
import type { LedgerEvent, LedgerRead } from "../ledger.ts";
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

const READY: ReadonlyArray<LedgerEvent> = [
  signal({ n: 1, session: "a" }),
  signal({ n: 2, session: "b" }),
];
const READS = ["ready", "empty", "fail"] as const;
const latestCases = [
  "stale failure",
  "stale success",
  "after shutdown",
  "failure noted",
  "refresh while off",
] as const;

type Read = {
  readonly refresh: number;
  readonly resolve: (read: LedgerRead) => void;
  readonly reject: (error: Error) => void;
  settled: boolean;
};

type Model = {
  readonly ledger: string;
  started: number;
  shut: boolean;
  recording: boolean;
  status: string | undefined;
  note: string;
};

function settleRead(
  tc: TestCase,
  reads: ReadonlyArray<Read>,
  model: Model,
  hit: Hit<(typeof latestCases)[number]>,
): void {
  const pending = reads.filter((read) => !read.settled);
  const read = pending[tc.draw(integers({ minValue: 0, maxValue: pending.length - 1 }), "read")];
  assert.ok(read !== undefined);
  const result = tc.draw(sampledFrom([...READS]), "outcome");
  const reason = `EACCES: read ${String(read.refresh)}`;
  read.settled = true;

  if (result === "fail") {
    read.reject(new Error(reason));
  } else {
    read.resolve({ events: result === "ready" ? READY : [], skipped: 0 });
  }

  if (model.shut || read.refresh !== model.started) {
    hit(result === "fail" ? "stale failure" : "stale success");

    return;
  }

  model.status = result === "ready" ? SHOWN : undefined;
  model.note = result === "fail" ? ` Reading it for the footer failed: ${reason}.` : "";
}

type Refresh = "compact" | "triage" | "on" | "off";

function assertLatestNotice(
  pi: ReturnType<typeof fakePi>,
  model: Model,
  step: Exclude<Refresh, "compact">,
  notices: number,
  hit: Hit<(typeof latestCases)[number]>,
): void {
  if (model.shut) {
    assert.equal(pi.notifications.length, notices);
    return;
  }
  if (step !== "triage") {
    assert.equal(
      pi.notifications.at(-1)?.message,
      `Harness feedback is ${step} for this session. Ledger: ${model.ledger}.${model.note}`,
    );
    if (model.note !== "") {
      hit("failure noted");
    }
  }
}

async function refreshLatest(
  pi: ReturnType<typeof fakePi>,
  step: Refresh,
  model: Model,
  hit: Hit<(typeof latestCases)[number]>,
): Promise<void> {
  if (!model.shut) {
    model.started += 1;
    model.recording = step === "on" || (step !== "off" && model.recording);
    model.status = model.recording ? model.status : undefined;
  }

  if (!model.recording && (step === "compact" || step === "triage")) {
    hit("refresh while off");
  }

  if (step === "compact") {
    pi.compacted();
  } else {
    const notices = pi.notifications.length;
    await pi.command(step);
    assertLatestNotice(pi, model, step, notices, hit);
  }
}

async function stepLatest(
  tc: TestCase,
  pi: ReturnType<typeof fakePi>,
  reads: ReadonlyArray<Read>,
  model: Model,
  hit: Hit<(typeof latestCases)[number]>,
): Promise<void> {
  const pending = reads.some((read) => !read.settled);
  const choices = [
    "compact",
    "on",
    "off",
    ...(model.shut ? [] : (["triage", "shutdown"] as const)),
    ...(pending ? (["settle"] as const) : []),
  ] as const;
  const step = tc.draw(sampledFrom([...choices]), "step");

  if (step === "settle") {
    settleRead(tc, reads, model, hit);
  } else if (step === "shutdown") {
    await pi.shutdown();
    model.shut = true;
  } else {
    await refreshLatest(pi, step, model, hit);
  }

  await settle();
}

function registerLatest(root: string, reads: Array<Read>, model: Model) {
  const pi = fakePi(root, root);
  registerFeedback(pi.pi, {
    ledger: ledgerPath(root),
    packagesDir: root,
    ownPackages: ["pi-claude", "pi-skills"],
    agentDir: root,
    home: root,
    piVersion: "test",
    clock: fakeClock(100),
    read: async () =>
      new Promise<LedgerRead>((resolve, reject) => {
        reads.push({ refresh: model.started, resolve, reject, settled: false });
      }),
    triage: async () => ({ code: 0, text: "triaged" }),
  });

  return pi;
}

async function runLatest(
  tc: TestCase,
  pi: ReturnType<typeof fakePi>,
  reads: ReadonlyArray<Read>,
  model: Model,
  hit: Hit<(typeof latestCases)[number]>,
): Promise<void> {
  const steps = tc.draw(integers({ minValue: 1, maxValue: 10 }), "steps");
  let callsAtShutdown: number | undefined;

  for (let index = 0; index < steps || reads.some((read) => !read.settled); index += 1) {
    const shutBefore = model.shut;

    if (index < steps) {
      await stepLatest(tc, pi, reads, model, hit);
    } else {
      settleRead(tc, reads, model, hit);
      await settle();
    }

    callsAtShutdown ??= model.shut ? pi.statusCalls.length : undefined;
    assert.equal(pi.status("feedback"), model.status);

    if (shutBefore) {
      hit("after shutdown");
    }
  }

  assert.equal(pi.statusCalls.length, callsAtShutdown ?? pi.statusCalls.length);
}

async function checkLatest(tc: TestCase, hit: Hit<(typeof latestCases)[number]>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "feedback-footer-latest-"));

  try {
    const reads: Array<Read> = [];
    const model: Model = {
      ledger: ledgerPath(root),
      started: 1,
      shut: false,
      recording: true,
      status: undefined,
      note: "",
    };
    const pi = registerLatest(root, reads, model);
    pi.start("startup");
    await settle();
    await runLatest(tc, pi, reads, model, hit);
    const notices = pi.notifications.length;
    await refreshLatest(pi, "off", model, hit);
    assert.equal(pi.notifications.length, notices + Number(!model.shut));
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

  test(
    "and the /feedback note follow the last refresh started, whatever order its reads settle in, and nothing sets the status after shutdown",
    async () => reachRun(propertySettings(1000), latestCases, checkLatest),
    propertyTimeout(60_000, 1000),
  );
});
