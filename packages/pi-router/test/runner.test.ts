import path from "node:path";
import { describe, expect, test } from "vitest";
import { parseRunnerArgs } from "../evals/arguments.ts";
import { collectEvents } from "../evals/events.ts";
import { phaseFailure, runPhase } from "../evals/phase.ts";
import { agentTimeout, gradeVerdict, modelFailure } from "../evals/reasons.ts";
import { pending, summarize } from "../evals/result.ts";
import type { TrialResult } from "../evals/result.ts";

const usage = { input: 7, output: 4, cacheRead: 11, cacheWrite: 3, cost: { total: 0.25 } };

function assistant(model: string, stopReason = "stop") {
  return {
    type: "message_end",
    message: { role: "assistant", provider: "actual", model, usage, stopReason },
  };
}

function events(...records: ReadonlyArray<unknown>) {
  const stream = collectEvents();
  const jsonl = records.map((record) => JSON.stringify(record)).join("\n");
  stream.consume(jsonl.slice(0, 13));
  stream.consume(`${jsonl.slice(13)}\r\n`);
  return stream.report();
}

function trial(task: string, run: number, outcome: TrialResult["outcome"]): TrialResult {
  return { task, run, outcome, seconds: 1.2, usage, models: [] };
}

describe("runner arguments", () => {
  test("defaults to three sequential trials with a 30-minute deadline", () => {
    expect(parseRunnerArgs(["--model", "openai/example"])).toStrictEqual({
      agent: "pi",
      model: "openai/example",
      thinking: null,
      tasks: [],
      runs: 3,
      timeoutMs: 1_800_000,
      concurrency: 1,
      extensions: [],
      probeUrl: "https://api.openai.com/",
      rerunErrors: false,
    });
  });

  test("accepts repeated selections and resolves extension paths before changing cwd", () => {
    expect(
      parseRunnerArgs([
        "--model",
        "local/org/example",
        "--thinking",
        "high",
        "--runs",
        "2",
        "--timeout-minutes",
        "5",
        "--concurrency",
        "2",
        "--task",
        "pr-1",
        "--task",
        "private-pr-2",
        "--extension",
        "first.ts",
        "--extension",
        "./second.ts",
        "--probe-url",
        "https://example.test/probe",
        "--rerun-errors",
      ]),
    ).toStrictEqual({
      agent: "pi",
      model: "local/org/example",
      thinking: "high",
      tasks: ["pr-1", "private-pr-2"],
      runs: 2,
      timeoutMs: 300_000,
      concurrency: 2,
      extensions: [path.resolve("first.ts"), path.resolve("second.ts")],
      probeUrl: "https://example.test/probe",
      rerunErrors: true,
    });
  });

  test("accepts a bare agy model ID and chooses the Antigravity probe", () => {
    expect(parseRunnerArgs(["--agent", "agy", "--model", "gemini-4-neon-medium"])).toMatchObject({
      agent: "agy",
      model: "gemini-4-neon-medium",
      thinking: null,
      probeUrl: "https://antigravity.google/",
    });
  });

  test("rejects Pi-only options for agy", () => {
    const args = ["--agent", "agy", "--model", "gemini-4-neon-medium"];
    expect(() => parseRunnerArgs([...args, "--thinking", "medium"])).toThrow("effort in --model");
    expect(() => parseRunnerArgs([...args, "--extension", "extra.ts"])).toThrow(
      "only supported with pi",
    );
  });

  test.each([
    ["--agent", "other"],
    ["--agent", "agy"],
    ["--model", "unqualified"],
    ["--runs", "0"],
    ["--concurrency", "1.5"],
    ["--timeout-minutes", "35792"],
    ["--thinking", "wrong"],
    ["--probe-url", "http://example.test"],
    ["--probe-url", "https://token@example.test"],
    ["--unknown", "1"],
  ])("rejects invalid %s %s", (option, value) => {
    expect(() => parseRunnerArgs(["--model", "openai/example", option, value])).toThrow(/\S/u);
  });
});

describe("Pi JSON events", () => {
  test("sums only assistant message ends and preserves distinct physical IDs", () => {
    const report = events(
      { type: "session", version: 3 },
      { type: "message_end", message: { role: "user", content: "a\u2028b\u2029c", usage } },
      { type: "message_update", usage },
      { ...assistant("two"), type: "turn_end" },
      assistant("one"),
      assistant("one"),
      assistant("two"),
      { type: "tool_execution_end", isError: true, result: "rate limit" },
      { type: "agent_settled", aborted: false },
    );
    expect(report.usage).toStrictEqual({
      input: 21,
      output: 12,
      cacheRead: 33,
      cacheWrite: 9,
      cost: { total: 0.75 },
    });
    expect(report.models).toStrictEqual(["actual/one", "actual/two"]);
    expect(modelFailure({ code: 0, stderr: "" }, report)).toBeUndefined();
    expect(modelFailure({ code: 1, stderr: "booting\ninvalid model\n\n" }, report)).toStrictEqual({
      outcome: "error",
      phase: "agent",
      reason: "Pi exited with code 1: invalid model",
    });
  });

  test("counts direct and nested start events, not codemode snapshots or local grep", () => {
    const exa = {
      toolCallId: "code/1",
      parentToolCallId: "code",
      toolName: "mcp__exa__find_similar",
    };
    const details = { calls: [{ id: exa.toolCallId, name: exa.toolName }] };
    const report = events(
      { type: "tool_execution_start", toolName: "webfetch" },
      { type: "tool_execution_start", toolName: "codemode", toolCallId: "code" },
      { type: "tool_execution_update", toolName: "codemode", partialResult: { details } },
      { type: "tool_execution_start", ...exa },
      {
        type: "tool_execution_start",
        parentToolCallId: "code",
        toolName: "mcp__parallel__create_task",
      },
      { type: "tool_execution_end", ...exa },
      { type: "tool_execution_end", toolName: "codemode", result: { details } },
      { type: "tool_execution_start", toolName: "grep_search" },
    );
    expect(report.webCalls).toBe(3);
  });

  test.each([
    [assistant("one", "error"), "assistant stopped: error"],
    [{ type: "network_error", message: "unknown cause" }, "unknown cause"],
    [{ type: "auth_error", message: "auth expired" }, "auth expired"],
    [
      { type: "error", message: "HTTP 404: Requested entity was not found" },
      "HTTP 404: Requested entity was not found",
    ],
    [{ type: "error", message: "Unknown model: model-id" }, "Unknown model: model-id"],
    [{ type: "auto_retry_end", success: false, finalError: "fetch failed" }, "fetch failed"],
  ])("labels a terminal provider failure despite exit zero: %j", (event, reason) => {
    expect(modelFailure({ code: 0, stderr: "" }, events(assistant("one"), event))).toStrictEqual({
      outcome: "error",
      phase: "agent",
      reason: `Pi exited with code 0: ${reason}`,
      infra: true,
    });
  });

  test.each([
    { type: "usage_limit", message: "Please retry after the reset" },
    {
      type: "error",
      message: "429 You've reached your monthly Google AI Ultra allowance in third-party apps.",
    },
    { type: "error", message: "429 Monthly Google AI Ultra allowance reached (resets in 7d)." },
    { type: "error", message: "You've reached today's Gemini request limit." },
    { type: "error", message: `${"x".repeat(550)} You exceeded your current quota.` },
  ])("marks usage-limit events before truncating diagnostics: $type", (event) => {
    expect(modelFailure({ code: 0, stderr: "" }, events(assistant("one"), event))).toMatchObject({
      outcome: "error",
      phase: "agent",
      infra: true,
      usageLimit: true,
    });
  });

  test("does not mistake a transient HTTP rate limit for an exhausted usage allowance", () => {
    const record = { type: "error", message: "HTTP 429: rate limit; try again in a minute" };
    expect(modelFailure({ code: 0, stderr: "" }, events(record))).toStrictEqual({
      outcome: "error",
      phase: "agent",
      reason: `Pi exited with code 0: ${record.message}`,
      infra: true,
    });
  });

  test("marks an unlisted startup model as an infrastructure error", () => {
    const reason = 'Model "example" not found. Use --list-models to see available models.';
    expect(modelFailure({ code: 1, stderr: reason }, events())).toStrictEqual({
      outcome: "error",
      phase: "agent",
      reason: `Pi exited with code 1: ${reason}`,
      infra: true,
    });
  });

  test.each([
    [{ type: "agent_settled", aborted: true }, "agent_settled"],
    [
      { type: "compaction_end", errorMessage: "local compaction failure" },
      "local compaction failure",
    ],
  ])("keeps a non-provider failure ungraded but does not mark it infra: %j", (event, reason) => {
    expect(modelFailure({ code: 0, stderr: "" }, events(assistant("one"), event))).toStrictEqual({
      outcome: "error",
      phase: "agent",
      reason: `Pi exited with code 0: ${reason}`,
    });
  });

  test.each([
    { outcome: "pass", code: 0 },
    { outcome: "fail", code: 1 },
  ])("keeps a graded $outcome after Pi recovers a provider request", ({ outcome, code }) => {
    const end = assistant("one", "error");
    const recovered = events(
      { ...end, message: { ...end.message, errorMessage: "fetch failed" } },
      { type: "auto_retry_start", errorMessage: "fetch failed" },
      { type: "auto_retry_start", errorMessage: "529 overloaded" },
      assistant("one"),
      { type: "auto_retry_end", success: true, attempt: 2 },
      { type: "agent_settled", aborted: false },
    );
    expect(modelFailure({ code: 0, stderr: "" }, recovered)).toBeUndefined();
    expect(gradeVerdict({ code, stdout: "", stderr: "" }).outcome).toBe(outcome);
    expect(recovered).toMatchObject({ retries: 2, infra: false, networkDown: true });
    expect(
      modelFailure({ code: 1, stderr: "no API key found for example" }, recovered),
    ).toMatchObject({
      outcome: "error",
      infra: true,
    });
  });

  test("does not let a recovered request hide a later terminal provider failure", () => {
    const report = events(
      { type: "auto_retry_start", errorMessage: "fetch failed" },
      assistant("one"),
      { type: "auto_retry_end", success: true },
      assistant("one", "error"),
      { type: "auto_retry_end", success: false, finalError: "HTTP 503" },
    );
    expect(modelFailure({ code: 0, stderr: "" }, report)).toMatchObject({
      outcome: "error",
      reason: "Pi exited with code 0: HTTP 503",
      infra: true,
    });
  });

  test("keeps the assistant's diagnostic even when a generic abort follows", () => {
    const end = assistant("one", "error");
    const report = events(
      { ...end, message: { ...end.message, errorMessage: "account spending limit reached" } },
      { type: "agent_settled", aborted: true },
    );
    expect(modelFailure({ code: 0, stderr: "" }, report)?.reason).toContain("spending limit");
  });

  test("explains a stream with no assistant or invalid JSONL", () => {
    const exit = { code: 0, stderr: "" };
    expect(modelFailure(exit, events({ type: "session" }))?.reason).toContain(
      "no completed assistant message",
    );
    const stream = collectEvents();
    stream.consume(`${JSON.stringify(assistant("one"))}\ntruncated`);
    expect(modelFailure(exit, stream.report())?.reason).toContain("incomplete JSON event stream");
    stream.consume("\n");
    expect(modelFailure(exit, stream.report())?.reason).toContain("invalid JSON event stream");
  });
});

describe("grader reasons", () => {
  test("uses a failed test name before generic output and drops color codes", () => {
    expect(
      gradeVerdict({
        code: 1,
        stdout: "3 tests, 1 failure",
        stderr: "Header\n\u001B[31mFAIL box > opens\u001B[0m\nstack",
      }),
    ).toStrictEqual({
      outcome: "fail",
      reason: "Grader exited with code 1: FAIL box > opens",
    });
  });

  test("bounds an output summary and handles sparse exits", () => {
    expect(
      gradeVerdict({ code: 1, stdout: `Start\n${"x".repeat(700)}`, stderr: "" }),
    ).toStrictEqual({
      outcome: "fail",
      reason: `Grader exited with code 1: ${"x".repeat(473)}`,
    });
    expect(gradeVerdict({ code: null, stdout: "", stderr: "" })).toStrictEqual({
      outcome: "error",
      phase: "grade",
      reason: "Grader was stopped by a signal",
    });
    expect(gradeVerdict({ code: 0, stdout: "", stderr: "" })).toStrictEqual({ outcome: "pass" });
  });
});

describe("agent timeouts", () => {
  test.each([
    { record: { type: "network_error" }, probeFailed: false, online: true },
    { record: { type: "agent_start" }, probeFailed: true, online: true },
    { record: { type: "agent_start" }, probeFailed: false, online: false },
  ])(
    "flags the timeout if events or a probe show an outage: %j",
    async ({ record, probeFailed, online }) => {
      await expect(
        agentTimeout("deadline expired", events(record), probeFailed, async () => online),
      ).resolves.toStrictEqual({
        outcome: "timeout",
        phase: "agent",
        reason: "deadline expired; network outage observed",
        infra: true,
      });
    },
  );

  test("flags a timeout during an outstanding provider retry while the probe is reachable", async () => {
    const retry = events({ type: "auto_retry_start", errorMessage: "529 overloaded" });
    await expect(
      agentTimeout("deadline expired", retry, false, async () => true),
    ).resolves.toStrictEqual({
      outcome: "timeout",
      phase: "agent",
      reason: "deadline expired; 529 overloaded",
      infra: true,
    });
  });

  test("retains a usage limit observed before the deadline even if the probe fails", async () => {
    const report = events({ type: "usage_limit", message: "Monthly allowance exhausted" });
    await expect(
      agentTimeout("deadline expired", report, true, async () => false),
    ).resolves.toStrictEqual({
      outcome: "timeout",
      phase: "agent",
      reason: "deadline expired; Monthly allowance exhausted",
      infra: true,
      usageLimit: true,
    });
  });

  test("keeps a plain deadline with no signs of an infrastructure fault", async () => {
    const report = events(assistant("one"));
    await expect(
      agentTimeout("deadline expired", report, false, async () => true),
    ).resolves.toStrictEqual({
      outcome: "timeout",
      phase: "agent",
      reason: "deadline expired",
    });
  });
});

describe("trial phases", () => {
  test.each(["export", "setup", "agent", "grade"] as const)(
    "labels only the expired %s phase",
    async (phase) => {
      const stop = new AbortController();
      const work = runPhase(phase, 0, stop.signal, async () => "not reached");
      await expect(work.catch(phaseFailure)).resolves.toStrictEqual({
        outcome: "timeout",
        phase,
        reason: `${phase} phase ran out of time`,
      });
      expect(stop.signal.aborted).toBe(false);
      await expect(runPhase("agent", 100, stop.signal, async () => "fresh deadline")).resolves.toBe(
        "fresh deadline",
      );
    },
  );

  test("captures a phase exception but propagates a stop without a verdict", async () => {
    const stop = new AbortController();
    const work = runPhase("setup", 100, stop.signal, async () => {
      throw new Error("command not found");
    });
    await expect(work.catch(phaseFailure)).resolves.toStrictEqual({
      outcome: "error",
      phase: "setup",
      reason: "command not found",
    });
    await expect(
      runPhase("setup", 100, stop.signal, async () => {
        throw new Error("npm ERR! getaddrinfo EAI_AGAIN registry.example.test");
      }).catch(phaseFailure),
    ).resolves.toMatchObject({ outcome: "error", phase: "setup", infra: true });
    expect(phaseFailure(new Error("cannot create trial directory"))).toStrictEqual({
      outcome: "error",
      phase: "export",
      reason: "cannot create trial directory",
    });
    stop.abort(new Error("user cancelled"));
    await expect(runPhase("setup", 100, stop.signal, async () => 1)).rejects.toThrow(
      "user cancelled",
    );
  });
});

describe("result summary and resume", () => {
  test("counts non-infra timeouts but excludes infra timeouts and errors from pass rates", () => {
    expect(
      summarize([
        trial("pr-1", 1, "pass"),
        trial("pr-1", 2, "timeout"),
        { ...trial("pr-1", 3, "fail"), retries: 2, webCalls: 5 },
        { ...trial("pr-1", 4, "timeout"), infra: true, retries: 1 },
        { ...trial("pr-2", 1, "error"), infra: true, webCalls: 1 },
        trial("pr-2", 2, "error"),
      ]),
    ).toStrictEqual({
      tasks: { "pr-1": { passes: 1, attempts: 3 }, "pr-2": { passes: 0, attempts: 0 } },
      overallPassRate: 1 / 3,
      errors: [
        { task: "pr-2", run: 1 },
        { task: "pr-2", run: 2 },
      ],
      infraErrors: 1,
      infraTimeouts: 1,
      retries: 3,
      trialsWithWebCalls: 2,
    });
    expect(summarize([trial("pr-2", 1, "error")]).overallPassRate).toBeNull();
  });

  test("re-queues infra errors by default and other errors only on request", () => {
    const task = { id: "pr-1" };
    const recorded: ReadonlyArray<TrialResult> = [
      trial(task.id, 1, "pass"),
      trial(task.id, 2, "error"),
      { ...trial(task.id, 3, "error"), infra: true },
      trial(task.id, 4, "fail"),
      trial(task.id, 5, "timeout"),
      { ...trial(task.id, 6, "timeout"), infra: true },
      { ...trial(task.id, 7, "timeout"), infra: true, usageLimit: true },
    ];
    expect(pending([task], 8, recorded)).toStrictEqual([
      { task, run: 3 },
      { task, run: 7 },
      { task, run: 8 },
    ]);
    expect(pending([task], 8, recorded, true)).toStrictEqual([
      { task, run: 2 },
      { task, run: 3 },
      { task, run: 7 },
      { task, run: 8 },
    ]);
  });
});
