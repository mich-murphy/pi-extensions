import { describe, expect, test } from "vitest";
import { collectAgyEvents } from "../evals/agy-events.ts";
import { modelFailure } from "../evals/reasons.ts";

const exit = { code: 0, stderr: "" };
const usage = {
  input_tokens: 10,
  output_tokens: 8,
  thinking_tokens: 5,
  cache_read_tokens: 3,
  total_tokens: 18,
};

function result(status: string, error?: string) {
  return { event: "result", result: { status, error, usage } };
}

function report(...records: ReadonlyArray<unknown>) {
  const stream = collectAgyEvents("gemini-4-neon-medium");
  const raw = records.map((record) => JSON.stringify(record)).join("\r\n");
  stream.consume(raw.slice(0, 15));
  stream.consume(`${raw.slice(15)}\n`);
  return stream.report();
}

type StepDetail = {
  step_type: string;
  tool_name?: string;
  usage?: { input_tokens: number; output_tokens: number };
};

function step(index: number, state: string, detail: StepDetail) {
  return {
    event: "step_update",
    step_update: { conversation_id: "one", step_index: index, state, ...detail },
  };
}

function tool(index: number, state: string, name: string) {
  return step(index, state, { step_type: "tool", tool_name: name });
}

describe("agy stream-json", () => {
  test("sums completed step usage without re-adding the result or reasoning tokens", () => {
    const response = { step_type: "agent_response", usage };
    const checkpoint = { step_type: "checkpoint", usage: { input_tokens: 1, output_tokens: 2 } };
    const events = report(
      { event: "init", init: { tools: [] } },
      step(1, "ACTIVE", response),
      step(1, "DONE", response),
      step(1, "DONE", response),
      step(2, "DONE", checkpoint),
      result("SUCCESS"),
    );
    expect(events.usage).toStrictEqual({
      input: 11,
      output: 10,
      cacheRead: 3,
      cacheWrite: 0,
      cost: { total: 0 },
    });
    expect(events.models).toStrictEqual(["agy/gemini-4-neon-medium"]);
    expect(modelFailure(exit, events, "agy")).toBeUndefined();
  });

  test("uses result usage when no steps report usage and flags non-SUCCESS even on exit zero", () => {
    const events = report(result("CANCELED"));
    expect(events.usage).toMatchObject({ input: 10, output: 8, cacheRead: 3 });
    expect(modelFailure(exit, events, "agy")).toStrictEqual({
      outcome: "error",
      phase: "agent",
      reason: "agy exited with code 0: result status CANCELED",
    });
  });

  test.each([
    { error: "authentication required" },
    { error: "RESOURCE_EXHAUSTED: account quota exhausted", usageLimit: true },
    { error: "Google AI Ultra monthly allowance has been exhausted", usageLimit: true },
    { error: 'AGY_ERROR: {"short_error":"NOT_FOUND (code 404): Requested entity was not found."}' },
    { error: "dial tcp: no such host", networkDown: true },
  ])("classifies $error as infra", ({ error, networkDown = false, usageLimit = false }) => {
    const events = report(result("ERROR", error));
    expect(events.networkDown).toBe(networkDown);
    expect(events.usageLimit).toBe(usageLimit);
    expect(modelFailure(exit, events, "agy")).toMatchObject({
      outcome: "error",
      phase: "agent",
      reason: `agy exited with code 0: ${error}`,
      infra: true,
    });
  });

  test("marks an unrecognised startup model as infra and keeps the stderr diagnostic", () => {
    const error =
      'invalid model selection (--model "gemini-4-neon-medium"): model gemini-4-neon-medium is not recognized';
    expect(modelFailure({ code: 1, stderr: `${error}\nexiting` }, report(), "agy")).toStrictEqual({
      outcome: "error",
      phase: "agent",
      reason: `agy exited with code 1: ${error}`,
      infra: true,
    });
  });

  test("requires a final result and handles startup diagnostics from stderr", () => {
    const events = report({ event: "init" });
    expect(modelFailure(exit, events, "agy")?.reason).toContain("no final result event");
    expect(modelFailure({ code: 1, stderr: "Please sign in" }, events, "agy")).toMatchObject({
      reason: "agy exited with code 1: Please sign in",
      infra: true,
    });
  });

  test("counts each web tool step once, including a call still active at the deadline", () => {
    const events = report(
      { event: "init", init: { tools: ["search_web"] } },
      tool(1, "ACTIVE", "search_web"),
      tool(1, "DONE", "search_web"),
      tool(2, "DONE", "read_url_content"),
      tool(3, "DONE", "grep_search"),
      tool(4, "ACTIVE", "browser_get_dom"),
    );
    expect(events.webCalls).toBe(3);
  });
});
