import { randomUUID } from "node:crypto";
import fs, {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ProviderConfig, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { booleans, sampledFrom, text } from "@hegeldev/hegel/generators";
import { assert, describe, expect, test, vi } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import { USAGE_LIMIT_CHANNEL } from "../../shared/usage-limit";
import type { ClaudeContext, ClaudeHandlers, ClaudeEvents } from "../index";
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
  ctx: ClaudeContext = noModel,
): string | undefined {
  const sections: Record<string, string> = {};
  void emit(
    "before_agent_start",
    { systemPromptOptions: { sections } },
    {
      ...ctx,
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
        getHeader: () => null,
        getSessionFile: () => undefined,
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

const worktree = "/Users/michael/.herdr/worktrees/pi-extensions/fix-claude-stable-scratchpad";

function withTempFixture(check: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "pi-claude-scratch-test-"));

  try {
    check(root);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}

function withLinuxPlatform(check: () => void): void {
  const platform = process.platform;
  try {
    Object.defineProperty(process, "platform", { value: "linux" });
    check();
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
  }
}

function withScratchPaths(
  check: (observe: (manager: SessionManager, provider?: string) => string) => void,
): void {
  const paths = new Set<string>();
  const observe = (manager: SessionManager, provider = "claude") => {
    const path = scratchPath(scratchSection(loadExtension().emit, manager, provider));
    paths.add(path);

    return path;
  };

  try {
    check(observe);
  } finally {
    for (const path of paths) {
      rmdirSync(path);
    }
  }
}

function expectPrivateScratch(path: string): void {
  const uid = process.getuid?.();
  for (const directory of [path, dirname(path)]) {
    const stat = lstatSync(directory);
    expect(stat.isDirectory(), `${directory} must not be a symlink`).toBe(true);
    expect(stat.uid, `owner of ${directory}`).toBe(uid);
    expect(stat.mode & 0o777, `permissions of ${directory}`).toBe(0o700);
  }
  expect(Buffer.byteLength(join(realpathSync(path), "tmux.sock"))).toBeLessThan(104);
}

function reopen(manager: SessionManager, cwd: string): SessionManager {
  const file = manager.getSessionFile();
  assert(file !== undefined);
  manager.appendMessage({ role: "user", content: "offline", timestamp: 0 });

  return SessionManager.open(file, undefined, cwd);
}

describe("Pi scratch directories", () => {
  test("isolates two project transcripts with the same custom ID", () => {
    withTempFixture((root) => {
      const id = `debug-${randomUUID()}`;
      const a = SessionManager.create(join(worktree, "a"), join(root, "a"), { id });
      const b = SessionManager.create(join(worktree, "b"), join(root, "b"), { id });

      withScratchPaths((observe) => {
        expect(observe(a)).not.toBe(observe(b));
      });
    });
  });

  test("puts the scratch leaf under an owner-only parent even with a non-sticky TMPDIR", () => {
    withTempFixture((root) => {
      chmodSync(root, 0o770);
      vi.stubEnv("TMPDIR", root);
      withLinuxPlatform(() => {
        withScratchPaths((observe) => {
          expectPrivateScratch(observe(SessionManager.inMemory()));
        });
      });
    });
  });

  test("keeps a short scratch directory when a resumed transcript sees a different TMPDIR", () => {
    withTempFixture((root) => {
      const longTemp = join(root, "é".repeat(80));
      mkdirSync(longTemp);
      const manager = SessionManager.create(worktree, join(root, "sessions"));

      withLinuxPlatform(() => {
        withScratchPaths((observe) => {
          vi.stubEnv("TMPDIR", root);
          const before = observe(manager);
          const resumed = reopen(manager, join(worktree, "relocated"));
          vi.stubEnv("TMPDIR", longTemp);
          const after = observe(resumed);
          expect.soft(after, "path on resume").toBe(before);
          expect(Buffer.byteLength(join(realpathSync(after), "tmux.sock"))).toBeLessThan(104);
        });
      });
    });
  });

  test("chooses a private fallback for a symlink in place of the scratch leaf", () => {
    withTempFixture((root) => {
      const manager = SessionManager.inMemory();
      const { emit } = loadExtension();
      const blocked = scratchPath(scratchSection(emit, manager, "claude"));
      rmdirSync(blocked);
      symlinkSync(root, blocked, "junction");

      try {
        withScratchPaths((observe) => {
          const fallback = observe(manager);
          expect(fallback).not.toBe(blocked);
          expectPrivateScratch(fallback);
          rmSync(blocked);
          expect(observe(manager)).toBe(fallback);
        });
      } finally {
        rmSync(blocked, { force: true });
      }
    });
  });

  test.each([true, false])(
    "warns once without advertising a path when setup is denied (hasUI: %s)",
    (hasUI) => {
      const manager = SessionManager.inMemory();
      const notify = vi.fn<(message: string, level?: string) => void>();
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const denied = Object.assign(new Error("sandbox denied scratch mkdir"), { code: "EACCES" });
      const mkdir = vi.spyOn(fs, "mkdirSync").mockImplementation(() => {
        throw denied;
      });
      syncBuiltinESMExports();
      const ctx = { hasUI, ui: { notify } };

      try {
        for (const extension of [loadExtension(), loadExtension()]) {
          const guidance = scratchSection(extension.emit, manager, "claude", ctx);
          expect(guidance).toContain("scratch directory unavailable");
          expect(guidance).not.toContain("`/");
        }
        expect(notify.mock.calls).toHaveLength(Number(hasUI));
        expect(stderr.mock.calls).toHaveLength(Number(!hasUI));
      } finally {
        mkdir.mockRestore();
        syncBuiltinESMExports();
        stderr.mockRestore();
      }
    },
  );

  test("scratch paths are private and short, and equal only for the same transcript", () => {
    withTempFixture((root) => {
      assertHegel(propertySettings(), (tc) => {
        const suffix = tc.draw(text({ alphabet: "aAzZ019._-", maxSize: 180 }), "custom ID suffix");
        const subdir = tc.draw(text({ alphabet: "az09é界_-. ", maxSize: 128 }), "cwd tail");
        const cwd = join(worktree, subdir);
        const otherCwd = tc.draw(
          sampledFrom([cwd, join(worktree, "other", subdir)]),
          "resumed cwd",
        );
        const id = `${randomUUID()}-${suffix}a`;
        const otherId = tc.draw(sampledFrom([id, `${id}B`]), "second transcript ID");
        const provider = tc.draw(sampledFrom(["claude", "claude-sdk"]), "Claude provider");
        const tempEnv = tc.draw(text(), "arbitrary TMPDIR");
        const persisted = tc.draw(booleans(), "persisted transcript");
        const a = makeScratchSession(persisted, cwd, join(root, "a"), id);
        const b = makeScratchSession(persisted, otherCwd, join(root, "b"), otherId);
        const resumed = resumeScratchSession(a, otherCwd);

        withLinuxPlatform(() => {
          withScratchPaths((observe) => {
            vi.stubEnv("TMPDIR", root);
            const path = observe(a);
            const otherPath = observe(b);
            expect(otherPath).not.toBe(path);
            vi.stubEnv("TMPDIR", tempEnv);
            expect(observe(resumed, provider)).toBe(path);
            expectPrivateScratch(path);
            expectPrivateScratch(otherPath);
          });
        });
      });
    });
  });
});

function makeScratchSession(
  persisted: boolean,
  cwd: string,
  dir: string,
  id: string,
): SessionManager {
  return persisted ? SessionManager.create(cwd, dir, { id }) : SessionManager.inMemory(cwd, { id });
}

function resumeScratchSession(manager: SessionManager, cwd: string): SessionManager {
  return manager.getSessionFile() === undefined ? manager : reopen(manager, cwd);
}
