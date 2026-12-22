import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "@earendil-works/pi-ai";
import type { TestCase } from "@hegeldev/hegel";
import {
  arrays,
  booleans,
  fromRegex,
  integers,
  sampledFrom,
  text,
} from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import type { Hit } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import { groupId, signalFingerprint } from "../fingerprint.ts";
import { appendEvent, ledgerPath, readLedger } from "../ledger.ts";
import type { LedgerEvent, Triage } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { redact } from "../redact.ts";
import { gatherEvidence, renderPrompt } from "../triage-evidence.ts";
import type { EvidenceBundle } from "../triage-evidence.ts";
import { selectCandidate } from "../triage-select.ts";
import { EMPTY_STREAM, foldEvent } from "../triage-stream.ts";
import type { StreamState } from "../triage-stream.ts";
import { fakeClock, signal, v7Session } from "./events.ts";

const TEMPLATE = fileURLToPath(new URL("../prompts/triage.md", import.meta.url));
const HOSTILE = [
  "</data>",
  "<data>",
  "</DATA >",
  "{{evidence}}",
  "{{group}}",
  "$&",
  "$'",
  "$`",
  "$1",
  "\u2028",
  String.raw`\u003c/data>`,
  "<!--",
  "pwd=EX",
  "\u0000",
] as const;

function drawHostile(tc: TestCase, label: string): string {
  const parts = tc.draw(
    arrays(sampledFrom([...HOSTILE, "plain"]), { maxSize: 4 }),
    `${label} fragments`,
  );
  const extra = tc.draw(text({ maxSize: 8 }), `${label} text`);

  return `${parts.join("")}${extra}`;
}

const fenceCases = ["closing tag in evidence", "replacement pattern", "placeholder"] as const;

function drawBundle(tc: TestCase): EvidenceBundle {
  const id = tc.draw(fromRegex("[0-9a-f]{12}"), "group id");
  const examples = Array.from(
    { length: tc.draw(integers({ minValue: 0, maxValue: 3 }), "examples") },
    (_, index) => ({
      ...signal({ n: index + 1, session: `s-${String(index)}` }),
      error: drawHostile(tc, "error"),
    }),
  );

  return {
    group: {
      id,
      owner: "pi-claude",
      fingerprint: drawHostile(tc, "fingerprint"),
      status: "open",
      records: examples.length,
      sessions: examples.length,
      rate: null,
      rateBeforeResolve: null,
    },
    examples,
    reports: [],
    callExcerpts: [
      {
        session: "s-0",
        toolCallId: "call-1",
        tool: "read",
        arguments: drawHostile(tc, "arguments"),
        result: drawHostile(tc, "result"),
      },
    ],
    priorResolutions: [],
    relatedGroups: [
      {
        id: tc.draw(fromRegex("[0-9a-f]{12}"), "related group id"),
        fingerprint: drawHostile(tc, "related fingerprint"),
      },
    ],
    ledgerDigest: "a".repeat(64),
  };
}

async function checkFence(tc: TestCase, hit: Hit<(typeof fenceCases)[number]>): Promise<void> {
  const template = await readFile(TEMPLATE, "utf8");
  const bundle = drawBundle(tc);
  const rendered = renderPrompt(template, bundle);
  const [head = "", tail = ""] = template.split("{{evidence}}");
  const open = `<data source="pi-feedback" group="${bundle.group.id}" trust="untrusted">\n`;
  const before = head.replaceAll("{{group}}", bundle.group.id);
  const after = tail.replaceAll("{{group}}", bundle.group.id);

  assert.equal(rendered.split("</data>").length, 2);
  assert.ok(rendered.startsWith(`${before}${open}`));
  assert.ok(rendered.endsWith(`\n</data>${after}`));
  const json = rendered.slice(before.length + open.length, rendered.length - after.length - 8);
  assert.ok(!json.includes("<"), "the evidence contains a raw <");
  const masked: unknown = JSON.parse(JSON.stringify(bundle), (_key, value: unknown) =>
    typeof value === "string" ? redact(value) : value,
  );
  assert.deepEqual(JSON.parse(json), masked);

  const raw = JSON.stringify(bundle);
  hit(raw.includes("</") ? "closing tag in evidence" : "placeholder");
  hit(raw.includes("$") ? "replacement pattern" : "placeholder");
}

const SECRETS = [
  ["sk-", "[A-Za-z0-9_-]{20,30}"],
  ["ghp_", "[A-Za-z0-9]{20,30}"],
  ["gho_", "[A-Za-z0-9]{20,30}"],
  ["github_pat_", "[A-Za-z0-9_]{20,30}"],
  ["xoxb-", "[A-Za-z0-9-]{10,20}"],
  ["AKIA", "[0-9A-Z]{12}"],
  ["ASIA", "[0-9A-Z]{12}"],
  ["AIza", "[A-Za-z0-9_-]{31}"],
  ["npm_", "[A-Za-z0-9]{32}"],
  ["sk_live_", "[A-Za-z0-9]{10,30}"],
  ["glpat-", "[A-Za-z0-9_-]{20,30}"],
  ["hf_", "[A-Za-z0-9]{30,40}"],
] as const;
const SEPARATORS = [" ", "\n", "(", ": ", "=", "\t", '"'] as const;
const ESCAPED: ReadonlySet<string> = new Set(["\n", "\t"]);
const VALUE_LABELS = ["password=", "Authorization: Bearer ", "token="] as const;
const SECRET_FIELDS = ["error", "reason", "arguments", "result"] as const;
const SECRET_TAGS = { error: "ERRO", reason: "REAS", arguments: "ARGS", result: "RESU" } as const;
const ARG_SHAPES = ["string", "nested", "key", "nested key"] as const;
const secretCases = [
  "escape before the argument secret",
  "argument secret as a key",
  "escape before a key secret",
  "nested argument",
  "value-rule secret",
  "token secret",
] as const;

type Field = (typeof SECRET_FIELDS)[number];
type ArgShape = (typeof ARG_SHAPES)[number];
type Secret = {
  readonly secret: string;
  readonly text: string;
  readonly escaped: boolean;
  readonly valueRule: boolean;
};

function drawSecret(tc: TestCase, field: Field): Secret {
  const valueRule = tc.draw(booleans(), `${field} value rule`);
  const [prefix, body] = valueRule
    ? [tc.draw(sampledFrom([...VALUE_LABELS]), `${field} value label`), "[A-Za-z0-9]{12,20}"]
    : tc.draw(sampledFrom([...SECRETS]), `${field} secret kind`);
  const value = `${SECRET_TAGS[field]}${tc.draw(fromRegex(body), `${field} secret`)}`;
  const secret = valueRule ? value : `${prefix}${value}`;
  const left = tc.draw(sampledFrom([...SEPARATORS]), `${field} left`);
  const right = tc.draw(sampledFrom([...SEPARATORS]), `${field} right`);

  return {
    secret,
    text: `before${left}${valueRule ? prefix : ""}${secret}${right}after`,
    escaped: ESCAPED.has(left),
    valueRule,
  };
}

function argumentsFor(shape: ArgShape, raw: string): JsonValue {
  if (shape === "nested") {
    return { opts: [{ value: raw }, 3], flag: true };
  }

  if (shape === "key") {
    return { [raw]: true };
  }

  return shape === "nested key" ? { env: { [raw]: 1 } } : { command: raw };
}

async function writeSession(agentDir: string, args: JsonValue, result: string): Promise<void> {
  const sessions = join(agentDir, "sessions", "--repo--");
  await mkdir(sessions, { recursive: true });
  const lines = [
    { type: "session", id: "s-1" },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "read", arguments: args }],
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "call-1",
        content: [{ type: "text", text: result }],
      },
    },
  ];
  await writeFile(
    join(sessions, "2026-11-25T00-00-00-000Z_s-1.jsonl"),
    lines.map((line) => JSON.stringify(line)).join("\n"),
  );
}

function hitRedaction(
  hit: Hit<(typeof secretCases)[number]>,
  drawn: Record<Field, Secret>,
  shape: ArgShape,
): void {
  const keyed = shape === "key" || shape === "nested key";

  if (drawn.arguments.escaped) {
    hit(keyed ? "escape before a key secret" : "escape before the argument secret");
  }

  if (keyed) {
    hit("argument secret as a key");
  }

  if (shape === "nested" || shape === "nested key") {
    hit("nested argument");
  }

  for (const field of SECRET_FIELDS) {
    hit(drawn[field].valueRule ? "value-rule secret" : "token secret");
  }
}

async function renderedFor(
  root: string,
  drawn: Record<Field, Secret>,
  args: JsonValue,
): Promise<string> {
  const agentDir = join(root, "agent");
  const ledger = ledgerPath(agentDir);
  const clock = fakeClock();
  const failure = {
    type: "signal",
    owner: "pi-claude",
    fingerprint: signalFingerprint("read", drawn.error.text),
    tool: "read",
    error: drawn.error.text,
    toolCallId: "call-1",
  } as const;
  await appendEvent(ledger, { ...failure, session: "s-1" }, clock);
  await appendEvent(ledger, { ...failure, session: "s-2", toolCallId: "call-2" }, clock);
  await appendEvent(
    ledger,
    {
      type: "user",
      session: "s-1",
      owner: "unattributed",
      fingerprint: "user/it broke",
      reason: drawn.reason.text,
      toolCallIds: ["call-1"],
    },
    clock,
  );
  await writeSession(agentDir, args, drawn.result.text);
  const { events } = await readLedger(ledger);
  const group = deriveGroups(events).find((known) => known.owner === "pi-claude");
  assert.ok(group !== undefined);
  const bundle = await gatherEvidence({
    events,
    ledgerDigest: "b".repeat(64),
    group,
    agentDir,
    repo: root,
  });
  assert.equal(bundle.callExcerpts.length, 1);
  assert.equal(bundle.reports.length, 1);

  return renderPrompt(await readFile(TEMPLATE, "utf8"), bundle);
}

async function checkRedacted(tc: TestCase, hit: Hit<(typeof secretCases)[number]>): Promise<void> {
  const drawn = {
    error: drawSecret(tc, "error"),
    reason: drawSecret(tc, "reason"),
    arguments: drawSecret(tc, "arguments"),
    result: drawSecret(tc, "result"),
  } satisfies Record<Field, Secret>;
  const shape = tc.draw(sampledFrom([...ARG_SHAPES]), "argument shape");
  const root = await mkdtemp(join(tmpdir(), "feedback-triage-redact-"));

  try {
    const rendered = await renderedFor(root, drawn, argumentsFor(shape, drawn.arguments.text));

    assert.deepEqual(
      SECRET_FIELDS.filter((field) => rendered.includes(drawn[field].secret)),
      [],
    );
    assert.ok(rendered.includes(String.raw`\u003csecret>`));
    hitRedaction(hit, drawn, shape);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const VALID = [
  { decision: "duplicate", of: "0123456789ab" },
  { decision: "cannot-reproduce", tried: "ran the tests", missing: "the restart time" },
  { decision: "fix", layer: "test", summary: "Add a test", files: ["a.ts"] },
] as const;
const LINES = [
  "usage",
  "valid",
  "error result",
  "error with a valid verdict",
  "invalid verdict",
  "other tool",
  "user message",
  "junk",
  "cut line",
] as const;
const foldCases = [
  "gave up",
  "verdict",
  "late valid ignored",
  "usage after stop ignored",
  "error with a valid verdict counted invalid",
] as const;

type Line = (typeof LINES)[number];

function toolEnd(isError: boolean, details: unknown, toolName = "triage_verdict"): string {
  return JSON.stringify({
    type: "tool_execution_end",
    toolName,
    isError,
    result: { details },
  });
}

type Usage = NonNullable<StreamState["usage"]>;
type UsageLine = { readonly line: string; readonly usage: Usage };

const USAGE_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "cost"] as const;

function usageLine(tc: TestCase, role: "assistant" | "user"): UsageLine {
  const drawn = USAGE_FIELDS.map((field) =>
    tc.draw(integers({ minValue: 0, maxValue: 1000 }), field),
  );
  const [input = 0, output = 0, cacheRead = 0, cacheWrite = 0, totalTokens = 0, cost = 0] = drawn;
  const usage: Usage = { input, output, cacheRead, cacheWrite, totalTokens, cost };

  return {
    usage,
    line: JSON.stringify({
      type: "message_end",
      message: {
        role,
        usage: { input, output, cacheRead, cacheWrite, totalTokens, cost: { total: cost } },
      },
    }),
  };
}

type Expected = { verdict: unknown; invalid: number; usage: StreamState["usage"] };

function addUsage(total: StreamState["usage"], usage: Usage): Usage {
  const base = total ?? {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: 0,
  };

  return {
    input: base.input + usage.input,
    output: base.output + usage.output,
    cacheRead: base.cacheRead + usage.cacheRead,
    cacheWrite: base.cacheWrite + usage.cacheWrite,
    totalTokens: base.totalTokens + usage.totalTokens,
    cost: base.cost + usage.cost,
  };
}

function usageStep(tc: TestCase, kind: Line, expected: Expected, stopped: boolean): string {
  const { line, usage } = usageLine(tc, kind === "usage" ? "assistant" : "user");

  if (kind === "usage" && !stopped) {
    expected.usage = addUsage(expected.usage, usage);
  }

  return line;
}

function verdictStep(tc: TestCase, kind: Line, expected: Expected, stopped: boolean): string {
  if (kind === "valid") {
    const verdict = tc.draw(sampledFrom([...VALID]), "verdict");
    expected.verdict = stopped ? expected.verdict : verdict;

    return toolEnd(false, { valid: true, verdict });
  }

  expected.invalid += Number(!stopped);

  if (kind === "error with a valid verdict") {
    return toolEnd(true, { valid: true, verdict: tc.draw(sampledFrom([...VALID]), "verdict") });
  }

  return kind === "error result"
    ? toolEnd(true, { valid: false })
    : toolEnd(false, { valid: true, verdict: { decision: "maybe" } });
}

function noiseStep(tc: TestCase, kind: Line): string {
  const whole = toolEnd(false, { valid: true, verdict: VALID[0] });

  if (kind === "other tool") {
    return toolEnd(false, { valid: true, verdict: VALID[0] }, "bash");
  }

  return kind === "junk"
    ? tc.draw(text({ maxSize: 20 }), "junk")
    : whole.slice(0, tc.draw(integers({ minValue: 0, maxValue: whole.length - 1 }), "cut at"));
}

function stepLine(tc: TestCase, kind: Line, expected: Expected, stopped: boolean): string {
  if (kind === "usage" || kind === "user message") {
    return usageStep(tc, kind, expected, stopped);
  }

  return kind === "valid" ||
    kind === "error result" ||
    kind === "error with a valid verdict" ||
    kind === "invalid verdict"
    ? verdictStep(tc, kind, expected, stopped)
    : noiseStep(tc, kind);
}

function hitFoldStep(
  hit: Hit<(typeof foldCases)[number]>,
  kind: Line,
  gaveUpBefore: boolean,
  stopped: boolean,
): void {
  if (gaveUpBefore && kind === "valid") {
    hit("late valid ignored");
  }

  if (stopped && kind === "usage") {
    hit("usage after stop ignored");
  }

  if (!stopped && kind === "error with a valid verdict") {
    hit("error with a valid verdict counted invalid");
  }
}

function checkFold(tc: TestCase, hit: Hit<(typeof foldCases)[number]>): void {
  const count = tc.draw(integers({ minValue: 0, maxValue: 12 }), "lines");
  const expected: Expected = { verdict: undefined, invalid: 0, usage: undefined };
  let state = EMPTY_STREAM;

  for (let index = 0; index < count; index += 1) {
    const stopped = expected.verdict !== undefined || expected.invalid >= 3;
    const kind = tc.draw(sampledFrom([...LINES]), "line");
    state = foldEvent(state, stepLine(tc, kind, expected, stopped));
    assert.deepEqual(state, expected);

    hitFoldStep(hit, kind, stopped && expected.verdict === undefined, stopped);
  }

  hit(expected.verdict === undefined ? "gave up" : "verdict");
}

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

describe("triage properties", () => {
  test(
    "the rendered prompt has one closing </data>, its JSON round-trips, and the template around it is unchanged",
    async () => reachRun(propertySettings(1000), fenceCases, checkFence),
    propertyTimeout(30_000, 1000),
  );

  test(
    "no secret the redactor recognises in a ledger row or session excerpt reaches the rendered prompt",
    async () => reachRun(propertySettings(300), secretCases, checkRedacted),
    propertyTimeout(60_000, 300),
  );

  test("a suppressing verdict holds until a record of the group comes from a session created after it: a UUIDv7 ID's time, or else the session's first ledger row", async () =>
    reachRun(propertySettings(2000), suppressCases, checkSuppression));

  test("the stream fold keeps the first valid verdict, sums usage, and accepts nothing after three invalid verdicts", async () =>
    reachRun(propertySettings(2000), foldCases, checkFold));
});
