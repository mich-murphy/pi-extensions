import { rmSync } from "node:fs";
import type {
  ToolCallEvent,
  ProviderConfig,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { assert, describe, expect, test, vi } from "vitest";
import { USAGE_LIMIT_CHANNEL } from "../../shared/usage-limit";
import type { ClaudeHandlers, ClaudeEvents } from "../index";
import registerClaudeProvider from "../index";
import { installFakeClaude } from "./fake-claude-cli";
import { contextFixture, drain, resultMessage, sonnet } from "./fixtures";

function loadExtension() {
  const handlers: Partial<ClaudeHandlers> = {};
  const providers = new Map<string, ProviderConfig>();
  const emitted: Array<{ channel: string; data: unknown }> = [];

  const piMock = {
    registerCommand: () => undefined,
    registerTool: () => undefined,
    on: <K extends keyof ClaudeHandlers>(name: K, handler: ClaudeHandlers[K]) => {
      handlers[name] = handler;
    },
    registerProvider: (name: string, config: ProviderConfig) => {
      providers.set(name, config);
    },
    events: {
      emit: (channel: string, data: unknown) => {
        emitted.push({ channel, data });
      },
    },
  };

  registerClaudeProvider(piMock);
  const noUI = { hasUI: false, ui: { notify: () => undefined } };

  const emit = <K extends keyof ClaudeEvents>(
    name: K,
    event: ClaudeEvents[K],
    ctx: Parameters<ClaudeHandlers[K]>[1] = noUI,
  ): ReturnType<ClaudeHandlers[keyof ClaudeHandlers]> => {
    const handler = handlers[name];

    if (!handler) {
      throw new Error(`test setup: no ${name} handler registered`);
    }

    return handler(event, ctx);
  };

  return { providers, emit, emitted };
}

const binaryOutput: Pick<ToolResultEvent, "content">["content"] = [
  { type: "text", text: "\u0000payload".repeat(5000) },
];

const quarantineNotice: unknown = expect.stringContaining("Binary-like bash output");

function bashCall(command: string): ToolCallEvent {
  return { type: "tool_call", toolCallId: "test", toolName: "bash", input: { command } };
}

describe("extension entry point", () => {
  test("registers every model without the routing fields Pi does not know about", () => {
    const provider = loadExtension().providers.get("claude");

    expect(provider?.models?.map((model) => model.id)).toStrictEqual([
      "claude-5.5-sonnet",
      "claude-5.5-opus",
      "claude-5.2-fable",
      "claude-5.5-haiku",
      "claude-4.5-haiku",
    ]);
    assert(provider?.models !== undefined, "test setup: provider not registered");

    for (const model of provider.models) {
      expect(model).not.toHaveProperty("sdkModel");
      expect(model).not.toHaveProperty("canonicalModel");
    }
  });
});

describe("recovery hook overhead", () => {
  test("does not read history for ordinary messages or successful reserved results", () => {
    const { emit } = loadExtension();
    let reads = 0;

    const ctx = {
      hasUI: false,
      ui: { notify: () => undefined },
      sessionManager: {
        getBranch: () => {
          reads++;

          return [];
        },
      },
    };

    void emit("message_end", { message: { role: "user", content: "hello", timestamp: 0 } }, ctx);
    void emit(
      "message_end",
      {
        message: {
          role: "toolResult",
          toolCallId: "normal",
          toolName: "read",
          content: [],
          isError: true,
          timestamp: 0,
        },
      },
      ctx,
    );
    void emit(
      "message_end",
      {
        message: {
          role: "toolResult",
          toolCallId: "reserved",
          toolName: "pi_claude_sdk_validation_error",
          content: [],
          isError: false,
          timestamp: 0,
        },
      },
      ctx,
    );
    expect(reads).toBe(0);
  });
});

describe("usage limit notices", () => {
  test(
    "publishes the reset time on the shared usage-limit channel",
    { timeout: 30_000 },
    async () => {
      const claude = installFakeClaude({
        version: "2.1.317",
        turn: [
          { type: "system", subtype: "init", claude_code_version: "2.1.317" },
          {
            type: "rate_limit_event",
            rate_limit_info: { status: "rejected", resetsAt: 1_792_548_000 },
            uuid: "u",
            session_id: "s",
          },
          resultMessage({ is_error: true, terminal_reason: "blocking_limit" }),
        ],
      });
      vi.stubEnv("PI_CLAUDE_PATH", claude.path);

      try {
        const { providers, emitted } = loadExtension();
        const config = providers.get("claude");
        assert(config?.streamSimple !== undefined, "test setup: provider not registered");
        const context = contextFixture({ messages: [{ role: "user", content: "hi" }], tools: [] });

        await drain(config.streamSimple(sonnet, context, {}));

        expect(emitted).toStrictEqual([
          {
            channel: USAGE_LIMIT_CHANNEL,
            data: { provider: "claude", resetsAt: 1_792_548_000_000 },
          },
        ]);
      } finally {
        vi.unstubAllEnvs();
        rmSync(claude.directory, { recursive: true, force: true });
      }
    },
  );
});

describe("bash output safety hooks", () => {
  const noModel = { hasUI: false, ui: { notify: () => undefined } };

  test.each([
    { provider: "claude", expected: ["bash-output-safety", "claude-scratchpad", "mm-mode"] },
    { provider: "claude-sdk", expected: ["bash-output-safety", "claude-scratchpad", "mm-mode"] },
    { provider: "openai", expected: ["bash-output-safety", "mm-mode"] },
  ])(
    "adds scratchpad guidance for provider $provider only when it is Claude, and keeps other sections",
    ({ provider, expected }) => {
      const sections = { "mm-mode": "Router." };

      const result = loadExtension().emit(
        "before_agent_start",
        { systemPromptOptions: { sections } },
        { ...noModel, model: { provider } },
      );

      expect(result).toBeUndefined();
      expect(Object.keys(sections).toSorted()).toStrictEqual(expected);
      expect(sections["mm-mode"]).toBe("Router.");
      expect(sections).toHaveProperty(
        "bash-output-safety",
        expect.stringMatching(/^Bash output safety: never cat/u),
      );
    },
  );

  test("warns in claude-scratchpad guidance that /tmp/claude-* scratchpads are ephemeral", () => {
    const sections: Record<string, string> = {};

    void loadExtension().emit(
      "before_agent_start",
      { systemPromptOptions: { sections } },
      { ...noModel, model: { provider: "claude" } },
    );

    expect(sections["claude-scratchpad"]).toContain("/tmp/claude-* scratchpads are ephemeral");
    expect(sections["claude-scratchpad"]).toContain("verify recorded scratch paths still exist");
  });

  test("adds only the bash output rule when no model is selected", () => {
    const sections = { "mm-mode": "Router." };

    const result = loadExtension().emit(
      "before_agent_start",
      { systemPromptOptions: { sections } },
      noModel,
    );

    expect(result).toBeUndefined();

    expect(Object.keys(sections).toSorted()).toStrictEqual(["bash-output-safety", "mm-mode"]);
  });

  test("blocks a bash command that dumps a discovered executable, and nothing else", () => {
    const { emit } = loadExtension();

    const refusal: unknown = expect.stringContaining(
      "Blocked, so the command did not run: it may print an executable, or its shell syntax cannot be checked.",
    );

    expect(emit("tool_call", bashCall("cat $(which node)"))).toMatchObject({
      block: true,
      reason: refusal,
    });
    expect(emit("tool_call", bashCall("cat package.json"))).toBeUndefined();
    expect(
      emit("tool_call", {
        type: "tool_call",
        toolCallId: "test",
        toolName: "read",
        input: { path: "$(which cat)" },
      }),
    ).toBeUndefined();
  });

  test("quarantines suspicious bash results and warns when a UI is attached", () => {
    const { emit } = loadExtension();
    const notifications: Array<ReadonlyArray<unknown>> = [];

    const ui = {
      hasUI: true,
      ui: {
        notify: (...args: ReadonlyArray<unknown>) => {
          notifications.push(args);
        },
      },
    };

    const result = emit("tool_result", { toolName: "bash", content: binaryOutput }, ui);

    expect(result).toStrictEqual({ content: [{ type: "text", text: quarantineNotice }] });
    const warning: unknown = expect.stringContaining("Quarantined binary-like");
    expect(notifications).toStrictEqual([[warning, "warning"]]);
    expect(emit("tool_result", { toolName: "bash", content: binaryOutput })).toStrictEqual(result);
  });

  test("preserves structuredContent when quarantining bash results", () => {
    const { emit } = loadExtension();

    const structuredContent = {
      output: "\u0000payload".repeat(5000),
      truncated: false,
      exit_code: 2,
      wall_time_seconds: 1.5,
    };

    const result = emit("tool_result", {
      toolName: "bash",
      content: binaryOutput,
      structuredContent,
    });

    expect(result).toStrictEqual({
      content: [{ type: "text", text: quarantineNotice }],
      structuredContent: {
        output: quarantineNotice,
        truncated: false,
        exit_code: 2,
        wall_time_seconds: 1.5,
      },
    });
  });

  test("leaves clean bash results and other tools' results untouched", () => {
    const { emit } = loadExtension();

    expect(
      emit("tool_result", { toolName: "bash", content: [{ type: "text", text: "ok" }] }),
    ).toBeUndefined();
    expect(emit("tool_result", { toolName: "read", content: binaryOutput })).toBeUndefined();
  });

  test("quarantines suspicious bash results already recorded in the context", () => {
    const user = { role: "user" as const, content: "inspect it", timestamp: 0 };

    const recorded = {
      role: "toolResult" as const,
      timestamp: 0,
      isError: false,
      toolName: "bash",
      toolCallId: "c",
      content: binaryOutput,
    };

    const result = loadExtension().emit("context", { messages: [user, recorded] });

    expect(result).toStrictEqual({
      messages: [user, { ...recorded, content: [{ type: "text", text: quarantineNotice }] }],
    });
  });
});
