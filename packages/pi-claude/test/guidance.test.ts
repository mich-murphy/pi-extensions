import { lstat, mkdir, mkdtemp, readFile, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { assert, describe, expect, test } from "vitest";
import { createAgentSdkStream } from "../bridge";
import registerClaudeProvider from "../index";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import {
  deliverToolUse,
  drain,
  installedHook,
  resultMessage,
  sdkContentRecords,
  sdkPromptFixture,
  sonnet,
  textDelta,
} from "./fixtures";

type Session = Awaited<ReturnType<typeof createAgentSession>>["session"];

type SdkTurn = {
  readonly tools: ReadonlyArray<string>;
  readonly wire: string;
  readonly systemPrompt: unknown;
};

const stockTools = ["read", "bash", "edit", "write"];

function scratchDirectory(turn: SdkTurn | undefined): string | undefined {
  return /<claude-scratchpad>\nPi session scratch directory: `(?<path>[^`]+)`\./u.exec(
    turn?.wire ?? "",
  )?.groups?.path;
}

async function expectPrivateDirectory(path: string): Promise<void> {
  const stat = await lstat(path);
  expect(stat.isDirectory()).toBe(true);
  const uid = process.getuid?.();
  if (uid !== undefined) {
    assert.equal(stat.uid, uid);
    assert.equal(stat.mode & 0o777, 0o700);
  }
}

async function withSession(
  tools: Array<string>,
  check: (session: Session, turns: Array<SdkTurn>, resume: () => Promise<Session>) => Promise<void>,
  { codemode = false, blockBash = false } = {},
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pi-claude-guidance-"));
  const cwd = join(dir, ".herdr", "worktrees", "pi-extensions", "fix-claude-stable-scratchpad");
  await mkdir(cwd, { recursive: true });
  const settingsManager = SettingsManager.inMemory({
    codemode: { mode: codemode ? "only" : "on" },
    retry: { enabled: false },
    compaction: { enabled: false },
  });
  const turns: Array<SdkTurn> = [];
  const declared: Array<string> = [];
  const run = createClaudeAgentSdkRunner({
    claudeExecutable: "/usr/bin/claude",
    validationRecovery: "pi-tool-loop",
    sdkEnvironment: { PATH: "/bin" },
    createMcpServer(config) {
      declared.push(...(config.tools ?? []).map((tool) => tool.name));

      return createSdkMcpServer(config);
    },
    async *runSdkQuery(params) {
      const [message] = await drain(sdkPromptFixture(params.prompt));
      const wire = sdkContentRecords(message)
        .map((block) => (typeof block.text === "string" ? block.text : ""))
        .join("\n");
      turns.push({ tools: declared.splice(0), wire, systemPrompt: params.options?.systemPrompt });

      if (blockBash && turns.length === 1) {
        await deliverToolUse(installedHook(params), {
          id: "guidance-blocked-bash",
          toolName: "mcp__pi__bash",
          input: { command: 'cat "$(command -v __pi_guidance_fixture)"' },
        });
        yield resultMessage({ terminal_reason: "tool_deferred" });
      } else {
        yield textDelta("guidance-complete");
        yield resultMessage();
      }
    },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    extensionFactories: [
      ...(codemode ? [createCodemodeExtension()] : []),
      (pi) => {
        registerClaudeProvider(pi);
        pi.registerProvider("claude", {
          api: "claude",
          apiKey: "offline",
          baseUrl: "offline://test",
          models: [{ ...sonnet }],
          streamSimple: (model, context, options) =>
            createAgentSdkStream({ model, context, options, run }),
        });
      },
    ],
  });
  const manager = SessionManager.create(cwd, dir);
  let session: Session | undefined;

  async function startSession(sessionManager: SessionManager): Promise<Session> {
    await resourceLoader.reload();
    ({ session } = await createAgentSession({
      cwd,
      agentDir: dir,
      model: sonnet,
      resourceLoader,
      settingsManager,
      sessionManager,
      tools,
    }));

    return session;
  }

  try {
    const first = await startSession(manager);
    await check(first, turns, async () => {
      const file = manager.getSessionFile();
      assert(file !== undefined);
      session?.dispose();

      return startSession(SessionManager.open(file));
    });
  } finally {
    session?.dispose();
    for (const path of new Set(turns.map((turn) => scratchDirectory(turn)))) {
      if (path !== undefined) {
        await rmdir(path);
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
}

function expectGuidance(turn: SdkTurn | undefined, tools: ReadonlyArray<string>): void {
  assert(turn !== undefined);
  expect(turn.tools.toSorted()).toStrictEqual(tools.toSorted());
  expect.soft(turn.wire).toContain("never cat an executable or print raw binary/base64 data.");
  expect
    .soft(turn.wire)
    .toContain(
      "If the current Pi tools provide shell access, use available utilities such as file, otool, or strings",
    );
  expect.soft(turn.wire).toContain("inspect encoded files via metadata instead of stdout");
  expect(scratchDirectory(turn), "scratch directory delivered to the SDK").toBeDefined();
  expect.soft(turn.wire).toContain("not any scratchpad suggested by Claude Code");
  expect.soft(turn.wire).toContain("When saving durable or hard-to-recreate files");
  expect(turn.systemPrompt).not.toContain("Use the declared tool");
  expect(turn.systemPrompt).toContain("If no tool is available");
  expect
    .soft(turn.systemPrompt)
    .toEqual(
      expect.stringContaining(
        "To use an available tool, invoke its declared mcp__pi__ tool directly",
      ),
    );
}

describe("Pi instructions in SDK requests", () => {
  test("a short private scratch directory survives turns, Pi reload and session resume", async () => {
    await withSession([], async (session, turns, resume) => {
      await session.prompt("First turn.");
      const path = scratchDirectory(turns[0]);
      assert(path !== undefined, "first SDK query did not receive a Pi session scratch directory");
      const canonicalPath = await realpath(path);
      expect(Buffer.byteLength(join(canonicalPath, "tmux.sock"))).toBeLessThanOrEqual(94);

      await expectPrivateDirectory(path);

      const marker = join(path, "retained.txt");
      await writeFile(marker, "first turn");
      try {
        await session.prompt("Second turn.");
        await session.reload();
        await session.prompt("After reload.");
        const resumed = await resume();
        expect(resumed.sessionId).toBe(session.sessionId);
        await resumed.prompt("After resume.");
        expect(turns.map((turn) => scratchDirectory(turn))).toStrictEqual([path, path, path, path]);
        await expect(readFile(marker, "utf8")).resolves.toBe("first turn");
      } finally {
        await rm(marker, { force: true });
      }
    });
  });

  test("SDK guidance stays applicable as Bash and then all tools are removed", async () => {
    await withSession(
      stockTools,
      async (session, turns) => {
        await session.prompt("Check guidance.");
        expect(turns).toHaveLength(2);
        expectGuidance(turns[0], stockTools);
        expect(turns[1]?.wire).toContain("Blocked, so the command did not run");

        session.setActiveToolsByName(["read"]);
        await session.prompt("Check guidance with read only.");
        expectGuidance(turns[2], ["read"]);
        expect(turns[2]?.wire).toContain(
          '<past-result id="guidance-blocked-bash" tool="bash" error>',
        );
        expect
          .soft(turns[2]?.wire)
          .toContain(
            'If the current Pi tools provide shell access, use an available utility such as file "$(which COMMAND)", otool, or strings. If a file-writing tool is available, use it for literal content.',
          );

        session.setActiveToolsByName([]);
        await session.prompt("Check guidance without tools.");
        expect(turns).toHaveLength(4);
        expectGuidance(turns[3], []);
        expect(session.getLastAssistantText()).toBe("guidance-complete");
      },
      { blockBash: true },
    );
  });

  test.each([
    { shell: true, tools: ["read", "codemode", "bash"] },
    { shell: false, tools: ["read", "codemode"] },
  ])("codemode-only SDK guidance with a Bash script route: $shell", async ({ shell, tools }) => {
    await withSession(
      tools,
      async (session, turns) => {
        await session.prompt("Check codemode guidance.");
        expect(turns).toHaveLength(1);
        expectGuidance(turns[0], ["codemode"]);
        const [turn] = turns;
        assert(turn !== undefined);
        const codemode = /<codemode>[\s\S]*?<\/codemode>/u.exec(turn.wire)?.[0];
        assert(codemode !== undefined);
        expect(codemode).toContain("declare const tools: { read(");
        expect(codemode.includes("declare const tools: { bash(")).toBe(shell);
        expect(session.getLastAssistantText()).toBe("guidance-complete");
      },
      { codemode: true },
    );
  });
});
