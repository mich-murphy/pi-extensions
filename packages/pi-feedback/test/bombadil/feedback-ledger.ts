import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { groupId, reportFingerprint, signalFingerprint } from "../../fingerprint.ts";
import type { LedgerEvent } from "../../ledger.ts";
import { FAIL_ERROR, FAIL_TOOL, REPORT, SEEDS } from "./feedback-prompts.ts";
import type { Seed } from "./feedback-prompts.ts";

const OWNER = "pi-feedback";
const HOUR = 3_600_000;
const FAILURE = signalFingerprint(FAIL_TOOL, FAIL_ERROR);
const FAILURE_GROUP = groupId(OWNER, FAILURE);

type Stamp = { readonly seed: Seed; readonly row: number; readonly now: number };

function stamp({ seed, row, now }: Stamp, hoursAgo: number) {
  const index = String(SEEDS.indexOf(seed)).padStart(4, "0");

  return {
    id: `00000000-5eed-4000-8000-${index}${String(row).padStart(8, "0")}`,
    at: new Date(now - hoursAgo * HOUR).toISOString(),
  };
}

type Draft = (at: Stamp) => LedgerEvent;

const failure =
  (hoursAgo: number, session: string, owner = OWNER): Draft =>
  (at) => ({
    type: "signal",
    ...stamp(at, hoursAgo),
    session,
    owner,
    fingerprint: FAILURE,
    tool: FAIL_TOOL,
    error: FAIL_ERROR,
  });

const report =
  (hoursAgo: number, session: string): Draft =>
  (at) => ({
    type: "report",
    ...stamp(at, hoursAgo),
    session,
    owner: OWNER,
    fingerprint: reportFingerprint(REPORT.area, REPORT.component, REPORT.kind),
    ...REPORT,
  });

const recordedVerdict =
  (hoursAgo: number): Draft =>
  (at) => ({
    type: "triage",
    ...stamp(at, hoursAgo),
    group: FAILURE_GROUP,
    verdict: {
      decision: "cannot-reproduce",
      tried: "ran the fixture tool again",
      missing: "a second way to fail it",
    },
    promptVersion: "0123456789abcdef",
    ledgerDigest: "a".repeat(64),
    model: "feedback-bombadil/scripted",
    outcome: "recorded",
    extensions: [],
    trace: "/trace",
  });

const resolved =
  (hoursAgo: number): Draft =>
  (at) => ({
    type: "resolve",
    ...stamp(at, hoursAgo),
    group: FAILURE_GROUP,
    commit: "abcdef1",
    layer: "test",
  });

const TWO_SESSIONS = [failure(5, "seed-a"), failure(4, "seed-b")];

const DRAFTS: Record<Seed, ReadonlyArray<Draft>> = {
  none: [],
  ready: TWO_SESSIONS,
  single: [failure(5, "seed-a"), report(5, "seed-a")],
  suppressed: [...TWO_SESSIONS, recordedVerdict(3)],
  resolved: [...TWO_SESSIONS, resolved(3)],
  unattributed: [
    failure(5, "seed-a", "unattributed"),
    failure(4, "seed-b", "unattributed"),
    failure(3, "seed-c", "unattributed"),
  ],
};

export function writeSeed(ledger: string, seed: Seed, now = Date.now()): void {
  const rows = DRAFTS[seed].map((draft, row) => `${JSON.stringify(draft({ seed, row, now }))}\n`);
  mkdirSync(dirname(ledger), { recursive: true, mode: 0o700 });
  writeFileSync(ledger, rows.join(""), { mode: 0o600 });
}
