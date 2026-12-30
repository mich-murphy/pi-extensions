import { arrays, booleans, integers, record, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import { propertySettings } from "../../../test-support/hegel-settings.ts";
import { selectCandidate } from "../triage-select.ts";
import {
  G,
  calls,
  excluded,
  report,
  rowAt,
  sessionId,
  signal,
  triage,
  user,
} from "./support/index.ts";

const emit = {
  counted: signal,
  excluded,
  other: (id: number, session: string, { at }: { at: string }) =>
    signal(id, session, { at, owner: "pi-skills" }),
  calls,
  report,
  user,
};
type Kind = keyof typeof emit;
const VERDICTS = ["recorded", "pr-opened", "dry-run", "gates-failed", "invalid-verdict"] as const;

const session = record({
  uuid: booleans(),
  created: integers({ minValue: 0, maxValue: 30 }),
  delay: integers({ minValue: 0, maxValue: 10 }),
  first: sampledFrom(["counted", "excluded", "other", "calls", "report", "user"] as const),
  next: arrays(
    record({
      kind: sampledFrom(["counted", "excluded", "other", "calls", "report", "user"] as const),
      gap: integers({ minValue: 0, maxValue: 5 }),
    }),
    { maxSize: 3 },
  ),
});
const verdict = record({
  at: integers({ minValue: 0, maxValue: 40 }),
  outcome: sampledFrom(VERDICTS),
});
const REACH = [
  "held",
  "held after a late write",
  "held despite a late UUID write",
  "lifted by later first write",
  "lifted by later UUID",
  "nonsuppressing only",
] as const;

type Session = {
  uuid: boolean;
  created: number;
  delay: number;
  first: Kind;
  next: ReadonlyArray<{ kind: Kind; gap: number }>;
};

function unpack(input: Session, i: number) {
  const firstAt = input.created + input.delay;
  const id = input.uuid ? sessionId(i, Date.parse(rowAt(input.created))) : `session-${i}`;
  const times = [
    { kind: input.first, at: firstAt },
    ...input.next.map(({ kind, gap }) => ({ kind, at: firstAt + gap })),
  ];
  return {
    ...input,
    id,
    times,
    start: input.uuid ? input.created : firstAt,
    counted: times.some(({ kind }) => kind === "counted"),
    member: times.some(({ kind }) => kind === "counted" || kind === "excluded"),
    writes: times.map(({ kind, at }, ordinal) =>
      emit[kind](i * 4 + ordinal + 1, id, { at: rowAt(at) }),
    ),
  };
}

type Decision = { at: number; outcome: (typeof VERDICTS)[number] };

function expectation(input: ReadonlyArray<Session>, decisions: ReadonlyArray<Decision>) {
  const sessions = input.map((drawn, i) => unpack(drawn, i));
  const members = sessions.filter(({ member }) => member);
  const ready = sessions.filter(({ counted }) => counted).length >= 2;
  const last = Math.max(
    -1,
    ...decisions.flatMap(({ at, outcome }) =>
      outcome === "recorded" || outcome === "pr-opened" ? [at] : [],
    ),
  );
  const later = members.filter(({ start }) => start > last);
  const eligible = ready && later.length > 0;
  const coverage: Array<(typeof REACH)[number]> = [];
  if (ready && !eligible) {
    coverage.push("held");
    const late = members.filter(({ times }) =>
      times.some(({ at, kind }) => at > last && (kind === "counted" || kind === "excluded")),
    );
    if (late.length > 0) {
      coverage.push("held after a late write");
    }
    if (late.some(({ uuid }) => uuid)) {
      coverage.push("held despite a late UUID write");
    }
  }
  if (eligible && last >= 0 && later.some(({ uuid }) => !uuid)) {
    coverage.push("lifted by later first write");
  }
  if (eligible && last >= 0 && later.some(({ uuid }) => uuid)) {
    coverage.push("lifted by later UUID");
  }
  if (eligible && last === -1 && decisions.length > 0) {
    coverage.push("nonsuppressing only");
  }
  const rows = [
    ...sessions.flatMap(({ writes }) => writes),
    ...decisions.map(({ at, outcome }, i) => triage(20 + i, G, { at: rowAt(at), outcome })),
  ];
  return { coverage, rows, expected: eligible ? G : undefined };
}

const counted = (uuid: boolean, created: number, delay = 0): Session => ({
  uuid,
  created,
  delay,
  first: "counted",
  next: [],
});

function witness(at: number, age: number, delay: number, uuid: boolean) {
  const anchors = [counted(false, 0), counted(false, 1)];
  const decisions = [
    { at, outcome: "recorded" },
    { at: at + 1, outcome: "dry-run" },
  ] as const;
  return [
    expectation([...anchors, counted(true, at - age, age + delay)], decisions),
    expectation([...anchors, counted(uuid, at + delay)], decisions),
  ];
}

describe("review selection properties", () => {
  test("suppresses ready groups according to the latest settling verdict and member session starts", async () => {
    await reachRun(propertySettings(240), REACH, (tc, hit) => {
      const sessions = tc.draw(arrays(session, { minSize: 1, maxSize: 4 }));
      const verdicts = tc.draw(arrays(verdict, { maxSize: 2 }));
      const at = tc.draw(integers({ minValue: 5, maxValue: 28 }));
      const age = tc.draw(integers({ minValue: 0, maxValue: 5 }));
      const delay = tc.draw(integers({ minValue: 1, maxValue: 5 }));
      const uuid = tc.draw(booleans());
      const cases = [expectation(sessions, verdicts), ...witness(at, age, delay, uuid)];
      for (const { coverage, rows, expected } of cases) {
        for (const label of coverage) {
          hit(label);
        }
        expect(selectCandidate(rows, G)?.group.id).toBe(expected);
        expect(selectCandidate(rows.toReversed(), G)?.group.id).toBe(expected);
      }
    });
  });
});
