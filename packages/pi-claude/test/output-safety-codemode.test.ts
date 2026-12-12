import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { assert, describe, expect, test } from "vitest";
import registerClaudeProvider from "../index";
import { sonnet } from "./fixtures";

const ScriptOutcome = Schema.Struct({
  ansi: Schema.Struct({
    exit_code: Schema.Number,
    wall_time_seconds: Schema.Number,
    length: Schema.Number,
    hasMarker: Schema.Boolean,
    quarantined: Schema.Boolean,
  }),
  binary: Schema.Struct({
    exit_code: Schema.Number,
    wall_time_seconds: Schema.Number,
    output: Schema.String,
  }),
});

const decodeOutcome = Schema.decodeUnknownSync(Schema.fromJsonString(ScriptOutcome));

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const CODEMODE_SCRIPT = [
  "const ansi = await tools.bash({",
  `  command: "node -e 'process.stdout.write((\\"\\\\x1b[31mFAIL\\\\x1b[0m \\\\x1b]8;;https://example.com\\\\x1b\\\\\\\\link\\\\x1b]8;;\\\\x1b\\\\\\\\ ok\\\\n\\").repeat(120))'"`,
  "});",
  "const binary = await tools.bash({",
  `  command: "node -e 'process.stdout.write(Buffer.alloc(6000, 0)); process.exit(3)'"`,
  "});",
  "return JSON.stringify({",
  "  ansi: {",
  "    exit_code: ansi.exit_code,",
  "    wall_time_seconds: ansi.wall_time_seconds,",
  "    length: ansi.output.length,",
  '    hasMarker: ansi.output.includes("FAIL"),',
  '    quarantined: ansi.output.includes("quarantined"),',
  "  },",
  "  binary: {",
  "    exit_code: binary.exit_code,",
  "    wall_time_seconds: binary.wall_time_seconds,",
  "    output: binary.output,",
  "  },",
  "});",
].join("\n");

function registerScriptedProvider(pi: ExtensionAPI): void {
  registerClaudeProvider(pi);
  let turn = 0;
  const { provider: _provider, ...baseModel } = sonnet;

  pi.registerProvider("scripted", {
    api: "scripted-output-safety",
    apiKey: "offline",
    baseUrl: "offline://test",
    models: [{ ...baseModel, id: "scripted-model", api: "scripted-output-safety" }],
    streamSimple: (model) => {
      turn += 1;
      const stream = createAssistantMessageEventStream();

      const message =
        turn === 1
          ? {
              role: "assistant" as const,
              content: [
                {
                  type: "toolCall" as const,
                  id: "cm-output-safety",
                  name: "codemode",
                  arguments: { code: CODEMODE_SCRIPT },
                },
              ],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: ZERO_USAGE,
              stopReason: "toolUse" as const,
              timestamp: Date.now(),
            }
          : {
              role: "assistant" as const,
              content: [{ type: "text" as const, text: "done" }],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: ZERO_USAGE,
              stopReason: "stop" as const,
              timestamp: Date.now(),
            };

      queueMicrotask(() => {
        stream.push({ type: "done", reason: message.stopReason, message });
      });

      return stream;
    },
  });
}

function extractToolResultOutcome(
  entries: ReturnType<SessionManager["getEntries"]>,
  toolCallId: string,
) {
  const toolResult = entries.find(
    (entry) =>
      entry.type === "message" &&
      entry.message.role === "toolResult" &&
      entry.message.toolCallId === toolCallId,
  );

  assert(toolResult?.type === "message" && toolResult.message.role === "toolResult");

  const text = toolResult.message.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n");

  const jsonStart = text.indexOf("{");
  const jsonEnd = text.lastIndexOf("}");
  assert(jsonStart !== -1 && jsonEnd > jsonStart, `expected JSON in: ${text}`);

  return {
    isError: toolResult.message.isError,
    outcome: decodeOutcome(text.slice(jsonStart, jsonEnd + 1)),
  };
}

describe("bash output safety in Pi 1.10.0 codemode only mode", () => {
  test("passes ANSI output untouched and keeps structured bash fields when binary output is quarantined", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-claude-safety-cm-"));

    const settingsManager = SettingsManager.inMemory({
      codemode: { mode: "only" },
      retry: { enabled: false },
      compaction: { enabled: false },
    });

    const manager = SessionManager.create(dir, dir);

    const resourceLoader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noContextFiles: true,
      extensionFactories: [
        createCodemodeExtension(),
        (pi) => {
          registerScriptedProvider(pi);
        },
      ],
    });

    let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;

    try {
      await resourceLoader.reload();
      ({ session } = await createAgentSession({
        cwd: dir,
        agentDir: dir,
        model: {
          ...sonnet,
          id: "scripted-model",
          provider: "scripted",
          api: "scripted-output-safety",
        },
        resourceLoader,
        settingsManager,
        sessionManager: manager,
        tools: ["bash", "codemode"],
      }));

      await session.prompt("Run bash checks");

      const { isError, outcome } = extractToolResultOutcome(
        manager.getEntries(),
        "cm-output-safety",
      );

      expect(isError).toBe(false);
      expect(outcome.ansi.exit_code).toBe(0);
      expect(outcome.ansi.length).toBeGreaterThan(4096);
      expect(outcome.ansi.hasMarker).toBe(true);
      expect(outcome.ansi.quarantined).toBe(false);

      expect(outcome.binary.exit_code).toBe(3);
      expect(outcome.binary.wall_time_seconds).toBeGreaterThanOrEqual(0);
      expect(outcome.binary.output).toContain("Binary-like bash output quarantined by pi-claude");
      expect(outcome.binary.output).toContain("exit code 3");
    } finally {
      session?.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
