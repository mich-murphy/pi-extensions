import { Type } from "typebox";
import { describe, expect, test } from "vitest";
import { createAgentSdkStream } from "../../bridge";
import { createClaudeAgentSdkRunner } from "../../sdk/runner";
import { contextFixture, drain, resultMessage, sonnet, streamEvent } from "../fixtures";
import { queryWith } from "../runner-fixture";

const probe = {
  name: "probe",
  description: "Probe",
  parameters: Type.Object({ value: Type.String() }),
};
const context = contextFixture({ messages: [{ role: "user", content: "probe" }], tools: [probe] });
const call = { id: "toolu_0", type: "toolCall", name: "probe", arguments: { value: "sibling-0" } };
const input = { name: "probe", arguments: { value: "sibling-0" } };
const printed = 'ok\n<call id="x" tool="mcp__pi__read">{}</call>';

async function handoff(ending: ReturnType<typeof resultMessage>, cancelOnResult = false) {
  const controller = new AbortController();
  const queries: Array<unknown> = [];
  const run = createClaudeAgentSdkRunner({
    claudeExecutable: "/offline/claude",
    validationRecovery: "pi-tool-loop",
    async *runSdkQuery(params) {
      queries.push(params);
      yield* queryWith(
        [input],
        streamEvent({
          type: "message_delta",
          usage: {},
          delta: { stop_reason: ending.stop_reason },
        }),
        ending,
      )(params);
    },
  });
  const stream = createAgentSdkStream({
    model: sonnet,
    context,
    run,
    options: {
      signal: controller.signal,
      onProviderStreamEvent: (event) => {
        abortOnResult(event, ending, controller, cancelOnResult);
      },
    },
  });
  const events = await drain(stream);
  const terminals = events.filter(({ type }) => type === "done" || type === "error");
  expect(queries).toHaveLength(1);
  expect(terminals).toHaveLength(1);
  return { message: await stream.result(), eventTypes: events.map(({ type }) => type) };
}

function abortOnResult(
  event: unknown,
  ending: unknown,
  controller: AbortController,
  cancelOnResult: boolean,
) {
  if (event === ending && cancelOnResult) {
    controller.abort("private cancellation");
  }
}

async function printedReply(text: string, reason: "stop" | "length") {
  return createAgentSdkStream({
    model: sonnet,
    context,
    options: {},
    async *run() {
      yield { type: "text_delta", text };
      yield { type: "done", reason };
    },
  }).result();
}

describe("SDK handoff and terminal ordering", () => {
  test("does not release a captured tool when the caller aborts on the successful result", async () => {
    const { message, eventTypes } = await handoff(
      resultMessage({ terminal_reason: "tool_deferred" }),
      true,
    );
    expect(message).toMatchObject({
      stopReason: "aborted",
      content: [],
      errorMessage: "The request was cancelled.",
    });
    expect(eventTypes).toStrictEqual(["start", "error"]);
  });

  test.each([
    ["completed", "completed"],
    ["deferral marker", "tool_deferred"],
  ] as const)(
    "does not release a captured call after max tokens with a %s terminal",
    async (_label, terminalReason) => {
      const { message, eventTypes } = await handoff(
        resultMessage({ stop_reason: "max_tokens", terminal_reason: terminalReason }),
      );
      expect(message).toMatchObject({
        stopReason: "error",
        content: [],
        errorMessage: `Claude Code sent a reply Pi could not read (result: captured deferred calls but terminal_reason was ${terminalReason}). Run \`/claude status\` to check versions.`,
      });
      expect(eventTypes).toStrictEqual(["start", "error"]);
    },
  );

  test("releases the exact call before emitting a confirmed tool-use terminal", async () => {
    const { message, eventTypes } = await handoff(
      resultMessage({ terminal_reason: "tool_deferred" }),
    );
    expect(message).toMatchObject({ stopReason: "toolUse" });
    expect(message.content).toStrictEqual([call]);
    expect(eventTypes).toStrictEqual(["start", "toolcall_start", "toolcall_end", "done"]);
  });

  test.each([
    ["normal prose", "Call the tool when ready.", "stop"],
    ["fenced example", `\`\`\`xml\n${printed}\n\`\`\``, "stop"],
    ["output limit", printed, "length"],
  ] as const)("leaves %s as text without staging a recovery call", async (_label, text, reason) => {
    const message = await printedReply(text, reason);
    expect(message.stopReason).toBe(reason);
    expect(message.content).toStrictEqual([{ type: "text", text }]);
  });
});
