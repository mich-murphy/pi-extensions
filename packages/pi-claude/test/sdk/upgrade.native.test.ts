import { existsSync } from "node:fs";
import { assert, beforeAll, describe, expect, test } from "vitest";
import { z } from "zod";
import registered from "../../model-ids.json";
import { assertModelMetadata } from "../sdk-model-metadata";
import {
  expectBudget,
  expectDone,
  expectLaunch,
  expectTool,
  only,
  rawResult,
  terminal,
  text,
} from "./assertions.native";
import { expectCache } from "./cache-assertions.native";
import {
  bashPrefix,
  cacheCases,
  deferred,
  escapes,
  families,
  recoveryCases,
  textCases,
} from "./cases.native";
import type { GeneratedPlan } from "./cases.native";
import type { Reports } from "./driver.native";
import { seededPlan } from "./generated-cases.native";
import { expectJourney, expectRecovery, expectSiblings } from "./journey-assertions.native";
import { attest, firstReport, fixtureEnv, launchDriver, prerequisites } from "./launcher.native";

const gate = prerequisites();
const textKeys = ["text0", "text1", "text2"] as const;
const deferredKeys = ["deferred0", "deferred1", "deferred2"] as const;
const done = { type: "done", reason: "stop" };
const undated = (id: string) => id.replace(/-\d{8}$/u, "");

function canonicalUsage([key, value]: readonly [string, { canonicalModel?: string }]) {
  return undated(value.canonicalModel ?? key);
}

function caseOrGenerated<T>(example: T | undefined, generated: T): T {
  return example ?? generated;
}

function chunks(marker: string, at: number) {
  const cut = Math.min(at, marker.length - 1);
  return [marker.slice(0, cut), marker.slice(cut)];
}

const describeGate = gate.reason === undefined ? describe : describe.skip;
if (gate.reason !== undefined) {
  process.stdout.write(`${gate.reason}\n`);
}
describeGate("Offline SDK upgrade contract", () => {
  const executable = gate.executable ?? "";
  let selected: Awaited<ReturnType<typeof attest>>;
  let reports: unknown;
  let generated: GeneratedPlan;

  beforeAll(async () => {
    assert(executable !== "");
    selected = await attest(executable, gate.required);
    generated = seededPlan();
    reports = await launchDriver(executable, generated);
  }, 59_000);

  const reportEnvelope = z.looseObject({
    turns: z.array(z.unknown()),
    ledger: z.array(z.unknown()),
    attempts: z.number(),
  });

  function observation<K extends keyof Reports>(
    key: K,
  ): Extract<Reports[K], { value: unknown }>["value"] {
    const data = z.record(z.string(), z.unknown()).parse(reports)[key];
    const parsed = z
      .union([
        z.strictObject({
          value: z
            .object({
              turns: z.array(z.unknown()),
              ledger: z.array(z.unknown()),
              attempts: z.number(),
            })
            .loose(),
        }),
        z.strictObject({ error: z.string() }),
      ])
      .safeParse(data);
    assert(parsed.success, `${key}: missing or invalid scenario report`);
    assert(
      "value" in parsed.data,
      `${key}: ${"error" in parsed.data ? parsed.data.error : "no observation"}`,
    );
    return z
      .custom<Extract<Reports[K], { value: unknown }>["value"]>(
        (value) => reportEnvelope.safeParse(value).success,
      )
      .parse(parsed.data.value);
  }

  test("lists concrete model aliases and native effort without sending a prompt", () => {
    const idle = observation("idle");
    expectBudget(idle, 0);
    const resolution = assertModelMetadata(idle.supported);
    for (const family of families) {
      expect(resolution.get(family)).toMatch(
        new RegExp(`^claude-${family}-[0-9]+(?:-[0-9]+)*$`, "u"),
      );
      const alias = only(idle.supported.filter((model) => model.value === family));
      expect(alias).toMatchObject({
        supportsAdaptiveThinking: true,
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
      });
    }
  });

  test("flags alias drift separately from exact registered selectors", () => {
    const idle = observation("idle");
    const alias = assertModelMetadata(idle.supported);
    expect(Object.fromEntries(alias)).toStrictEqual(registered);
  });

  test.for(textKeys.map((key, index) => ({ key, index })))(
    "streams exact split text from all four registered models ($key)",
    ({ key, index }) => {
      const sample = caseOrGenerated(textCases[index], generated.text);
      const result = observation(key);
      expectBudget(result, 4);
      for (const [i, family] of families.entries()) {
        const turn = result.turns[i];
        assert(turn !== undefined);
        const id = registered[family];
        expectLaunch(turn, selected);
        expect(turn.selector).toBe(id);
        const wire = only(turn.wire);
        expect(undated(wire.model)).toBe(id);
        expect(wire).toMatchObject({
          max_tokens: 128_000,
          thinking: { type: "adaptive" },
          output_config: { effort: "medium" },
        });
        expect(wire.thinking).not.toHaveProperty("budget_tokens");
        const model = only(turn.models);
        expect({ ...model, canonicalModel: undated(model.canonicalModel) }).toStrictEqual({
          selector: id,
          canonicalModel: id,
          contextWindow: 1_000_000,
          maxOutputTokens: 128_000,
        });
        const raw = rawResult(turn);
        const usage = only(Object.entries(raw.modelUsage));
        expect(canonicalUsage(usage)).toBe(id);
        expect(usage[1]).toMatchObject({ contextWindow: 1_000_000, maxOutputTokens: 128_000 });
        expect(only(turn.usage)).toMatchObject({ modelRequests: 1, fallbackCalls: 0 });
        expectDone(turn, chunks(`OFFLINE_TEXT_${sample.suffix}`, sample.split));
      }
    },
  );

  test.for(deferredKeys.map((key, index) => ({ key, index })))(
    "defers exact tool arguments without running the requested tools ($key)",
    ({ key, index }) => {
      const sample = caseOrGenerated(textCases[index], generated.text);
      const result = observation(key);
      expectBudget(result, 3);
      const values = [
        `OFFLINE_TEXT_${sample.suffix}`,
        `nested/probe-${sample.suffix}.txt`,
        `${bashPrefix}${caseOrGenerated(escapes[index], generated.escape)}`,
      ];
      for (const [i, { family, name, field }] of deferred.entries()) {
        const turn = result.turns[i];
        assert(turn !== undefined);
        expectLaunch(turn, selected);
        expect(turn.selector).toBe(registered[family]);
        expectTool(turn, name, field);
        expect(only(turn.pre)).toMatchObject({
          id: `deferred-${i}`,
          name: `mcp__pi__${name}`,
          input: { [field]: values[i] },
        });
        expect(turn.batches).toStrictEqual([]);
        expect(only(turn.usage)).toMatchObject({ fallbackCalls: 0, modelRequests: 1 });
        expect(turn.retryNotices).toStrictEqual([]);
        expect(rawResult(turn)).toMatchObject({ num_turns: 1, is_error: false });
        expect([rawResult(turn).terminal_reason, rawResult(turn).stop_reason]).toContain(
          "tool_deferred",
        );
        expect(terminal(turn)).toStrictEqual({
          type: "tool_calls",
          calls: [{ id: `deferred-${i}`, name, arguments: { [field]: values[i] } }],
        });
      }
    },
  );

  test.for([
    { ...cacheCases[0], key: "cache0" },
    { ...cacheCases[1], key: "cache1" },
  ] as const)(
    "preserves cache marks, reusable prefixes, and separate counters ($suffix)",
    ({ key, extra, base }) => {
      expectCache(observation(key), extra, base);
    },
  );

  test("preserves cache marks, reusable prefixes, and counters for a generated history", () => {
    expectCache(observation("cache2"), generated.cache.extra, generated.cache.base);
  });

  test.for([
    { key: "empty", tools: [], mcp: [] },
    { key: "read", tools: ["mcp__pi__read"], mcp: [{ name: "pi", status: "connected" }] },
  ] as const)(
    "ignores project instructions and settings with the $key tool catalog",
    ({ key, tools, mcp }) => {
      const report = observation(key);
      expectBudget(report, 1, true);
      const turn = only(report.turns);
      const wire = only(turn.wire);
      expect(wire.tools?.map(({ name }) => name)).toStrictEqual(tools);
      expect(only(turn.init).mcp).toMatchObject(mcp);
      expect(JSON.stringify(wire)).not.toContain("wire-host-project-instruction-sentinel");
      expect(turn.headerSentinels).toStrictEqual([null]);
      expectDone(turn, ["sdk-wire-fixture-ok"]);
    },
  );

  test.for([
    { key: "retry503", status: 503 },
    { key: "retry529", status: 529 },
  ] as const)("does not retry HTTP $status before output with zero retry budget", ({ key }) => {
    const report = observation(key);
    expectBudget(report, 1, true);
    const turn = only(report.turns);
    expect(rawResult(turn)).toMatchObject({ is_error: true });
    expect(text(turn)).toStrictEqual([]);
    expect(turn.retryNotices).toStrictEqual([]);
    expect(terminal(turn)).toMatchObject({ type: "failed", tag: "SdkResultError" });
  });

  test("preserves partial text and the refusal category without fallback", () => {
    const report = observation("refusal");
    expectBudget(report, 1, true);
    const turn = only(report.turns);
    expect(text(turn)).toStrictEqual(["partial"]);
    expect(only(turn.notices)).toMatchObject({ api_refusal_category: "cyber" });
    expect(rawResult(turn).stop_reason).toBe("refusal");
    expect(turn.retryNotices).toStrictEqual([]);
    expect(terminal(turn)).toStrictEqual({
      type: "failed",
      tag: "SdkResultError",
      message:
        "Claude declined to answer this request. Switch model with `/model` and send `continue`, or rephrase it in a new session. Category: cyber.",
    });
  });

  test("hands both sibling tools to Pi and runs each once before continuing", () => {
    expectSiblings(observation("siblings"), ["sibling-0", "sibling-1"], false);
  });

  test("salvages a declared bare tool from the post-batch callback", () => {
    expectSiblings(observation("bare"), ["sibling-0"], true);
  });

  test("persists a natural schema rejection before requesting valid input", () => {
    expectRecovery(observation("schema"), "schema");
  });

  test("persists a malformed JSON rejection before requesting valid input", () => {
    expectRecovery(observation("malformed"), "malformed");
  });

  test.for([
    { ...recoveryCases[0], inject: "inject0", malformed: "malformed0" },
    { ...recoveryCases[1], inject: "inject1", malformed: "malformed1" },
  ] as const)(
    "stops both rejection paths and persists correction before continuing ($suffix)",
    ({ inject, malformed, suffix }) => {
      expectRecovery(observation(inject), "inject", suffix);
      expectRecovery(observation(malformed), "malformed", suffix);
    },
  );

  test("persists both generated rejection paths before requesting the correction", () => {
    expectRecovery(observation("inject2"), "inject", generated.recovery.suffix);
    expectRecovery(observation("malformed2"), "malformed", generated.recovery.suffix);
  });

  test.for([
    { key: "cancelled", tag: "SdkQueryError" },
    { key: "contradiction", tag: "SdkProtocolError" },
  ] as const)("never releases a captured call when the handoff is $key", ({ key, tag }) => {
    const report = observation(key);
    expectJourney(report, 1);
    const turn = only(report.turns);
    expect(turn.pre).toHaveLength(1);
    expect(rawResult(turn).terminal_reason).toBe("tool_deferred");
    expect(terminal(turn)).toMatchObject({ type: "failed", tag });
    expect(report.result.executions).toStrictEqual([]);
    expect(report.result.messages.filter((message) => message.role === "toolResult")).toStrictEqual(
      [],
    );
    expect(turn.events).not.toContainEqual(done);
  });

  test("accepts the first complete report and removes the still-running process group and home", async () => {
    const report = z.object({ pid: z.number().int().positive(), home: z.string() }).parse(
      await firstReport(
        [
          "-e",
          `require('node:net').createServer().listen(0, '127.0.0.1', () => {
        process.stdout.write(JSON.stringify({ pid: process.pid, home: process.env.HOME }) + '\\nnot json\\n');
      });`,
        ],
        fixtureEnv(executable),
      ),
    );
    expect(existsSync(report.home)).toBe(false);
    expect(() => process.kill(report.pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  });

  test("rejects a partial report, invalid JSON, and a silent child after the launcher deadline", async () => {
    await expect(
      firstReport(["-e", 'process.stdout.write("{ ")'], fixtureEnv(executable)),
    ).rejects.toThrow("sandboxed SDK fixture failed to return a report");
    await expect(
      firstReport(["-e", 'console.log("not JSON")'], fixtureEnv(executable)),
    ).rejects.toThrow("sandboxed SDK fixture returned invalid JSON");
    await expect(
      firstReport(
        ["-e", 'require("node:net").createServer().listen(0, "127.0.0.1")'],
        fixtureEnv(executable),
        350,
      ),
    ).rejects.toThrow("sandboxed SDK fixture failed to return a report");
  });
});
