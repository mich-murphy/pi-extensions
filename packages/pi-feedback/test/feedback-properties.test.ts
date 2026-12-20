import assert from "node:assert/strict";
import { appendFile, mkdir, readFile, rmdir } from "node:fs/promises";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { stateful } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, integers, sampledFrom, tuples } from "@hegeldev/hegel/generators";
import { Schema } from "effect";
import { describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import type { Hit } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import { registerFeedback } from "../feedback.ts";
import { readLedger } from "../ledger.ts";
import { fakePi } from "./fake-pi.ts";
import { FEEDBACK_TOOL } from "./names.ts";
import {
  faultNextWrites,
  holdNextCallWrite,
  reportParams,
  summedCalls,
  withBlockedAppend,
  withFeedback,
} from "./property-fixture.ts";

type Fixture = Parameters<Parameters<typeof withFeedback>[0]>[0];
const signalCases = ["success", "self", "failure", "unwritable", "empty"] as const;

async function blockLedger(file: string, action: () => Promise<void>) {
  await mkdir(file, { recursive: true });
  try {
    await action();
  } finally {
    await rmdir(file);
  }
}

async function checkSignals(tc: TestCase, hit: Hit<(typeof signalCases)[number]>) {
  const variant = tc.draw(sampledFrom(signalCases), "first result");
  const words = tc.draw(
    arrays(sampledFrom(["error Alpha", "%j", "Beta"]), { minSize: 1, maxSize: 5 }),
    "extra text parts",
  );
  const text = ["Error repeated", ...words, "Error repeated"];
  const content = text.flatMap((part) => [
    { type: "image" as const, data: "", mimeType: "image/png" },
    { type: "text" as const, text: part },
  ]);
  await withFeedback(async ({ pi, ledger }) => {
    const fire = async () =>
      pi.emitEnd({
        type: "tool_execution_end",
        toolCallId: "attempt",
        toolName: variant === "self" ? FEEDBACK_TOOL : "bash",
        isError: variant !== "success",
        result: { content: variant === "empty" ? [] : content },
      });
    if (variant === "unwritable") {
      await blockLedger(ledger, fire);
    } else {
      await fire();
    }
    await pi.end("bash", true, "Recovered");
    await pi.command("on");
    const { events, skipped } = await readLedger(ledger);
    const errors = {
      success: [],
      self: [],
      failure: [text.join("\n")],
      unwritable: [],
      empty: [""],
    };
    expect(
      events.map((event) => (event.type === "signal" ? event.error : event.type)),
    ).toStrictEqual([...errors[variant], "Recovered"]);
    expect(skipped).toBe(0);
    const notice = pi.notifications.at(-1)?.message ?? "";
    expect(notice.includes("1 tool errors could not be written")).toBe(variant === "unwritable");
  });
  hit(variant);
}

const reportCases = [
  "parallel duplicate",
  "duplicate after several reports",
  "failed retry",
  "off",
  "session switch",
] as const;

type ReportState = Fixture & {
  readonly reports: Map<string, Set<number>>;
  session: string;
  enabled: boolean;
  saved: number;
};

function modelStatus(enabled: boolean, keys: ReadonlySet<number>, id: number, fail: boolean) {
  if (!enabled) {
    return "off";
  }
  if (keys.has(id)) {
    return "duplicate";
  }
  return fail ? "failed" : "recorded";
}

async function attempt(state: ReportState, id: number, parallel = false, fail = false) {
  const keys = state.reports.get(state.session) ?? new Set<number>();
  state.reports.set(state.session, keys);
  const status = modelStatus(state.enabled, keys, id, fail);
  const summary = `Issue ${id}`;
  const submit = async () => {
    const first = state.pi.call({ ...reportParams, summary });
    const replies = parallel
      ? await Promise.all([
          first,
          state.pi.call({ ...reportParams, summary: `  ${summary.toUpperCase()}   ` }),
        ])
      : [await first];
    expect(replies.map((reply) => reply.structuredContent.status)).toStrictEqual(
      parallel ? [status, status === "recorded" ? "duplicate" : status] : [status],
    );
  };
  if (fail) {
    await withBlockedAppend(state.ledger, submit);
  } else {
    await submit();
  }
  if (status === "recorded") {
    keys.add(id);
    state.saved += 1;
  }
  expect(state.pi.notes.filter((note) => note.customType === "feedback-report")).toHaveLength(
    state.saved,
  );
  return status;
}

const reportMachine: stateful.StateMachine<ReportState> = {
  rules: {
    file: async (tc, state) => {
      await attempt(
        state,
        tc.draw(integers({ minValue: 0, maxValue: 6 }), "issue"),
        tc.draw(booleans(), "parallel"),
      );
    },
    switchSession: (_tc, state) => {
      state.session = state.session === "a" ? "b" : "a";
      state.pi.useSession(state.session);
      state.pi.start("resume");
      state.enabled = true;
    },
    toggle: async (_tc, state) => {
      await state.pi.command(state.enabled ? "off" : "on");
      state.enabled = !state.enabled;
    },
  },
};

async function driveReports(
  tc: TestCase,
  state: ReportState,
  variant: (typeof reportCases)[number],
) {
  const start = tc.draw(integers({ minValue: 0, maxValue: 8 }), "first issue");
  if (variant === "duplicate after several reports" || variant === "failed retry") {
    for (let n = start; n < start + 4; n++) {
      await attempt(state, n);
    }
    if (variant === "failed retry") {
      assert.equal(await attempt(state, start + 4, false, true), "failed");
    }
    assert.equal(await attempt(state, start + 4), "recorded");
    assert.equal(await attempt(state, start + 4, true), "duplicate");
    assert.equal(await attempt(state, start + 5), "recorded");
  } else if (variant === "session switch") {
    await attempt(state, start);
    state.session = "b";
    state.pi.useSession("b");
    assert.equal(await attempt(state, start), "recorded");
  } else if (variant === "off") {
    await state.pi.command("off");
    state.enabled = false;
    assert.equal(await attempt(state, start), "off");
  } else {
    await attempt(state, start, true);
  }
  await stateful.runAsync(tc, reportMachine, state, { stepCount: 4 });
}

async function checkReports(tc: TestCase, hit: Hit<(typeof reportCases)[number]>) {
  const variant = tc.draw(sampledFrom(reportCases), "report scenario");
  await withFeedback(async (fixture) => {
    fixture.pi.useSession("a");
    const state: ReportState = {
      ...fixture,
      reports: new Map(),
      session: "a",
      enabled: true,
      saved: 0,
    };
    await driveReports(tc, state, variant);
    const { events, skipped } = await readLedger(fixture.ledger);
    expect(skipped).toBe(0);
    expect(events).toHaveLength(state.saved);
    const actual = events.flatMap((event) =>
      event.type === "report" ? [`${event.session}: ${event.summary}`] : [],
    );
    const expected = [...state.reports].flatMap(([session, ids]) =>
      [...ids].map((id) => `${session}: Issue ${id}`),
    );
    expect(actual.toSorted()).toStrictEqual(expected.toSorted());
  });
  hit(variant);
}

const sharedReportReach = [
  "repeat through the same registration",
  "repeat through the other registration",
  "repeat after restart",
  "failed append then retry",
] as const;

type RegistrationSlot = 0 | 1;
type ReportWriter = { readonly slot: RegistrationSlot; readonly pi: Fixture["pi"] };
type SharedReportHit = Hit<(typeof sharedReportReach)[number]>;

function hitRepeat(hit: SharedReportHit, previous: ReportWriter, current: ReportWriter) {
  if (previous.slot !== current.slot) {
    hit("repeat through the other registration");
  } else if (previous.pi === current.pi) {
    hit("repeat through the same registration");
  } else {
    hit("repeat after restart");
  }
}

async function checkSharedReports(tc: TestCase, hit: SharedReportHit) {
  const steps = tc.draw(
    arrays(
      tuples(
        sampledFrom(["report", "restart then report", "fail then retry"] as const),
        sampledFrom([0, 1] as const),
        sampledFrom(["a", "b"]),
        integers({ minValue: 0, maxValue: 3 }),
      ),
      { minSize: 2, maxSize: 12 },
    ),
    "operation, registration, session and issue",
  );
  await withFeedback(async ({ root, ledger, pi, settings }) => {
    const register = () => {
      const fresh = fakePi(root, settings.agentDir, pi.sessionManager);
      registerFeedback(fresh.pi, settings);
      return fresh;
    };
    const registrations: [Fixture["pi"], Fixture["pi"]] = [pi, register()];
    const saved = new Map<string, ReportWriter>();

    for (const [operation, slot, session, id] of steps) {
      if (pi.sessionManager.getSessionId() !== session) {
        pi.useSession(session);
      }
      if (operation === "restart then report") {
        registrations[slot] = register();
      }
      const current = { slot, pi: registrations[slot] };
      const summary = `Issue ${id}`;
      const key = `${session}: ${summary}`;
      const previous = saved.get(key);
      const submit = async () => {
        const reply = await current.pi.call({ ...reportParams, summary });
        return reply.structuredContent.status;
      };

      if (previous !== undefined) {
        assert.equal(await submit(), "duplicate");
        hitRepeat(hit, previous, current);
        continue;
      }
      if (operation === "fail then retry") {
        await withBlockedAppend(ledger, async () => {
          assert.equal(await submit(), "failed");
        });
        hit("failed append then retry");
      }
      await expect(submit()).resolves.toBe("recorded");
      saved.set(key, current);
    }

    const { events, skipped } = await readLedger(ledger);
    expect(skipped).toBe(0);
    expect(
      events.map((event) => {
        assert.equal(event.type, "report");
        return `${event.session}: ${event.summary}`;
      }),
    ).toStrictEqual([...saved.keys()]);
  });
}

async function assertRecordedAfterTornRow(
  terminated: boolean,
  chooseCut: (rowBytes: number) => number,
) {
  await withFeedback(async ({ root, ledger, pi, settings }) => {
    pi.useSession("prefix");
    await expect(pi.call({ ...reportParams, summary: "Earlier report 🌱" })).resolves.toMatchObject(
      {
        structuredContent: { status: "recorded" },
      },
    );
    const prefix = await readFile(ledger);
    const cut = chooseCut(prefix.length - Buffer.byteLength("\n"));
    await appendFile(ledger, prefix.subarray(0, cut));
    if (terminated) {
      await appendFile(ledger, "\n");
    }

    const session = "next";
    pi.useSession(session);
    const noteCount = pi.notes.length;
    const first = await pi.call(reportParams);
    const notesBeforeRetry = pi.notes
      .slice(noteCount)
      .filter((note) => note.customType === "feedback-report").length;
    const { events } = await readLedger(ledger);
    const readableReports = events.flatMap((event) =>
      event.type === "report" && event.session === session
        ? [{ kind: event.kind, component: event.component, summary: event.summary }]
        : [],
    );
    const firstStatus = first.structuredContent.status;
    if (!terminated && firstStatus === "failed" && notesBeforeRetry === 0) {
      return;
    }

    const resumed = fakePi(root, settings.agentDir, pi.sessionManager);
    registerFeedback(resumed.pi, settings);
    const retry = await resumed.call(reportParams);
    const { kind, component, summary } = reportParams;
    expect({
      firstStatus,
      notesBeforeRetry,
      readableReports,
      retryStatus: retry.structuredContent.status,
    }).toStrictEqual({
      firstStatus: "recorded",
      notesBeforeRetry: 1,
      readableReports: [{ kind, component, summary }],
      retryStatus: "duplicate",
    });
  });
}

const textFields = ["component", "summary", "expected", "actual", "workaround"] as const;
const schemaFields = [...textFields, "kind", "impact"] as const;
const choices = {
  kind: [
    "tool_error",
    "confusing_instruction",
    "missing_capability",
    "unexpected_behavior",
    "workaround",
  ],
  impact: ["slowed", "blocked"],
};

function schemaInput(tc: TestCase, field: (typeof schemaFields)[number]) {
  const args = { ...reportParams, workaround: "", [field]: undefined };
  const omitted = tc.draw(booleans(), "omitted field");
  if (omitted) {
    const { [field]: _omitted, ...rest } = args;
    return { args: rest, valid: field === "workaround" };
  }
  if (field === "kind" || field === "impact") {
    const value = tc.draw(sampledFrom([...choices[field], "not-a-choice"]), "enum variant");
    return { args: { ...args, [field]: value }, valid: value !== "not-a-choice" };
  }
  const max = field === "component" || field === "summary" ? 200 : 1000;
  const length = tc.draw(sampledFrom([0, 1, max - 1, max, max + 1]), "code point count");
  const symbol = tc.draw(sampledFrom(["x", "🌱"]), "code point");
  return {
    args: { ...args, [field]: symbol.repeat(length) },
    valid: length <= max && (length > 0 || field === "expected" || field === "workaround"),
  };
}

async function checkSchema() {
  return withFeedback(async ({ pi }) => {
    pi.start("startup");
    const [tool] = pi.tools;
    assert.ok(tool);
    await reachRun(propertySettings(), schemaFields, (tc, hit) => {
      const field = tc.draw(sampledFrom(schemaFields), "advertised field");
      const { args, valid } = schemaInput(tc, field);
      const validate = () =>
        Schema.decodeUnknownSync(Schema.JsonObject)(
          validateToolArguments(tool, {
            id: "validation",
            type: "toolCall",
            name: tool.name,
            arguments: args,
          }),
        );
      if (valid) {
        assert.deepEqual(validate(), args);
      } else {
        assert.throws(validate, /Validation failed/u);
      }
      hit(field);
    });
  });
}

const headers = ["self", "uuid", "filename", "malformed", "missing", "mismatch"] as const;

async function checkLineage(tc: TestCase, hit: Hit<(typeof headers)[number]>) {
  const kind = tc.draw(sampledFrom(headers), "header class");
  const n = tc.draw(integers({ minValue: 1, maxValue: 999 }), "session suffix");
  const sep = tc.draw(sampledFrom(["/", "\\", "/\\"]), "filename separators");
  const parent = `01a1e335-0775-7abc-8123-${String(n).padStart(12, "0")}`;
  const session = `child-${n}`;
  const path = `${sep}synthetic-parent-location${sep}2026-12-01T04-12-21-030Z_${parent}.jsonl`;
  const refs = {
    self: undefined,
    uuid: parent,
    filename: path,
    malformed: `x${path}.extra`,
    missing: undefined,
    mismatch: path,
  };
  const expected = {
    self: session,
    uuid: parent,
    filename: parent,
    malformed: undefined,
    missing: undefined,
    mismatch: undefined,
  };
  await withFeedback(async ({ pi, ledger }) => {
    const parentSession = refs[kind];
    pi.sessionManager.newSession(
      parentSession === undefined ? { id: session } : { id: session, parentSession },
    );
    const header = pi.sessionManager.getHeader();
    assert.ok(header);
    if (kind === "missing" || kind === "mismatch") {
      vi.spyOn(pi.sessionManager, "getHeader").mockReturnValue(
        kind === "missing" ? null : { ...header, id: "old-session" },
      );
    }
    await pi.call(reportParams);
    await pi.end("bash", true, "Synthetic failure");
    const { events } = await readLedger(ledger);
    expect(events.map((event) => event.type)).toStrictEqual(["report", "signal"]);
    for (const event of events) {
      expect(event).toHaveProperty("session", session);
      assert.ok(event.type === "report" || event.type === "signal");
      expect(event.parentOrSelf).toBe(expected[kind]);
      expect(Object.hasOwn(event, "parentOrSelf")).toBe(expected[kind] !== undefined);
    }
    await expect(readFile(ledger, "utf8")).resolves.not.toContain("synthetic-parent-location");
  });
  hit(kind);
}

const countCases = [
  "landed fault",
  "lost fault",
  "session switch",
  "failure",
  "shutdown landed fault",
  "shutdown lost fault",
  "late completion",
  "overlap with late completion",
] as const;
const FLUSH_FAULTS = ["none", "landed", "lost"] as const;

async function flushWith(flush: () => Promise<void>, fault: (typeof FLUSH_FAULTS)[number]) {
  if (fault === "none") {
    await flush();
    return undefined;
  }
  const restore = await faultNextWrites(fault, 1);
  let injected: number;
  try {
    await flush();
  } finally {
    injected = restore();
  }
  return injected > 0 ? fault : undefined;
}

type CountModel = Map<string, { calls: number; failures: number }>;

function updateCounts(expected: CountModel, session: string, tool: string, failed: boolean) {
  const key = `${session} ${tool}`;
  const known = expected.get(key) ?? { calls: 0, failures: 0 };
  expected.set(key, { calls: known.calls + 1, failures: known.failures + Number(failed) });
}

async function finishDuringShutdown(
  pi: Fixture["pi"],
  late: ReadonlyArray<readonly [string, boolean]>,
  overlap: boolean,
  fault: (typeof FLUSH_FAULTS)[number],
) {
  const hold = await holdNextCallWrite(fault === "none" ? undefined : fault);
  for (const [index, [tool]] of late.entries()) {
    pi.nestedStart("parent", `late-${index}`, tool, {});
  }
  const first = pi.shutdown();
  const joined = overlap ? pi.shutdown() : first;
  try {
    await hold.entered;
    for (const [index, [tool, failed]] of late.entries()) {
      await pi.nestedEnd("parent", `late-${index}`, tool, failed, "late tool result");
    }
  } finally {
    hold.release();
    await Promise.all([first, joined]);
    hold.restore();
  }
}

async function finishCountRun(
  tc: TestCase,
  hit: Hit<(typeof countCases)[number]>,
  pi: Fixture["pi"],
  expected: CountModel,
  session: string,
) {
  const fault = tc.draw(sampledFrom(FLUSH_FAULTS), "shutdown flush fault");
  const overlap = tc.draw(booleans(), "overlapping shutdown");
  const late = tc.draw(
    arrays(tuples(sampledFrom(["read", "bash"]), booleans()), { maxSize: 4 }),
    "late results",
  );
  if (late.length === 0) {
    const injected = await flushWith(async () => {
      const first = pi.shutdown();
      await Promise.all([first, overlap ? pi.shutdown() : first]);
    }, fault);
    if (injected !== undefined) {
      hit(`shutdown ${injected} fault`);
    }
    return;
  }
  await pi.end("read", false, "gate the shutdown write", "gated");
  updateCounts(expected, session, "read", false);
  await finishDuringShutdown(pi, late, overlap, fault);
  for (const [tool, failed] of late) {
    updateCounts(expected, session, tool, failed);
  }
  hit(overlap ? "overlap with late completion" : "late completion");
  if (fault !== "none") {
    hit(`shutdown ${fault} fault`);
  }
}

async function checkCallCounts(tc: TestCase, hit: Hit<(typeof countCases)[number]>) {
  await withFeedback(async ({ pi, ledger }) => {
    const expected: CountModel = new Map();
    let session = pi.sessionManager.getSessionId();
    const steps = tc.draw(
      arrays(sampledFrom(["call", "flush", "switch"] as const), { maxSize: 14 }),
      "steps",
    );
    const shutdownAt = tc.draw(integers({ minValue: 0, maxValue: steps.length }), "shutdown point");
    for (const [index, step] of steps.slice(0, shutdownAt).entries()) {
      if (step === "call") {
        const tool = tc.draw(sampledFrom(["read", "bash"]), "tool");
        const failed = tc.draw(booleans(), "failed");
        await pi.end(tool, failed, "ENOENT: no such file", `call-${String(index)}`);
        updateCounts(expected, session, tool, failed);
        if (failed) {
          hit("failure");
        }
      } else if (step === "flush") {
        const fault = tc.draw(sampledFrom(FLUSH_FAULTS), "flush fault");
        const injected = await flushWith(pi.runEnd, fault);
        if (injected !== undefined) {
          hit(`${injected} fault`);
        }
      } else {
        session = `session-${String(index)}`;
        pi.useSession(session);
        hit("session switch");
      }
    }
    await finishCountRun(tc, hit, pi, expected, session);
    const { events } = await readLedger(ledger);
    assert.deepEqual(
      summedCalls(events),
      new Map([...expected].toSorted(([a], [b]) => a.localeCompare(b))),
    );
  });
}

describe("feedback properties", () => {
  test(
    "records only eligible failed results, preserving repeated text and recovering from write faults",
    async () => reachRun(propertySettings(80), signalCases, checkSignals),
    propertyTimeout(5000, 80),
  );

  test(
    "models session reports, normalized duplicates, overlapping calls and retries",
    async () => reachRun(propertySettings(80), reportCases, checkReports),
    propertyTimeout(5000, 80),
  );

  test(
    "after shutdown, calls rows sum to all calls and failures made despite transient write faults",
    async () => reachRun(propertySettings(80), countCases, checkCallCounts),
    propertyTimeout(5000, 80),
  );

  test(
    "matches session report status and rows across registrations and restarts",
    async () => reachRun(propertySettings(80), sharedReportReach, checkSharedReports),
    propertyTimeout(5000, 80),
  );

  test.each([true, false])(
    "feedback-recorded-means-readable after a torn row (final newline: %s)",
    async (terminated) => {
      await reachRun(propertySettings(80), [], async (tc) =>
        assertRecordedAfterTornRow(terminated, (rowBytes) =>
          tc.draw(integers({ minValue: 1, maxValue: rowBytes - 1 }), "torn row bytes"),
        ),
      );
    },
    propertyTimeout(5000, 80),
  );

  test("feedback-recorded-means-readable after a lone opening brace", async () => {
    await assertRecordedAfterTornRow(false, () => 1);
  });

  test(
    "stores only safe direct lineage from the current header in each record type",
    async () => reachRun(propertySettings(80), headers, checkLineage),
    propertyTimeout(5000, 80),
  );

  test("does not write a second copy when the session note fails after a saved report", async () => {
    await withFeedback(async ({ pi, ledger }) => {
      pi.failAppends(new Error("synthetic note fault"));
      await expect(pi.call(reportParams)).resolves.toMatchObject({
        structuredContent: { status: "recorded" },
      });
      await expect(readLedger(ledger)).resolves.toMatchObject({
        events: [expect.objectContaining({ type: "report" })],
      });
      pi.failAppends(undefined);
      await expect(pi.call(reportParams)).resolves.toMatchObject({
        structuredContent: { status: "duplicate" },
      });
      expect(pi.notes).toHaveLength(0);
      await pi.command("off");
      expect(pi.notifications.at(-1)?.message).toContain(
        "1 feedback notes could not be added to the session.",
      );
      await expect(readLedger(ledger)).resolves.toMatchObject({
        events: [expect.objectContaining({ type: "report" })],
      });
    });
  });

  test("remembers a redacted report after re-registering without a session note", async () => {
    await withFeedback(async ({ root, pi, settings, ledger }) => {
      const params = { ...reportParams, component: "password=Z", summary: "Rejected password=Z" };
      pi.failAppends(new Error("synthetic note fault"));
      await pi.call(params);
      expect(pi.notes).toHaveLength(0);

      const resumed = fakePi(root, settings.agentDir, pi.sessionManager);
      registerFeedback(resumed.pi, settings);
      await expect(resumed.call(params)).resolves.toMatchObject({
        structuredContent: { status: "duplicate" },
      });
      await expect(readLedger(ledger)).resolves.toMatchObject({
        events: [
          expect.objectContaining({ type: "report", summary: "Rejected password=<secret>" }),
        ],
      });
    });
  });

  test("retries loading report keys after a ledger read failure", async () => {
    await withFeedback(async ({ pi, ledger }) => {
      await blockLedger(ledger, async () => {
        await expect(pi.call(reportParams)).resolves.toMatchObject({
          structuredContent: { status: "failed" },
        });
      });
      await expect(pi.call(reportParams)).resolves.toMatchObject({
        structuredContent: { status: "recorded" },
      });
    });
  });

  test("advertises required fields, enum values and code-point length bounds to Pi", checkSchema);
});
