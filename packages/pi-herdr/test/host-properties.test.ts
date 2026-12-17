import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AssistantMessage, JsonObject, Model } from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  createAgentSession,
  createCodemodeExtension,
  createToolSearchExtension,
} from "@earendil-works/pi-coding-agent";
import type {
  AgentSession,
  CreateAgentSessionOptions,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Effect, Option, Schema } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createAreas } from "../../pi-feedback/report-area.ts";
import { createSocketTransport } from "../client.ts";
import type { HerdrEnvironment, HerdrTransport } from "../client.ts";
import { registerHerdr } from "../herdr.ts";
import { startFakeHerdrServer } from "./fake-herdr.ts";
import type { FakeHerdrServer } from "./fake-herdr.ts";
import { startFaultSocketServer } from "./fault-socket.ts";
import type { FaultSocketServer } from "./fault-socket.ts";
import {
  activeEnvironment,
  createFakeHost,
  defaultStubResult,
  requireTool,
  stubTransport,
} from "./property-helpers.ts";

const NamingOutputSchema = Schema.Struct({
  dottedApi: Schema.String,
  hasNestedHelper: Schema.Boolean,
});

const decodeNamingOutput = Schema.decodeUnknownSync(Schema.fromJsonString(NamingOutputSchema));

const WorkflowOutputSchema = Schema.Struct({
  docsLen: Schema.Number,
  hasPaneType: Schema.Boolean,
  snapCount: Schema.Number,
  agentKind: Schema.String,
  listLen: Schema.Number,
});

const decodeWorkflowOutput = Schema.decodeUnknownSync(Schema.fromJsonString(WorkflowOutputSchema));

const ToolResultEventSchema = Schema.Struct({
  type: Schema.Literal("tool_execution_end"),
  toolName: Schema.Literal("codemode"),
  result: Schema.optionalKey(
    Schema.Struct({
      content: Schema.Array(
        Schema.Struct({
          type: Schema.String,
          text: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
});

const decodeCodemodeEndEvent = Schema.decodeUnknownOption(ToolResultEventSchema);

async function runCodemodeTool(session: AgentSession, code: string): Promise<string> {
  const codemodeTool = session.agent.state.tools.find((tool) => tool.name === "codemode");
  assert.ok(codemodeTool !== undefined, "codemode tool not active");
  const result = await codemodeTool.execute("call-codemode", { code }, undefined, undefined);
  const combined = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
  const jsonLine = combined.split("\n").find((line) => line.startsWith("{") && line.endsWith("}"));

  return jsonLine ?? combined;
}

async function runWorkflowPrompt(session: AgentSession): Promise<string> {
  const runner = session.extensionRunner;
  assert.ok(runner !== undefined);
  const model = runner.getModelRegistry().find("herdr-prop", "scripted");
  assert.ok(model !== undefined);
  await session.setModel(model);
  await session.bindExtensions({});

  let codemodeText = "";
  session.subscribe((event) => {
    const parsed = decodeCodemodeEndEvent(event);

    if (Option.isSome(parsed)) {
      const parts = parsed.value.result?.content ?? [];
      codemodeText = parts
        .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
        .join("\n");
    }
  });

  await session.prompt("run workflow");
  const jsonLine = codemodeText
    .split("\n")
    .find((line) => line.startsWith("{") && line.endsWith("}"));

  return jsonLine ?? "{}";
}

function createScriptedProvider(
  turns: ReadonlyArray<ReadonlyArray<{ readonly name: string; readonly arguments: JsonObject }>>,
) {
  let turnIndex = 0;

  return (pi: ExtensionAPI): void => {
    pi.registerProvider("herdr-prop", {
      baseUrl: "http://127.0.0.1:1",
      apiKey: "unused",
      api: "herdr-prop-api",
      models: [
        {
          id: "scripted",
          name: "Scripted",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 4096,
        },
      ],
      streamSimple: (model: Model<string>) => {
        const stream = createAssistantMessageEventStream();
        const calls = turns[turnIndex] ?? [];
        turnIndex += 1;
        const message: AssistantMessage = {
          role: "assistant",
          content:
            calls.length > 0
              ? calls.map((call, idx) => ({
                  type: "toolCall" as const,
                  id: `call_${String(turnIndex)}_${String(idx)}`,
                  name: call.name,
                  arguments: call.arguments,
                }))
              : [{ type: "text", text: "done" }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: calls.length > 0 ? "toolUse" : "stop",
          timestamp: Date.now(),
        };

        queueMicrotask(() => {
          stream.push({ type: "start", partial: message });
          stream.push({
            type: "done",
            reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
            message,
          });
        });

        return stream;
      },
    });
  };
}

async function createInProcessSession(options: {
  readonly cwd: string;
  readonly agentDir: string;
  readonly herdrEnv: HerdrEnvironment;
  readonly transport?: HerdrTransport;
  readonly settings?: Record<string, Schema.Json>;
  readonly tools?: Array<string>;
  readonly noTools?: "all" | "builtin";
  readonly withToolSearch?: boolean;
  readonly extraExtensions?: ReadonlyArray<(pi: ExtensionAPI) => void>;
}) {
  const settingsManager = SettingsManager.inMemory(options.settings ?? {});
  const transportFactory = options.transport;
  const factories: Array<(pi: ExtensionAPI) => void> = [
    createCodemodeExtension(),
    ...(options.withToolSearch === true ? [createToolSearchExtension()] : []),
    (pi) => {
      registerHerdr(pi, {
        environment: options.herdrEnv,
        createTransport:
          transportFactory === undefined ? createSocketTransport : () => transportFactory,
      });
    },
    ...(options.extraExtensions ?? []),
  ];

  const resourceLoader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: factories,
  });

  await resourceLoader.reload();

  const sessionOptions: CreateAgentSessionOptions = {
    cwd: options.cwd,
    agentDir: options.agentDir,
    sessionManager: SessionManager.inMemory(options.cwd),
    settingsManager,
    resourceLoader,
  };

  if (options.tools !== undefined) {
    sessionOptions.tools = options.tools;
  }

  if (options.noTools !== undefined) {
    sessionOptions.noTools = options.noTools;
  }

  return createAgentSession(sessionOptions);
}

async function checkOutsideHerdrFeedbackLeak(scratchDir: string): Promise<ReadonlyArray<string>> {
  const agentDir = mkdtempSync(join(scratchDir, "outside-feedback-"));
  const herdrExtPath = join(import.meta.dirname, "../index.ts");

  const resourceLoader = new DefaultResourceLoader({
    cwd: scratchDir,
    agentDir,
    settingsManager: SettingsManager.inMemory(),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    additionalExtensionPaths: [herdrExtPath],
  });

  const prevEnv = process.env.HERDR_ENV;
  delete process.env.HERDR_ENV;

  try {
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: scratchDir,
      agentDir,
      sessionManager: SessionManager.inMemory(scratchDir),
      settingsManager: SettingsManager.inMemory(),
      resourceLoader,
    });

    const runner = session.extensionRunner;
    assert.ok(runner !== undefined);

    return createAreas(
      {
        getAllTools: () => session.getAllTools(),
        getCommands: () =>
          runner.getRegisteredCommands().map((cmd) => ({
            source: "extension",
            sourceInfo: cmd.sourceInfo,
          })),
        getPendingNamespaces: () => [],
      },
      { ownPackages: ["pi-herdr"], packagesDir: join(import.meta.dirname, "../..") },
    ).list();
  } finally {
    if (prevEnv !== undefined) {
      process.env.HERDR_ENV = prevEnv;
    }
  }
}

function holdSocketOpen(): void {
  return undefined;
}

describe("pi-herdr host and codemode properties", () => {
  let fakeHerdr: FakeHerdrServer;
  let faultSocket: FaultSocketServer;
  let scratchDir: string;

  beforeAll(async () => {
    fakeHerdr = await startFakeHerdrServer();
    faultSocket = await startFaultSocketServer();
    scratchDir = mkdtempSync(join(tmpdir(), "pi-herdr-host-"));
  });

  afterAll(async () => {
    await fakeHerdr.close();
    await faultSocket.close();
    rmSync(scratchDir, { recursive: true, force: true });
  });

  test("herdr-codemode-ownership-isolation: --no-builtin-tools (empty active tools) still activates codemode when codemode is registered", () => {
    const host = createFakeHost({ active: [], all: ["read", "bash", "codemode"] });
    registerHerdr(host.pi, {
      environment: activeEnvironment(),
      createTransport: () => stubTransport((method) => Effect.succeed(defaultStubResult(method))),
    });
    host.emit("session_start");

    expect(host.active()).toContain("codemode");
  }, 10_000);

  test("herdr-shutdown-socket-cleanup: session_shutdown aborts an in-flight herdr__pane_wait_output socket cleanly", async () => {
    faultSocket.setHandler(holdSocketOpen);

    const host = createFakeHost();
    registerHerdr(host.pi, {
      environment: activeEnvironment(faultSocket.socketPath),
      createTransport: createSocketTransport,
    });
    host.emit("session_start");

    const pending = requireTool(host.tools, "herdr__pane_wait_output").execute(
      "call-wait",
      { pane_id: "w1:p1", match: "never" },
      undefined,
      undefined,
      { cwd: scratchDir },
    );

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 40);
    });

    host.emit("session_shutdown");

    await expect(pending).rejects.toThrow("was cancelled");
    const closedQuickly = await faultSocket.waitUntilIdle(250);
    expect(closedQuickly).toBe(true);
  }, 10_000);

  test("outside-herdr-isolation-and-method-allowlist: outside Herdr with pi-feedback co-loaded, harness_feedback area enum does not leak pi-herdr", async () => {
    const areas = await checkOutsideHerdrFeedbackLeak(scratchDir);

    expect(areas).not.toContain("pi-herdr");
  }, 15_000);

  test("wildcard-tool-surface-and-status-truth: under codemode.mode = only, pi-herdr does not unilaterally activate codemode and hide direct tools", async () => {
    const agentDir = mkdtempSync(join(scratchDir, "codemode-only-"));
    const { session } = await createInProcessSession({
      cwd: scratchDir,
      agentDir,
      herdrEnv: activeEnvironment(fakeHerdr.socketPath),
      settings: { codemode: { mode: "only" } },
    });

    await session.bindExtensions({});

    expect(session.getActiveToolNames()).not.toContain("codemode");
  }, 15_000);

  test("wildcard-tool-search-and-discovery-guardrails: tool_search promotion of destructive close tools preserves guardrails", async () => {
    const agentDir = mkdtempSync(join(scratchDir, "tool-search-"));
    const { session } = await createInProcessSession({
      cwd: scratchDir,
      agentDir,
      herdrEnv: activeEnvironment(fakeHerdr.socketPath),
      withToolSearch: true,
    });

    await session.bindExtensions({});

    for (const name of ["herdr__pane_close", "herdr__tab_close", "herdr__workspace_close"]) {
      const closeTool = session.getAllTools().find((tool) => tool.name === name);
      assert.ok(closeTool !== undefined, `missing ${name}`);
      expect(closeTool.promptGuidelines).toBeDefined();
      expect(closeTool.promptGuidelines).not.toHaveLength(0);
    }
  }, 15_000);

  test("herdr-codemode-discovery-and-naming: tools.herdr.snapshot() and api('herdr.snapshot') resolve inside QuickJS codemode", async () => {
    const agentDir = mkdtempSync(join(scratchDir, "codemode-naming-"));
    const { session } = await createInProcessSession({
      cwd: scratchDir,
      agentDir,
      herdrEnv: activeEnvironment(fakeHerdr.socketPath),
    });

    await session.bindExtensions({});
    const raw = await runCodemodeTool(
      session,
      [
        'const dottedApi = await api("herdr.snapshot");',
        "let hasNestedHelper = false;",
        "try {",
        '  hasNestedHelper = typeof tools.herdr.snapshot === "function" && tools.herdr.snapshot === tools.herdr__snapshot;',
        "} catch {",
        "  hasNestedHelper = false;",
        "}",
        "return { dottedApi, hasNestedHelper };",
      ].join("\n"),
    );
    const payload = decodeNamingOutput(raw);

    expect(payload.hasNestedHelper).toBe(true);
    expect(payload.dottedApi).not.toContain("No matching tools");
  }, 20_000);

  test("herdr-codemode-workflow-liveness: multi-step pane and agent workflows complete end-to-end inside QuickJS codemode", async () => {
    const agentDir = mkdtempSync(join(scratchDir, "codemode-workflow-"));
    const code = [
      'const docs = await api("herdr");',
      "const snap = await tools.herdr.snapshot({});",
      'const split = await tools.herdr.pane_split({ direction: "right" });',
      'await tools.herdr.pane_run({ pane_id: split.pane.pane_id, command: "echo ok" });',
      'const matched = await tools.herdr.pane_wait_output({ pane_id: split.pane.pane_id, match: "ok" });',
      "const read = await tools.herdr.pane_read({ pane_id: split.pane.pane_id });",
      'await tools.herdr.pane_rename({ pane_id: split.pane.pane_id, label: "worker" });',
      'const started = await tools.herdr.agent_start({ name: "reviewer", kind: "codex", pane_id: split.pane.pane_id });',
      'const prompted = await tools.herdr.agent_prompt({ target: started.agent.pane_id, text: "hi", wait: true });',
      'const waited = await tools.herdr.agent_wait({ target: started.agent.pane_id, until: ["idle"] });',
      "const agentRead = await tools.herdr.agent_read({ target: started.agent.pane_id });",
      "const agentGot = await tools.herdr.agent_get({ target: started.agent.pane_id });",
      "const agentList = await tools.herdr.agent_list({});",
      "await tools.herdr.pane_close({ pane_id: split.pane.pane_id });",
      "return { docsLen: docs.length, hasPaneType: docs.includes('type PaneInfo ='), snapCount: snap.panes.length, agentKind: started.agent.agent, listLen: agentList.agents.length };",
    ].join("\n");

    const { session } = await createInProcessSession({
      cwd: scratchDir,
      agentDir,
      herdrEnv: activeEnvironment(fakeHerdr.socketPath),
      extraExtensions: [createScriptedProvider([[{ name: "codemode", arguments: { code } }], []])],
    });

    const raw = await runWorkflowPrompt(session);
    const output = decodeWorkflowOutput(raw);

    expect(output.docsLen).toBeGreaterThan(1000);
    expect(output.hasPaneType).toBe(true);
    expect(output.snapCount).toBeGreaterThan(0);
    expect(output.agentKind).toBe("codex");
    expect(output.listLen).toBeGreaterThan(0);
  }, 20_000);
});
