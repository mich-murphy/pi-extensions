import { describe, expect, test } from "vitest";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { RunSdkQuery } from "../sdk/runner";
import {
  deliverToolUses,
  drain,
  installedHook,
  requestFixture,
  resultMessage,
  sonnet,
  textDelta,
} from "./fixtures";

const toolUse = { type: "tool_use", id: "test-tool", name: "mcp__pi__read", input: { path: "a" } };

async function terminalFor(stopReason: string, reportsCall: boolean, captured: boolean) {
  async function* runSdkQuery(params: Parameters<RunSdkQuery>[0]) {
    if (captured) {
      await deliverToolUses(installedHook(params), [{ id: "test-tool", input: { path: "a" } }]);
    }

    yield textDelta("I'm checking now.");

    if (reportsCall) {
      yield { type: "assistant", message: { content: [toolUse], usage: { output_tokens: 12 } } };
    }

    yield resultMessage({ stop_reason: stopReason });
  }

  const runner = createClaudeAgentSdkRunner({
    claudeExecutable: "/usr/bin/claude",
    validationRecovery: "pi-tool-loop",
    runSdkQuery,
    sdkEnvironment: { PATH: "/bin" },
  });

  const events = await drain(runner(requestFixture(), sonnet, {}));

  return events.at(-1);
}

describe("lost tool call", () => {
  test.each([
    ["tool_use", true],
    ["tool_use", false],
    ["end_turn", true],
  ])("reports it as interrupted: %s, block seen %s", async (reason, reportsCall) => {
    const terminal = await terminalFor(reason, reportsCall, false);

    expect(terminal).toMatchObject({
      type: "failed",
      error: { _tag: "SdkStreamInterruptedError", evidence: "lost-tool-call" },
    });
  });

  test("still finishes a reply that has no tool call", async () => {
    const terminal = await terminalFor("end_turn", false, false);

    expect(terminal).toStrictEqual({ type: "done", reason: "stop" });
  });

  test("still hands over a captured tool call", async () => {
    const terminal = await terminalFor("tool_deferred", true, true);

    expect(terminal).toMatchObject({ type: "tool_calls" });
  });
});
