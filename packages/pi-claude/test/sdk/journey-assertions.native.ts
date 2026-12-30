import { assert, expect } from "vitest";
import {
  expectBudget,
  expectDone,
  expectPromptTotals,
  expectTool,
  only,
  rawResult,
  terminal,
} from "./assertions.native";
import { reserved } from "./journeys.native";
import type { JourneyReport } from "./journeys.native";
import type { TurnReport } from "./probe.native";

type Messages = JourneyReport["result"]["messages"];

export function expectJourney(report: JourneyReport, turns: number) {
  expectBudget(report, turns);
  expect(report.result.active).toContain(reserved);
  expect(report.result.reservedExecutions).toStrictEqual([]);
  for (const turn of report.turns) {
    expectTool(turn, "probe", "value");
    expect(only(turn.usage)).toMatchObject({ fallbackCalls: 0, modelRequests: 1 });
    expect(turn.retryNotices).toStrictEqual([]);
  }
}

function calls(turn: TurnReport) {
  const event = terminal(turn);
  assert(event.type === "tool_calls");
  return event.calls;
}

function pair(messages: Messages, id: string, name: string, args: object, isError: boolean) {
  const assistant = only(
    messages.filter(
      (message) =>
        message.role === "assistant" &&
        message.content.some((entry) => entry.type === "toolCall" && entry.id === id),
    ),
  );
  assert(assistant.role === "assistant");
  expect(
    only(assistant.content.filter((entry) => entry.type === "toolCall" && entry.id === id)),
  ).toStrictEqual({ type: "toolCall", id, name, arguments: args });
  const result = only(
    messages.filter((message) => message.role === "toolResult" && message.toolCallId === id),
  );
  expect(result).toMatchObject({ role: "toolResult", toolCallId: id, toolName: name, isError });
  expect(messages.indexOf(result)).toBeGreaterThan(messages.indexOf(assistant));
}

export function expectSiblings(
  report: JourneyReport,
  values: ReadonlyArray<string>,
  bare: boolean,
) {
  expectJourney(report, 2);
  const [first, last] = report.turns;
  assert(first !== undefined && last !== undefined);
  const expected = values.map((value, index) => ({
    id: `call-1-${index}`,
    name: "probe",
    arguments: { value },
  }));
  expect(calls(first).toSorted((a, b) => a.id.localeCompare(b.id))).toStrictEqual(expected);
  expect(report.result.executions.toSorted()).toStrictEqual(values);
  for (const { id, name, arguments: args } of expected) {
    pair(report.result.messages, id, name, args, false);
  }
  const snapshot = only(report.result.beforeCorrection);
  expect(snapshot.executions.toSorted()).toStrictEqual(values);
  if (bare) {
    expect(first.pre).toStrictEqual([]);
    expect(only(first.batches)).toMatchObject({
      calls: [{ tool_name: "probe", tool_use_id: "call-1-0", tool_input: { value: "sibling-0" } }],
      output: { continue: false },
    });
  } else {
    expect(first.batches).toStrictEqual([]);
    expect(
      first.pre
        .map(({ id, name, input }) => ({ id, name, input }))
        .toSorted((a, b) => a.id.localeCompare(b.id)),
    ).toStrictEqual(
      expected.map(({ id, arguments: input }) => ({ id, name: "mcp__pi__probe", input })),
    );
  }
  expectDone(last, ["OFFLINE_OK"]);
}

export function expectRecovery(
  report: JourneyReport,
  route: "schema" | "inject" | "malformed",
  suffix?: string,
) {
  expectJourney(report, 3);
  const [first, corrected, last] = report.turns;
  assert(first !== undefined && corrected !== undefined && last !== undefined);
  const reason = route === "malformed" ? "sdk_input_rejected" : "invalid_tool_input";
  const value = suffix === undefined ? "corrected" : `corrected-${suffix}`;
  const args = { error: reason };
  expect(calls(first)).toStrictEqual([
    {
      id: "call-1-0",
      name: reserved,
      arguments: args,
      rejection: { kind: "declared", attemptedToolName: "mcp__pi__probe" },
    },
  ]);
  const snapshot = only(report.result.beforeCorrection);
  expect(snapshot.executions).toStrictEqual([]);
  expect(snapshot.reservedExecutions).toStrictEqual([]);
  pair(snapshot.messages, "call-1-0", reserved, args, true);
  expect(calls(corrected)).toStrictEqual([{ id: "call-2-0", name: "probe", arguments: { value } }]);
  expect(report.result.executions).toStrictEqual([value]);
  pair(report.result.messages, "call-2-0", "probe", { value }, false);
  expect(report.result.messages.at(-1)).toMatchObject({
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "text", text: suffix === undefined ? "OFFLINE_OK" : `OFFLINE_OK_${suffix}` }],
  });
  const replay = corrected.prompt?.promptBlocks.map(({ text }) => text).join("\n");
  expect(replay).toContain(
    `[Rejected tool request: nothing executed (${reason}). Only declared mcp__pi__ tools can run.]`,
  );
  expect(replay).not.toMatch(
    /INVALID_JSON|pi_claude_sdk_validation_error|attemptedToolName|<call id="call-1-0"|<result id="call-1-0"/u,
  );
  expect(last.prompt?.promptBlocks.map(({ text }) => text).join("\n")).toContain(
    `<result id="call-2-0" tool="mcp__pi__probe">\nrecorded ${value}\n</result>`,
  );
  expect(only(corrected.pre)).toMatchObject({
    id: "call-2-0",
    name: "mcp__pi__probe",
    input: { value },
    forwarded: { value },
  });
  expect(corrected.batches).toStrictEqual([]);
  expect(last.pre).toStrictEqual([]);
  expect(last.batches).toStrictEqual([]);
  expect(rawResult(corrected).terminal_reason).toBe("tool_deferred");
  expect(rawResult(last).stop_reason).toBe("end_turn");
  expect([corrected, last].map((turn) => only(turn.usage)?.errorToolResults)).toStrictEqual([0, 0]);
  for (const turn of report.turns) {
    expect(rawResult(turn).is_error).toBe(false);
    expect(rawResult(turn).num_turns).toBeGreaterThanOrEqual(1);
    expectPromptTotals(turn, 100);
  }
  if (route === "inject") {
    expect(only(first.pre)).toStrictEqual({
      id: "call-1-0",
      name: "mcp__pi__probe",
      input: { value },
      forwarded: {},
      output: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" } },
    });
    expect(first.batches).toStrictEqual([]);
    expect(rawResult(first).terminal_reason).toBe("tool_deferred");
  }
  if (route === "malformed") {
    expect(first.pre).toStrictEqual([]);
    expect(only(first.batches)).toMatchObject({
      calls: [{ tool_use_id: "call-1-0", tool_name: "mcp__pi__probe" }],
      output: { continue: false },
    });
    const result = only(first.sdk.filter((message) => message.type === "user"));
    expect(result.message.content).toMatchObject([
      { type: "tool_result", tool_use_id: "call-1-0", is_error: true },
    ]);
    expect(JSON.stringify(result.message.content)).toMatch(/JSON.*pars|pars.*JSON|invalid JSON/iu);
    expect(rawResult(first)).toMatchObject({
      terminal_reason: "hook_stopped",
      stop_reason: "tool_use",
      is_error: false,
    });
  }
}
