import { describe, expect, test } from "vitest";
import { TEXT, TOOL_NAMES } from "../contract.ts";
import { runReal } from "./fixtures/run-real.ts";

const requests = [
  { action: "send", args: { to: "main", message: "hello" } },
  { action: "answer", args: { name: "sibling" } },
  { action: "list", args: {} },
];

describe("child extension with a scripted Pi provider", () => {
  test("a failed started append keeps both the task and queued messages from the provider", async () => {
    const result = await runReal(
      { selectors: [], task: { mode: "start-failure" }, batch: true },
      { failStart: true },
    );
    expect(result.log).not.toContain("provider:");
    expect(result.taken).toStrictEqual([]);
    expect(result.reason).toMatch(/failed|Failed/u);
  }, 18_000);

  test("the child refuses an entire batch even though Pi handled the command", async () => {
    const result = await runReal({ selectors: [], task: { mode: "bad-batch" }, badBatch: true });
    expect(result.log).not.toContain("provider:");
    expect(result.taken).toStrictEqual([]);
    expect(result.reason).toContain("starting messages");
  }, 18_000);

  test("admits the first task after an input extension transforms it", async () => {
    const result = await runReal(
      { selectors: [], task: { mode: "transformed" } },
      { transform: true },
    );
    expect(result.log).toContain("transformed task reached provider");
    expect(result.taken).toStrictEqual(["first"]);
  }, 18_000);

  test("admits two identical steers by their distinct IDs with an input transformer installed", async () => {
    const result = await runReal(
      {
        selectors: ["codemode"],
        task: { mode: "duplicate-steers", code: `return await tools.${TOOL_NAMES.list}({});` },
        duplicateSteers: true,
      },
      { transform: true },
    );
    expect(result.log).toContain("transformed task reached provider");
    expect(result.taken).toStrictEqual(["first", "steer-one", "steer-two"]);
  }, 18_000);

  test("a provider-originated abort is not an answer", async () => {
    const result = await runReal({ selectors: [], task: { mode: "provider-abort" } });
    expect(result.outcomes.at(-1)).toStrictEqual({
      state: "stopped",
      text: "The provider aborted the request.",
      cause: "provider",
    });
    expect(result.taken).toStrictEqual(["first"]);
  }, 18_000);

  test.each(["before", "after"] as const)(
    "stops during a real retry wait with retry registered %s subagents",
    async (retryOrder) => {
      const result = await runReal(
        {
          selectors: [],
          task: { mode: "transient-failure" },
          stopRetry: true,
        },
        { retryDelayMinutes: 1, retryOrder },
      );
      expect(result.ended).toBe(false);
      expect(result.reason).toBeUndefined();
      expect(result.taken).toStrictEqual(["first"]);
      expect(result.log.match(/^provider:/gmu)).toHaveLength(1);
    },
    18_000,
  );

  test("allows real pi-retry to retry once and answer after a transient failure", async () => {
    const result = await runReal(
      { selectors: [], task: { mode: "transient-failure" } },
      { retryDelayMinutes: 0.015 },
    );
    expect(result.outcomes.at(-1)?.state).toBe("answered");
    expect(result.log.match(/^provider:/gmu)).toHaveLength(2);
    expect(result.ended).toBe(true);
  }, 18_000);

  test("relays send, answer and list through codemode with typed results", async () => {
    const result = await runReal({
      selectors: ["codemode"],
      task: {
        mode: "messaging",
        code: `const a = await tools.${TOOL_NAMES.send}({ to: "main", message: "hello" }); const b = await tools.${TOOL_NAMES.answer}({ name: "sibling" }); const c = await tools.${TOOL_NAMES.list}({}); return { a, b, c };`,
      },
    });
    expect(result.requests).toStrictEqual(requests);
    expect(result.outcomes.at(-1)?.state).toBe("answered");
    expect(result.outcomes.at(-1)?.text).toContain("from sibling");
  }, 18_000);

  test("a second process resumes the first run's saved session", async () => {
    const result = await runReal({ selectors: [], task: { mode: "first" }, resume: true });
    expect(result.outcomes.at(-1)?.state).toBe("answered");
    expect(result.outcomes.at(-1)?.text).toContain('"userMessages":2');
    expect(result.taken).toStrictEqual(["second"]);
    expect(new Set(result.log.match(/^provider:\d+$/gmu)).size).toBe(2);
  }, 18_000);

  test("reply ends after every tool in its step, with no second provider call", async () => {
    const result = await runReal({ selectors: ["step"], task: { mode: "reply" }, reply: true });
    expect(result.outcomes.at(-1)).toStrictEqual({
      state: "answered",
      text: "closing words",
      reply: { value: 42 },
    });
    expect(result.ended).toBe(true);
    expect(result.log).toContain("same-step");
    expect(result.log.match(/^provider:/gmu)).toHaveLength(1);
  }, 18_000);

  test("applies a running child's model and thinking update before the next request", async () => {
    const result = await runReal({
      selectors: ["codemode"],
      task: { mode: "model-update", code: `return await tools.${TOOL_NAMES.list}({});` },
      update: true,
    });
    expect(result.outcomes.at(-1)?.state).toBe("answered");
    expect(result.log.match(/^choice:.+$/gmu)).toStrictEqual(["choice:one:off", "choice:two:high"]);
  }, 18_000);

  test("counts a valid reply made from codemode", async () => {
    const result = await runReal({
      selectors: ["codemode"],
      task: { mode: "nested-reply", code: "return await tools.reply({ value: 96 });" },
      reply: true,
    });
    expect(result.outcomes.at(-1)).toStrictEqual({
      state: "answered",
      text: TEXT.noClosingMessage,
      reply: { value: 96 },
    });
    expect(result.log.match(/^provider:/gmu)).toHaveLength(1);
  }, 18_000);

  test("asks once more for a missing reply when requested and accepts it", async () => {
    const result = await runReal({
      selectors: [],
      task: { mode: "retry-reply" },
      reply: true,
      retry: true,
    });
    expect(result.outcomes.at(-1)).toStrictEqual({
      state: "answered",
      text: TEXT.noClosingMessage,
      reply: { value: 84 },
    });
    expect(result.log.match(/^provider:/gmu)).toHaveLength(2);
    expect(result.reported).toStrictEqual(["reply"]);
  }, 18_000);

  test.each([
    [true, 2],
    [false, 1],
  ] as const)(
    "returns a missing reply after the configured number of attempts (retry %s)",
    async (retry, count) => {
      const result = await runReal({
        selectors: [],
        task: { mode: "never-reply" },
        reply: true,
        retry,
      });
      expect(result.outcomes.at(-1)).toStrictEqual({
        state: "answered",
        text: JSON.stringify({ tools: ["reply"], results: [], userMessages: count }),
      });
      expect(result.log.match(/^provider:/gmu)).toHaveLength(count);
    },
    18_000,
  );
});
