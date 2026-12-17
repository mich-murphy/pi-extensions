import { randomUUID } from "node:crypto";
import { mkdtempSync, rmdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ProviderConfig, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { sampledFrom, text } from "@hegeldev/hegel/generators";
import { assert, describe, expect, test, vi } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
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
const noModel = { hasUI: false, ui: { notify: () => undefined } };

function scratchPath(section: string | undefined): string {
  const path = /^Pi session scratch directory: `(?<path>[^`]+)`\./u.exec(section ?? "")?.groups
    ?.path;
  assert(path !== undefined, `missing Pi session scratch directory in: ${section}`);

  return path;
}

function removeScratchSection(sections: Record<string, string>): void {
  const scratch = sections["claude-scratchpad"];
  if (scratch !== undefined) {
    rmdirSync(scratchPath(scratch));
  }
}

function scratchSection(
  emit: ReturnType<typeof loadExtension>["emit"],
  sessionManager: SessionManager,
  provider: string,
): string | undefined {
  const sections: Record<string, string> = {};
  void emit(
    "before_agent_start",
    { systemPromptOptions: { sections } },
    {
      ...noModel,
      model: { provider },
      sessionManager,
    },
  );

  return sections["claude-scratchpad"];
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
      ...noModel,
      sessionManager: {
        getSessionId: () => "session",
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
  test.each([
    {
      provider: "claude",
      expected: ["bash-output-safety", "claude-scratchpad", "mm-mode"],
      idReads: 1,
    },
    {
      provider: "claude-sdk",
      expected: ["bash-output-safety", "claude-scratchpad", "mm-mode"],
      idReads: 1,
    },
    { provider: "openai", expected: ["bash-output-safety", "mm-mode"], idReads: 0 },
  ])(
    "adds scratchpad guidance for provider $provider only when it is Claude, and keeps other sections",
    ({ provider, expected, idReads }) => {
      const sections: Record<string, string> = {};
      sections["mm-mode"] = "Router.";
      const sessionManager = SessionManager.inMemory();
      const getSessionId = vi.spyOn(sessionManager, "getSessionId");
      const result = loadExtension().emit(
        "before_agent_start",
        { systemPromptOptions: { sections } },
        { ...noModel, model: { provider }, sessionManager },
      );

      removeScratchSection(sections);
      expect(getSessionId).toHaveBeenCalledTimes(idReads);
      expect(result).toBeUndefined();
      expect(Object.keys(sections).toSorted()).toStrictEqual(expected);
      expect(sections["mm-mode"]).toBe("Router.");
      expect(sections).toHaveProperty(
        "bash-output-safety",
        expect.stringMatching(/^Bash output safety: never cat/u),
      );
    },
  );

  test("scratch directory identity follows the Pi session ID, not cwd or extension instance", () => {
    const extensions = [loadExtension(), loadExtension()] as const;
    const namespace = randomUUID();

    assertHegel(propertySettings(), (tc) => {
      const suffix = tc.draw(text({ alphabet: "aAzZ019._-", maxSize: 512 }), "session suffix");
      const ending = tc.draw(sampledFrom(["a", "A"]), "end of second session ID");
      const cwd = "/Users/michael/.herdr/worktrees/pi-extensions/fix-claude-stable-scratchpad";
      const subdir = tc.draw(
        text({ alphabet: "az09é界_-. ", minSize: 1, maxSize: 128 }),
        "worktree subdir",
      );
      const otherCwd = tc.draw(sampledFrom([cwd, `${cwd}/${subdir}`]), "second cwd");
      const provider = tc.draw(sampledFrom(["claude", "claude-sdk"]), "Claude provider");
      const extension = extensions[tc.draw(sampledFrom([0, 1] as const), "extension instance")];
      const a = SessionManager.inMemory(cwd, { id: `${namespace}-${suffix}a` });
      const b = SessionManager.inMemory(otherCwd, { id: `${namespace}-${suffix}${ending}` });
      const firstPath = scratchPath(scratchSection(extensions[0].emit, a, "claude"));
      const paths = new Set([firstPath]);

      try {
        const secondPath = scratchPath(scratchSection(extension.emit, b, provider));
        paths.add(secondPath);
        expect(secondPath === firstPath).toBe(ending === "a");
      } finally {
        for (const path of paths) {
          rmdirSync(path);
        }
      }
    });
  });

  test("refuses a symlink in place of the private scratch directory", () => {
    const { emit } = loadExtension();
    const manager = SessionManager.inMemory();
    const path = scratchPath(scratchSection(emit, manager, "claude"));
    const target = mkdtempSync(join(tmpdir(), "pi-claude-scratch-target-"));
    rmdirSync(path);

    try {
      symlinkSync(target, path, "junction");
      expect(() => scratchSection(emit, manager, "claude")).toThrow(/not a private directory/u);
    } finally {
      rmSync(path, { force: true });
      rmdirSync(target);
    }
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
