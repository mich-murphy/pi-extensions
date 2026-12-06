import type { ToolCallEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { assert, describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import registerClaudeProvider from "../index";
import type { ClaudeHandlers } from "../index";

function loadHooks() {
  const handlers: Partial<ClaudeHandlers> = {};
  registerClaudeProvider({
    registerTool: () => undefined,
    registerCommand: () => undefined,
    registerProvider: () => undefined,
    events: { emit: () => undefined },
    on<K extends keyof ClaudeHandlers>(name: K, handler: ClaudeHandlers[K]) {
      handlers[name] = handler;
    },
  });
  const { tool_call: call, tool_result: result, session_shutdown: shutdown } = handlers;
  assert(call && result && shutdown);
  return { call, result, shutdown };
}

const fixtures = {
  clean: { text: "a short fixture", label: "" },
  binary: { text: "\u0001fixture.".repeat(700), label: "Binary" },
  base64: { text: "QWxh".repeat(2300), label: "Base64" },
};
const kinds = ["clean", "base64", "binary"] as const;
const families = ["bash", "other"] as const;
const contexts = ["UI", "headless"] as const;
type HookLabel =
  `${(typeof families)[number]}: ${(typeof kinds)[number]}: ${(typeof contexts)[number]}`;

function drawHookInput(tc: TestCase) {
  const toolName = tc.draw(sampledFrom(["bash", "Bash", "read", "local-tool"]), "tool name");
  const kind = tc.draw(sampledFrom(kinds), "result kind");
  const hasUI = tc.draw(booleans(), "attached UI");
  const discovery = tc.draw(booleans(), "command contains discovery operand");
  const number = tc.draw(integers({ minValue: 0, maxValue: 1000 }), "fixture number");
  const command = discovery
    ? `cat "$(command -v __pi_fixture_${number})"`
    : `printf '%s' fixture-${number}`;
  const toolCall: ToolCallEvent = {
    type: "tool_call",
    toolCallId: `fixture-${number}`,
    toolName,
    input: { command },
  };
  const toolResult: Pick<ToolResultEvent, "content" | "toolName"> = {
    toolName,
    content: [{ type: "text", text: fixtures[kind].text }],
  };
  return { toolCall, toolResult, kind, hasUI, discovery };
}

function assertResult(
  result: ReturnType<ClaudeHandlers["tool_result"]>,
  notifications: ReadonlyArray<ReadonlyArray<string | undefined>>,
  kind: (typeof kinds)[number],
  quarantined: boolean,
  hasUI: boolean,
) {
  const notice: unknown = expect.stringContaining(
    `${fixtures[kind].label}-like bash output quarantined`,
  );
  expect(result).toStrictEqual(
    quarantined ? { content: [{ type: "text", text: notice }] } : undefined,
  );
  const warning = `Quarantined ${kind}-like bash output; it was kept out of the context.`;
  expect(notifications).toStrictEqual(quarantined && hasUI ? [[warning, "warning"]] : []);
}

function assertHooks(
  hooks: ReturnType<typeof loadHooks>,
  tc: TestCase,
  hit: (label: HookLabel) => void,
) {
  const { toolCall, toolResult, kind, hasUI, discovery } = drawHookInput(tc);
  const snapshot = structuredClone([toolCall, toolResult]);
  const notifications: Array<ReadonlyArray<string | undefined>> = [];
  const ctx = {
    hasUI,
    ui: {
      notify: (message: string, level?: string) => {
        notifications.push([message, level]);
      },
    },
  };
  const bash = toolCall.toolName === "bash";
  const decision = hooks.call(toolCall, ctx);
  expect(decision?.block).toBe(bash && discovery ? true : undefined);
  expect(notifications).toStrictEqual([]);
  const result = hooks.result(toolResult, ctx);
  assertResult(result, notifications, kind, bash && kind !== "clean", hasUI);
  expect([toolCall, toolResult]).toStrictEqual(snapshot);
  hit(`${bash ? "bash" : "other"}: ${kind}: ${hasUI ? "UI" : "headless"}`);
}

describe("registered Bash safety hooks", () => {
  test("scopes interception and warnings to the matching Bash event and UI", async () => {
    const hooks = loadHooks();
    const reach = families.flatMap((family) =>
      kinds.flatMap((kind) => contexts.map((ctx) => `${family}: ${kind}: ${ctx}` as const)),
    );
    try {
      await reachRun(propertySettings(), reach, (tc, hit) => {
        assertHooks(hooks, tc, hit);
      });
    } finally {
      await hooks.shutdown(
        { type: "session_shutdown", reason: "quit" },
        { hasUI: false, ui: { notify: () => undefined } },
      );
    }
  });
});
