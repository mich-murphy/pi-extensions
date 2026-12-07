import assert from "node:assert/strict";
import { mkdir, readFile, rename, rmdir } from "node:fs/promises";
import { dirname } from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { stateful } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Schema } from "effect";
import { describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import type { Hit } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import { FEEDBACK_TOOL, registerFeedback } from "../feedback.ts";
import { readLedger } from "../ledger.ts";
import { fakePi } from "./fake-pi.ts";
import { reportParams, withFeedback } from "./property-fixture.ts";

type Fixture = Parameters<Parameters<typeof withFeedback>[0]>[0];
const signalCases = ["success", "self", "failure", "unwritable", "empty"] as const;

async function blockLedger(file: string, hasRecords: boolean, action: () => Promise<void>) {
  const backup = `${file}.saved`;
  await mkdir(dirname(file), { recursive: true });
  if (hasRecords) {
    await rename(file, backup);
  }
  await mkdir(file);
  try {
    await action();
  } finally {
    await rmdir(file);
    if (hasRecords) {
      await rename(backup, file);
    }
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
      await blockLedger(ledger, false, fire);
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

const budgetCases = [
  "parallel duplicate",
  "duplicate while full",
  "failed retry",
  "off",
  "session switch",
] as const;

type Budget = Fixture & {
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
  if (keys.size >= 5) {
    return "limit";
  }
  return fail ? "failed" : "recorded";
}

async function attempt(state: Budget, id: number, parallel = false, fail = false) {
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
    await blockLedger(state.ledger, state.saved > 0, submit);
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

const budgetMachine: stateful.StateMachine<Budget> = {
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

async function driveBudget(tc: TestCase, state: Budget, variant: (typeof budgetCases)[number]) {
  const start = tc.draw(integers({ minValue: 0, maxValue: 8 }), "first issue");
  if (variant === "duplicate while full" || variant === "failed retry") {
    for (let n = start; n < start + 4; n++) {
      await attempt(state, n);
    }
    if (variant === "failed retry") {
      assert.equal(await attempt(state, start + 4, false, true), "failed");
    }
    assert.equal(await attempt(state, start + 4), "recorded");
    assert.equal(await attempt(state, start + 4, true), "duplicate");
    assert.equal(await attempt(state, start + 5), "limit");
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
  await stateful.runAsync(tc, budgetMachine, state, { stepCount: 4 });
}

async function checkBudget(tc: TestCase, hit: Hit<(typeof budgetCases)[number]>) {
  const variant = tc.draw(sampledFrom(budgetCases), "budget boundary");
  await withFeedback(async (fixture) => {
    fixture.pi.useSession("a");
    const state: Budget = {
      ...fixture,
      reports: new Map(),
      session: "a",
      enabled: true,
      saved: 0,
    };
    await driveBudget(tc, state, variant);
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

describe("feedback properties", () => {
  test(
    "records only eligible failed results, preserving repeated text and recovering from write faults",
    async () => reachRun(propertySettings(80), signalCases, checkSignals),
    propertyTimeout(5000, 80),
  );

  test(
    "models session budgets, normalized duplicates, overlapping reservations and retries",
    async () => reachRun(propertySettings(80), budgetCases, checkBudget),
    propertyTimeout(5000, 80),
  );

  test(
    "stores only safe direct lineage from the current header in each record type",
    async () => reachRun(propertySettings(80), headers, checkLineage),
    propertyTimeout(5000, 80),
  );

  test("does not write a second copy when the session note fails after a saved report", async () => {
    await withFeedback(async ({ pi, ledger }) => {
      pi.failAppends(new Error("synthetic note fault"));
      await pi.call(reportParams);
      await expect(readLedger(ledger)).resolves.toMatchObject({
        events: [expect.objectContaining({ type: "report" })],
      });
      pi.failAppends(undefined);
      await pi.call(reportParams);
      await expect(readLedger(ledger)).resolves.toMatchObject({
        events: [expect.objectContaining({ type: "report" })],
      });
    });
  });

  test("keeps an exhausted session budget when feedback re-registers", async () => {
    await withFeedback(async ({ root, pi, settings, ledger }) => {
      for (let n = 1; n <= 5; n++) {
        await expect(pi.call({ ...reportParams, summary: `Issue ${n}` })).resolves.toMatchObject({
          structuredContent: { status: "recorded" },
        });
      }
      const resumed = fakePi(root, settings.agentDir, pi.sessionManager);
      registerFeedback(resumed.pi, settings);
      resumed.start("resume");
      const sixth = await resumed.call({ ...reportParams, summary: "Issue 6" });
      const { events } = await readLedger(ledger);
      expect({ status: sixth.structuredContent.status, records: events.length }).toStrictEqual({
        status: "limit",
        records: 5,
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

  test("retries loading the report budget after a ledger read failure", async () => {
    await withFeedback(async ({ pi, ledger }) => {
      await blockLedger(ledger, false, async () => {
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
