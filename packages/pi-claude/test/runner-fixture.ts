import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import { expect } from "vitest";
import type { AgentRequest } from "../agent-request";
import type { BridgeEvent } from "../bridge";
import type { SdkResultError, SdkTurnFailure } from "../sdk/errors";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { RunnerOptions, RunSdkQuery } from "../sdk/runner";
import {
  deliverToolUses,
  drain,
  installedHook,
  requestFixture,
  resultMessage,
  sonnet,
} from "./fixtures";
import type { ToolUse } from "./fixtures";

export type SdkQueryParameters = Parameters<RunSdkQuery>[0];

export async function runTurn(
  runSdkQuery: RunSdkQuery,
  request: AgentRequest = requestFixture(),
  options: SimpleStreamOptions & RunnerOptions = {},
): Promise<Array<BridgeEvent>> {
  return drain(
    createClaudeAgentSdkRunner({
      claudeExecutable: "/usr/bin/claude",
      validationRecovery: "pi-tool-loop",
      ...options,
      runSdkQuery,
    })(request, sonnet, options),
  );
}

function toolUses(toolInputs: ReadonlyArray<unknown>): Array<ToolUse> {
  return toolInputs.map((input, index) => ({ id: `toolu_${index}`, input }));
}

export function queryWith(
  toolInputs: ReadonlyArray<unknown>,
  ...messages: ReadonlyArray<unknown>
): RunSdkQuery {
  return async function* fakeQuery(params) {
    await deliverToolUses(installedHook(params), toolUses(toolInputs));
    yield* messages;
  };
}

export function failureOf(events: ReadonlyArray<BridgeEvent>) {
  expect(events).toHaveLength(1);
  const [event] = events;

  if (event?.type !== "failed") {
    throw new Error("test setup: expected one failed event");
  }

  return event.error;
}

export function expectResultFailure(
  error: SdkTurnFailure,
  details: Partial<Pick<SdkResultError, "apiError" | "category" | "terminalReason">>,
): void {
  expect(error._tag).toBe("SdkResultError");
  expect(error).toMatchObject(details);
}

export async function capturedParameters(
  request: AgentRequest,
  model = sonnet,
  options: SimpleStreamOptions = {},
  collaborators?: RunnerOptions,
): Promise<SdkQueryParameters> {
  const {
    runSdkQuery = async function* () {
      yield resultMessage();
    },
    ...runnerOptions
  } = collaborators ?? {
    claudeExecutable: "/usr/bin/claude",
    sdkEnvironment: { PATH: "/bin" },
    runSdkQuery: queryWith([]),
  };
  const captured: Array<SdkQueryParameters> = [];
  const runner = createClaudeAgentSdkRunner({
    ...runnerOptions,
    runSdkQuery(params) {
      captured.push(params);

      return runSdkQuery(params);
    },
  });

  await drain(runner(request, model, options));
  const [params] = captured;

  if (!params) {
    throw new Error("test setup: SDK query was not started");
  }

  return params;
}

export function planResets(events: ReadonlyArray<BridgeEvent>): Array<number> {
  return events.flatMap((event) =>
    event.type === "failed" && event.resetsAt !== undefined ? [event.resetsAt] : [],
  );
}
