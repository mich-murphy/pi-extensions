import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import type { Hit } from "../../../test-support/hegel-reach.ts";
import { propertySettings } from "../../../test-support/hegel-settings.ts";
import { groupId } from "../fingerprint.ts";
import type { LedgerEvent, Triage } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { selectCandidate } from "../triage-select.ts";
import { signal, v7Session } from "./events.ts";

const SUPPRESSED_GROUP = groupId("pi-claude", "read: ENOENT");
const SUPPRESSING: ReadonlySet<string> = new Set(["recorded", "pr-opened"]);
const OUTCOMES = ["recorded", "pr-opened", "gates-failed", "invalid-verdict", "dry-run"] as const;
const FIRST_ROWS = ["calls", "counted", "excluded", "other group"] as const;
const LATER_ROWS = ["counted", "excluded", "other group"] as const;
const suppressCases = [
  "held",
  "held despite a record after the verdict",
  "held while a UUIDv7 session created before the verdict first records after it",
  "lifted by a later session",
  "lifted by a UUIDv7 session created after the verdict",
  "not suppressing",
] as const;

type Kind = (typeof FIRST_ROWS)[number];
type Placed = { readonly session: string; readonly t: number; readonly kind: Kind };

function atMs(t: number): string {
  return new Date(Date.UTC(2026, 10, 25) + t).toISOString();
}

function placedRow({ session, t, kind }: Placed, n: number): LedgerEvent {
  const at = atMs(t);

  if (kind === "calls") {
    const { id } = signal({ n, session });

    return { type: "calls", id, at, session, tools: { read: { calls: 1, failures: 1 } } };
  }

  if (kind === "other group") {
    return { ...signal({ n, session, owner: "pi-skills" }), at };
  }

  return kind === "excluded"
    ? { ...signal({ n, session, cause: "parallel-batch" }), at }
    : { ...signal({ n, session }), at };
}

type Drawn = {
  readonly rows: Array<Placed>;
  readonly starts: Map<string, number>;
  readonly v7: ReadonlySet<string>;
};

function drawSession(
  tc: TestCase,
  index: number,
): { session: string; start: number; first: number } {
  const created = tc.draw(integers({ minValue: 0, maxValue: 30 }), "session created");
  const delay = tc.draw(integers({ minValue: 0, maxValue: 10 }), "first row delay");

  return tc.draw(booleans(), "UUIDv7 session ID")
    ? {
        session: v7Session(Date.UTC(2026, 10, 25) + created, index),
        start: created,
        first: created + delay,
      }
    : { session: `s${String(index)}`, start: created + delay, first: created + delay };
}

function drawPlaced(tc: TestCase): Drawn {
  const rows: Array<Placed> = [];
  const starts = new Map<string, number>();
  const v7 = new Set<string>();
  const sessions = tc.draw(integers({ minValue: 1, maxValue: 4 }), "sessions");

  for (let index = 0; index < sessions; index += 1) {
    const { session, start, first } = drawSession(tc, index);
    starts.set(session, start);

    if (!session.startsWith("s")) {
      v7.add(session);
    }

    rows.push({ session, t: first, kind: tc.draw(sampledFrom([...FIRST_ROWS]), "first row") });
    const more = tc.draw(integers({ minValue: 0, maxValue: 3 }), "later rows");

    for (let row = 0; row < more; row += 1) {
      rows.push({
        session,
        t: tc.draw(integers({ minValue: first, maxValue: 45 }), "row time"),
        kind: tc.draw(sampledFrom([...LATER_ROWS]), "row kind"),
      });
    }
  }

  return { rows, starts, v7 };
}

function verdictRow(n: number, t: number, outcome: Triage["outcome"]): Triage {
  return {
    type: "triage",
    id: signal({ n, session: "v" }).id,
    at: atMs(t),
    group: SUPPRESSED_GROUP,
    verdict: { decision: "cannot-reproduce", tried: "ran the tests", missing: "the restart" },
    promptVersion: "0123456789abcdef",
    ledgerDigest: "a".repeat(64),
    model: "claude/claude-opus",
    outcome,
    extensions: [],
    trace: "/trace",
  };
}

type Suppression = {
  readonly verdicts: ReadonlyArray<Triage>;
  readonly verdictT: number | undefined;
  readonly inGroup: ReadonlyArray<Placed>;
  readonly drawn: Drawn;
};

function liftedBy({ verdictT, inGroup, drawn }: Suppression): ReadonlyArray<Placed> {
  return inGroup.filter(
    (row) => verdictT !== undefined && (drawn.starts.get(row.session) ?? 0) > verdictT,
  );
}

function suppressionCase(suppression: Suppression): (typeof suppressCases)[number] {
  const { verdicts, verdictT, inGroup, drawn } = suppression;

  if (verdictT === undefined) {
    return verdicts.length > 0 ? "not suppressing" : "lifted by a later session";
  }

  const lifting = liftedBy(suppression);

  if (lifting.length > 0) {
    return lifting.some((row) => drawn.v7.has(row.session))
      ? "lifted by a UUIDv7 session created after the verdict"
      : "lifted by a later session";
  }

  if (inGroup.some((row) => drawn.v7.has(row.session) && row.t > verdictT)) {
    return "held while a UUIDv7 session created before the verdict first records after it";
  }

  return inGroup.some((row) => row.t > verdictT)
    ? "held despite a record after the verdict"
    : "held";
}

function drawVerdicts(tc: TestCase): Array<Triage> {
  return Array.from(
    { length: tc.draw(integers({ minValue: 0, maxValue: 2 }), "verdicts") },
    (_, index) =>
      verdictRow(
        100 + index,
        tc.draw(integers({ minValue: 0, maxValue: 40 }), "verdict time"),
        tc.draw(sampledFrom([...OUTCOMES]), "outcome"),
      ),
  );
}

function lastSuppressingT(verdicts: ReadonlyArray<Triage>): number | undefined {
  const times = verdicts.flatMap((row) =>
    SUPPRESSING.has(row.outcome) ? [Date.parse(row.at) - Date.UTC(2026, 10, 25)] : [],
  );

  return times.length === 0 ? undefined : Math.max(...times);
}

function checkSuppression(tc: TestCase, hit: Hit<(typeof suppressCases)[number]>): void {
  const drawn = drawPlaced(tc);
  const verdicts = drawVerdicts(tc);
  const events = [...drawn.rows.map((row, index) => placedRow(row, index + 1)), ...verdicts];
  const verdictT = lastSuppressingT(verdicts);
  const ready = deriveGroups(events).find((group) => group.id === SUPPRESSED_GROUP)?.ready ?? false;
  const inGroup = drawn.rows.filter((row) => row.kind === "counted" || row.kind === "excluded");
  const suppression = { verdicts, verdictT, inGroup, drawn };
  const lifted = verdictT === undefined || liftedBy(suppression).length > 0;

  assert.equal(selectCandidate(events, SUPPRESSED_GROUP) !== undefined, ready && lifted);

  if (ready) {
    hit(suppressionCase(suppression));
  }
}

describe("review selection properties", () => {
  test("a suppressing verdict holds until a record of the group comes from a session created after it: a UUIDv7 ID's time, or else the session's first ledger row", async () =>
    reachRun(propertySettings(2000), suppressCases, checkSuppression));
});
