import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import type { Hit } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import { compactLedger } from "../compact.ts";
import { groupId, signalFingerprint } from "../fingerprint.ts";
import type { LedgerEvent, Signal } from "../ledger.ts";
import { deriveGroups, isRecord } from "../queue.ts";
import { byTime } from "../stamps.ts";
import { selectCandidate, sessionCreatedAt } from "../triage-select.ts";
import { isExcluded } from "../verdict.ts";
import {
  COMPACT_TIME,
  calls,
  createLedger,
  dismiss,
  reopen,
  report,
  resolve,
  sessionId,
  signal,
  triage,
  user,
} from "./support/index.ts";

const cases = 48;
const now = Date.parse(COMPACT_TIME);
const day = 86_400_000;
const at = (n: number, age: number) => new Date(now - age * day + n).toISOString();
const old = (row: LedgerEvent, days: number) => now - Date.parse(row.at) > days * day;
const owners = ["pi-claude", "pi-skills", "unattributed", "outside-pkg"];
const failures = [
  { tool: "read", error: "ENOENT: no such file" },
  { tool: "webfetch", error: "Request failed (404 Not Found)." },
  { tool: "bash", error: "Command exited with code 1" },
  { tool: "read", error: `ENOENT ${"x".repeat(1900)}\n\nCommand exited with code 1` },
  {
    tool: "webfetch",
    error: `${"x".repeat(500)}\nRequest failed (404 Not Found).\n${"y".repeat(500)}`,
  },
  { tool: "bash", error: `${"x".repeat(500)}\nCommand exited with code 1${"0".repeat(300)}` },
  { tool: "read", error: `${" ".repeat(700)}ENOENT: no such file` },
] as const;
const labels = [
  "selected",
  "suppressed-ready",
  "plain-starts-with-old-exclusion",
  "v7-first-exclusion-removed",
  "removed",
  "shortened",
  "owner-directory",
  "closed-or-reopened",
  "guarded-long-error",
  "close-with-only-old-excluded-history",
  "old-link-with-earlier-session-row",
  "old-failure-protected-only-by-settled-link",
  "unplanted",
  "planted-close",
  "planted-model-link",
  "planted-user-link",
  "planted-verdict-counted",
  "planted-verdict-excluded",
] as const;
type Label = (typeof labels)[number];

const number = (tc: TestCase, minValue: number, maxValue: number) =>
  tc.draw(integers({ minValue, maxValue }));
const pick = <T>(tc: TestCase, values: ReadonlyArray<T>) => tc.draw(sampledFrom([...values]));
const key = (item: { owner: string; fingerprint: string }) => groupId(item.owner, item.fingerprint);
const fields = (owner: string, failure: (typeof failures)[number]) => ({
  owner,
  ...failure,
  fingerprint: signalFingerprint(failure.tool, failure.error),
});
const earlier = (a: LedgerEvent, b: LedgerEvent) => byTime(a, b) < 0;
const isOldExcluded = (row: LedgerEvent): row is Signal =>
  row.type === "signal" && isExcluded(row) && old(row, 30);

const drawEvidence = (tc: TestCase, owner: string) =>
  owner === "unattributed" && number(tc, 0, 1) === 1
    ? { evidence: "pi-path" as const, pathExisted: true }
    : null;
const drawCause = (tc: TestCase) =>
  number(tc, 0, 3) === 1 ? { cause: "parallel-batch" as const } : null;

const drawLineage = (tc: TestCase, session: string) => {
  const parentOrSelf = pick(tc, [undefined, "parent", session]);
  return parentOrSelf === undefined ? null : { parentOrSelf };
};
const linkableIds = (rows: ReadonlyArray<LedgerEvent>, session: string, time: string) =>
  rows.flatMap((row) =>
    row.type === "signal" &&
    row.session === session &&
    row.toolCallId !== undefined &&
    row.at <= time
      ? [row.toolCallId]
      : [],
  );

function drawRows(
  tc: TestCase,
  pool: ReadonlyArray<ReturnType<typeof fields>>,
  from: number,
  size: number,
  prior: ReadonlyArray<LedgerEvent>,
) {
  const sessions = ["a", "b", "c", sessionId(1, now - 60 * day)];
  const rows: Array<LedgerEvent> = [];
  for (let i = 0; i < size; i += 1) {
    const n = from + i;
    const session = pick(tc, sessions);
    const time = at(n, from === 1 ? number(tc, 0, 45) : -1);
    const emitter = pick(tc, [
      "signal",
      "signal",
      "signal",
      "report",
      "user",
      "calls",
      "resolve",
      "dismiss",
      "reopen",
      "triage",
    ] as const);
    const variant = pick(tc, pool);
    const existing = [...prior, ...rows].flatMap((row) => (isRecord(row) ? [key(row)] : []));
    const group = pick(tc, [...pool.map((row) => key(row)), ...existing]);
    const link = pick(tc, [undefined, `${from === 1 ? "call" : "late"}-${number(tc, 1, 2)}`]);
    const linked = pick(tc, [link, ...linkableIds(rows, session, time)]);
    const ownerDir = pick(tc, [undefined, "/X", "/Y"]);
    const recorded = { at: time, ...drawLineage(tc, session) };
    const location = ownerDir === undefined ? null : { ownerDir };
    const toolCallIds = linked === undefined ? null : { toolCallIds: [linked] };
    const amount = number(tc, 0, 4);
    const failureCount = number(tc, 0, amount);
    const evidence = drawEvidence(tc, variant.owner);
    const cause = drawCause(tc);
    switch (emitter) {
      case "signal": {
        rows.push(
          signal(n, session, {
            ...variant,
            ...recorded,
            ...location,
            ...evidence,
            ...cause,
            ...(link === undefined ? null : { toolCallId: link }),
          }),
        );
        break;
      }
      case "report": {
        rows.push(
          report(n, session, {
            ...recorded,
            ...location,
            ...toolCallIds,
            impact: pick(tc, ["slowed", "blocked"]),
          }),
        );
        break;
      }
      case "user": {
        rows.push(
          user(n, session, {
            ...recorded,
            ...toolCallIds,
            reason: "it broke",
            fingerprint: "user/it broke",
          }),
        );
        break;
      }
      case "calls": {
        rows.push(
          calls(n, session, {
            ...recorded,
            tools: { read: { calls: amount, failures: failureCount } },
          }),
        );
        break;
      }
      case "resolve": {
        rows.push(resolve(n, group, { at: time }));
        break;
      }
      case "dismiss": {
        rows.push(dismiss(n, group, { at: time }));
        break;
      }
      case "reopen": {
        rows.push(reopen(n, group, { at: time }));
        break;
      }
      case "triage": {
        rows.push(
          triage(n, group, {
            at: time,
            outcome: pick(tc, ["recorded", "pr-opened", "gates-failed"]),
          }),
        );
        break;
      }
    }
  }
  return rows;
}

const motifs = [
  "unplanted",
  "planted-close",
  "planted-model-link",
  "planted-user-link",
  "planted-verdict-counted",
  "planted-verdict-excluded",
] as const;
type Motif = (typeof motifs)[number];

function drawMotif(tc: TestCase, motif: Motif, owner: string): ReadonlyArray<LedgerEvent> {
  const web = fields(owner, failures[1]);
  const read = fields(owner, failures[0]);
  const session = pick(tc, ["p", "a", "b"]);
  const next = pick(tc, [session, "q", "c"]);
  const callAge = number(tc, 32, 45);
  const oldAge = number(tc, 31, callAge);
  const newAge = number(tc, 0, oldAge);
  const controlsAt = at(42, number(tc, newAge, oldAge));
  const link = "planted-call";
  const pair = [
    calls(40, session, { at: at(40, callAge) }),
    signal(41, session, { ...web, at: at(41, oldAge), toolCallId: link }),
  ];
  const last = signal(43, next, { ...web, at: at(43, newAge) });
  switch (motif) {
    case "unplanted": {
      return [];
    }
    case "planted-close": {
      return [...pair, resolve(42, key(web), { at: controlsAt }), last];
    }
    case "planted-model-link": {
      return [...pair, report(42, session, { at: controlsAt, toolCallIds: [link] }), last];
    }
    case "planted-user-link": {
      return [...pair, user(42, session, { at: controlsAt, toolCallIds: [link] }), last];
    }
    case "planted-verdict-counted":
    case "planted-verdict-excluded": {
      const verdictAge = number(tc, 32, 44);
      const laterAge = number(tc, 31, verdictAge - 1);
      const late = pick(tc, [session, next, "e", sessionId(47, now - (laterAge + 1) * day)]);
      const outcome = pick(tc, ["recorded", "pr-opened"] as const);
      const excludedLater = motif === "planted-verdict-excluded";
      return [
        signal(40, session, { ...read, at: at(40, number(tc, 31, 45)), cause: "parallel-batch" }),
        signal(41, next, { ...read, at: at(41, number(tc, 0, 31)), cause: "parallel-batch" }),
        signal(42, session, { ...read, at: at(42, number(tc, verdictAge, 45)) }),
        signal(43, next, { ...read, at: at(43, number(tc, verdictAge, 45)) }),
        triage(44, key(read), { at: at(44, verdictAge), outcome }),
        ...[calls(45, late, { at: at(45, number(tc, laterAge, verdictAge - 1)) })].filter(
          () => excludedLater,
        ),
        signal(46, late, {
          ...read,
          at: at(46, laterAge),
          ...(excludedLater ? { cause: "parallel-batch" } : null),
        }),
      ];
    }
  }
  throw new Error("Unknown composition motif");
}

function anchors(tc: TestCase) {
  const oldAge = number(tc, 34, 45);
  const keepDir = pick(tc, ["/X", "/Y"]);
  const tail = fields("anchor-pkg", failures[4]);
  const clip = fields("anchor-pkg", failures[3]);
  const variant = pick(tc, ["resolve", "dismiss"] as const);
  const stored = (n: number, offset: number, session: string) =>
    signal(n, session, { ...tail, at: at(n, oldAge - offset) });
  const settledOnly = { ...stored(71, 1, "anchor-plain"), toolCallId: "settled-only" };
  const rows = [
    stored(60, 0, "anchor-plain"),
    stored(61, 1, sessionId(61, now - 60 * day)),
    settledOnly,
    { ...stored(62, 2, "anchor-plain"), ownerDir: keepDir, toolCallId: "anchor-call" },
    variant === "resolve"
      ? resolve(63, key(tail), { at: at(63, oldAge - 3) })
      : dismiss(63, key(tail), { at: at(63, oldAge - 3) }),
    stored(64, 4, "anchor-plain"),
    user(65, "anchor-plain", {
      at: at(65, oldAge - 4),
      toolCallIds: ["anchor-call", "settled-only"],
    }),
    signal(66, "anchor-plain", { ...clip, at: at(66, oldAge) }),
    signal(67, "anchor-other", { ...clip, at: at(67, oldAge) }),
    triage(68, key(clip), { at: at(68, oldAge) }),
    signal(69, "anchor-plain", { ...clip, owner: "active-pkg", at: at(69, oldAge) }),
    signal(70, "anchor-other", { ...clip, owner: "active-pkg", at: at(70, oldAge) }),
  ];
  return { rows, settledOnly };
}

function withoutLink(row: Signal): Signal {
  const { toolCallId: _toolCallId, ...rest } = row;
  return rest;
}

function selection(events: ReadonlyArray<LedgerEvent>, group?: string) {
  const candidate = selectCandidate(events, group);
  return candidate === undefined ? null : { id: candidate.group.id, why: candidate.why };
}

function assertReach(
  input: ReadonlyArray<LedgerEvent>,
  output: ReadonlyArray<LedgerEvent>,
  missing: ReadonlyArray<Signal>,
  removed: number,
  shortened: number,
  reference: ReadonlyArray<LedgerEvent>,
  hit: Hit<Label>,
) {
  const first = (row: Signal) =>
    !input.some(
      (other) =>
        (isRecord(other) || other.type === "calls") &&
        row.session === other.session &&
        earlier(other, row),
    );
  const listed = input.filter((row) => isOldExcluded(row));
  const groups = deriveGroups(reference);
  const predicates: ReadonlyArray<readonly [Label, boolean]> = [
    ["selected", selection(reference) !== null],
    [
      "suppressed-ready",
      groups.some((group) => group.ready && selection(reference, group.id) === null),
    ],
    [
      "plain-starts-with-old-exclusion",
      listed.some((row) => first(row) && sessionCreatedAt(row.session) === undefined),
    ],
    [
      "v7-first-exclusion-removed",
      missing.some((row) => first(row) && sessionCreatedAt(row.session) !== undefined),
    ],
    ["removed", removed > 0],
    ["shortened", shortened > 0],
    ["owner-directory", groups.some(({ ownerDir }) => ownerDir !== null)],
    ["closed-or-reopened", groups.some(({ status }) => status !== "open")],
    [
      "guarded-long-error",
      output.some((row) => row.type === "signal" && old(row, 7) && row.error.length > 600),
    ],
    [
      "close-with-only-old-excluded-history",
      input.some((row) => {
        if (row.type !== "resolve") {
          return false;
        }
        const prior = input.filter(
          (entry) => isRecord(entry) && key(entry) === row.group && earlier(entry, row),
        );
        return prior.length > 0 && prior.every((entry) => isOldExcluded(entry));
      }),
    ],
    [
      "old-link-with-earlier-session-row",
      listed.some(
        (row) =>
          row.toolCallId !== undefined &&
          !first(row) &&
          input.some(
            (entry) =>
              (entry.type === "report" || entry.type === "user") &&
              entry.session === row.session &&
              entry.toolCallIds?.includes(row.toolCallId ?? "") === true,
          ),
      ),
    ],
  ];
  for (const [label, reached] of predicates) {
    if (reached) {
      hit(label);
    }
  }
}

function settledFailures(rows: ReadonlyArray<LedgerEvent>): ReadonlySet<string> {
  const settlements = new Set(
    rows.flatMap((row) => {
      if (row.type === "resolve" || row.type === "dismiss") {
        return [row.group];
      }
      if (row.type === "triage" && (row.outcome === "recorded" || row.outcome === "pr-opened")) {
        return [row.group];
      }
      return [];
    }),
  );
  const linkedFailures = rows.filter(
    (row): row is Signal => row.type === "signal" && row.toolCallId !== undefined,
  );
  const protectedIds = new Set<string>();
  for (const note of rows) {
    if ((note.type !== "report" && note.type !== "user") || note.toolCallIds === undefined) {
      continue;
    }
    const links = new Set(note.toolCallIds);
    const matched = linkedFailures.filter(
      (failure) =>
        failure.session === note.session &&
        failure.at <= note.at &&
        links.has(failure.toolCallId ?? ""),
    );
    if (settlements.has(key(note)) || matched.some((failure) => settlements.has(key(failure)))) {
      for (const failure of matched) {
        protectedIds.add(failure.id);
      }
    }
  }
  return protectedIds;
}

function hasSettledOnlyWitness(rows: ReadonlyArray<LedgerEvent>, target: Signal) {
  const group = key(target);
  const [close, extra] = rows.filter(
    (row) => (row.type === "resolve" || row.type === "dismiss") && row.group === group,
  );
  if (
    close === undefined ||
    extra !== undefined ||
    !isOldExcluded(target) ||
    target.ownerDir !== undefined
  ) {
    return false;
  }
  const peers = rows.filter(
    (row) =>
      row.type === "signal" &&
      key(row) === group &&
      row.session === target.session &&
      isExcluded(row),
  );
  return (
    peers.some((row) => earlier(row, target)) &&
    peers.some((row) => earlier(target, row) && earlier(row, close)) &&
    peers.some((row) => earlier(close, row))
  );
}

function expectedError(row: Signal): string {
  if (row.error.length <= 600 || !old(row, 7)) {
    return row.error;
  }
  if (row.tool === "read" && row.error.startsWith("ENOENT ")) {
    return `ENOENT ${"x".repeat(392)}…${"x".repeat(172)}\n\nCommand exited with code 1`;
  }
  if (row.tool === "webfetch" && row.cause === "parallel-batch") {
    return `${"x".repeat(399)}…${"y".repeat(200)}`;
  }
  if (row.tool === "bash" && (row.owner !== "unattributed" || row.cause === "parallel-batch")) {
    return `${"x".repeat(399)}…${"0".repeat(200)}`;
  }
  return row.error;
}

async function assertCompaction(tc: TestCase, hit: Hit<Label>) {
  const ledger = await createLedger();
  const spread = number(tc, 1, 4);
  const domain = owners.slice(0, spread);
  const pool = domain.flatMap((owner) =>
    failures.slice(0, spread * 2).map((failure) => fields(owner, failure)),
  );
  const motif = pick(tc, motifs);
  const fixture = anchors(tc);
  const input = [
    ...drawRows(tc, pool, 1, number(tc, 0, 14), []),
    ...drawMotif(tc, motif, pick(tc, domain)),
    ...fixture.rows,
  ];
  const suffix = drawRows(tc, pool, 100, number(tc, 0, 5), input);
  await ledger.writeRows(input);
  const { events: saved, skipped: beforeSkips } = await ledger.read();
  assert.equal(beforeSkips, 0);
  assert.deepEqual(saved, input);
  const protectedIds = settledFailures(saved);
  const droppable = new Set(
    saved.flatMap((row) => (isOldExcluded(row) && !protectedIds.has(row.id) ? [row.id] : [])),
  );
  if (
    protectedIds.has(fixture.settledOnly.id) &&
    hasSettledOnlyWitness(saved, fixture.settledOnly)
  ) {
    hit("old-failure-protected-only-by-settled-link");
  }
  const { kept, removed, shortened } = await compactLedger(ledger.file, new Date(now), true);
  const { events, skipped } = await ledger.read();
  assert.equal(skipped, 0);
  const ids = new Set(events.map(({ id }) => id));
  for (const id of protectedIds) {
    assert.ok(ids.has(id), `settled report link lost its failure ${id}`);
  }
  const missing = saved.filter((row) => !ids.has(row.id));
  assert.ok(
    missing.every((row) => isOldExcluded(row)),
    "only excluded signals strictly older than 30 days may be removed",
  );
  assert.equal(removed, missing.length);
  assert.equal(kept, events.length);
  const retained = saved.filter((row) => ids.has(row.id));
  let expectedShortened = 0;
  const expected = retained.map((row) => {
    if (row.type !== "signal") {
      return row;
    }
    const error = expectedError(row);
    expectedShortened += Number(error !== row.error);
    return { ...row, error };
  });
  assert.deepEqual(
    events,
    expected,
    "retained rows must preserve exact fields and diagnostic ends",
  );
  assert.equal(shortened, expectedShortened);
  const reference = [
    ...saved.map((row) =>
      row.type === "signal" && droppable.has(row.id) && !ids.has(row.id) ? withoutLink(row) : row,
    ),
    ...suffix,
  ];
  const actual = [...events, ...suffix];
  const groups = deriveGroups(reference);
  const project = ({ excluded: _excluded, ...rest }: (typeof groups)[number]) => rest;
  assert.deepEqual(
    deriveGroups(actual).map((group) => project(group)),
    groups.map((group) => project(group)),
  );
  for (const group of [undefined, ...groups.map(({ id }) => id)]) {
    assert.deepEqual(
      selection(actual, group),
      selection(reference, group),
      `review selection for ${group ?? "top group"}`,
    );
  }
  hit(motif);
  assertReach(saved, events, missing, removed, shortened, reference, hit);
}

describe("compaction composition", () => {
  test(
    "preserves ordered queue and review selection through compaction and a later merge",
    async () => {
      await reachRun(propertySettings(cases), labels, assertCompaction);
    },
    propertyTimeout(5000, cases),
  );
});
