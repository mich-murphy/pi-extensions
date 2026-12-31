import type {
  AssistantMessageEvent,
  AssistantMessageEventStream,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { assert, expect } from "vitest";
import { createAgentSdkStream } from "../bridge";
import type { AgentSdkRun } from "../bridge";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { RunnerOptions, RunSdkQuery } from "../sdk/runner";
import { contextFixture, deliverToolUse, drain, installedHook, sonnet } from "./fixtures";
import type { SdkQueryParameters } from "./runner-fixture";

const defaultContext = contextFixture({ messages: [{ role: "user", content: "hello" }] });
export const cancelledText = "The request was cancelled.";

export function sdkRunner(runSdkQuery: RunSdkQuery, options: RunnerOptions = {}) {
  return createClaudeAgentSdkRunner({
    claudeExecutable: "/offline/claude",
    sdkEnvironment: {},
    validationRecovery: "pi-tool-loop",
    ...options,
    runSdkQuery,
  });
}

export function piTurn(
  run: AgentSdkRun,
  options: SimpleStreamOptions = {},
  context: TranscriptContext = defaultContext,
) {
  return createAgentSdkStream({ run, options, model: sonnet, context });
}

export async function captureRead(params: SdkQueryParameters, id = "tool-0", path = "fixture") {
  await deliverToolUse(installedHook(params), {
    id,
    input: { path },
    toolName: "mcp__pi__read",
  });
}

function eventFields(event: AssistantMessageEvent) {
  switch (event.type) {
    case "start": {
      return [event.type];
    }
    case "done":
    case "error": {
      return [event.type, event.reason];
    }
    case "text_delta":
    case "thinking_delta":
    case "toolcall_delta": {
      return [event.type, event.contentIndex, event.delta];
    }
    case "text_end":
    case "thinking_end": {
      return [event.type, event.contentIndex, event.content];
    }
    case "toolcall_end": {
      return [event.type, event.contentIndex, event.toolCall];
    }
    case "text_start":
    case "thinking_start":
    case "toolcall_start": {
      return [event.type, event.contentIndex];
    }
  }
  throw new Error("Unexpected Pi event");
}

export async function expectPiEvents(
  stream: AssistantMessageEventStream,
  expectedEvents: ReadonlyArray<ReadonlyArray<unknown>>,
) {
  const events = await drain(stream);
  expect(events.map((event) => eventFields(event))).toStrictEqual(expectedEvents);
  const terminal = events.at(-1);
  assert(terminal?.type === "done" || terminal?.type === "error");
  const result = await stream.result();
  expect(result).toBe(terminal.type === "done" ? terminal.message : terminal.error);
  expect(result.stopReason).toBe(terminal.reason);
  return result;
}

export async function nextEventLoopTurn() {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}
