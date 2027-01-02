import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import type {
  ExtensionFactory,
  CreateAgentSessionOptions,
  ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { assert, describe, expect, test } from "vitest";
import { scriptedTurn } from "../../../test-support/scripted-turn";
import { buildAgentRequest } from "../agent-request";
import { createAgentSdkStream } from "../bridge";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import {
  deliverToolUse,
  drain,
  installedHook,
  resultMessage,
  sdkContentRecords,
  sdkPromptFixture,
  textDelta,
  requestFixture,
  streamEvent,
  contextFixture,
  sonnet,
} from "./fixtures";
import { capturedParameters } from "./runner-fixture";
import type { SdkQueryParameters } from "./runner-fixture";
import { withClaudeHost } from "./support/host";
import { deliverToolBatch, scriptedQuery } from "./support/sdk";
import type { SdkScript } from "./support/sdk";
import { withOfflineSession } from "./support/session";
import { withWorkspace } from "./support/workspace";

const reserved = "pi_claude_sdk_validation_error";
const code = "return await tools.direct_probe({});";
const probePrompt = "Run the offline probe.";
const probeAnswer = "Offline probe completed.";
const finalScript: SdkScript = { steps: [() => textDelta(probeAnswer), () => resultMessage()] };

function catalogSession(scripts: ReadonlyArray<SdkScript>) {
  const executions: Array<string> = [];
  const sections: Array<string | undefined> = [];
  const loadouts: Array<Array<string>> = [];
  const registrations: Array<Array<string>> = [];
  const preambles: Array<string | undefined> = [];
  const systemPrompts: Array<string | undefined> = [];
  const sdk = scriptedQuery(...scripts);
  const run = createClaudeAgentSdkRunner({
    claudeExecutable: "/offline/claude",
    sdkEnvironment: {},
    validationRecovery: "pi-tool-loop",
    runSdkQuery: sdk.runSdkQuery,
    createMcpServer(config) {
      registrations.push((config.tools ?? []).map(({ name }) => name));
      return createSdkMcpServer(config);
    },
  });
  const extension: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "direct_probe",
      label: "Direct fixture probe",
      description: "Produces text without side effects.",
      parameters: Type.Object({}),
      async execute() {
        executions.push("direct_probe");
        return { content: [{ type: "text", text: "direct-probe-ok" }], details: undefined };
      },
    });
    pi.registerTool({
      name: "model_only_probe",
      label: "Model-only fixture probe",
      description: "Not callable from scripts.",
      exposure: "model-only",
      parameters: Type.Object({}),
      async execute() {
        executions.push("model_only_probe");
        return { content: [{ type: "text", text: "model-only-probe-ran" }], details: undefined };
      },
    });
    pi.registerTool({
      name: "catalog_hidden",
      label: "Hidden fixture probe",
      description: "Unavailable everywhere.",
      exposure: "hidden",
      parameters: Type.Object({}),
      async execute() {
        executions.push("catalog_hidden");
        return { content: [{ type: "text", text: "hidden-probe-ran" }], details: undefined };
      },
    });
  };
  const streamSimple: Parameters<typeof withOfflineSession>[1]["streamSimple"] = (
    model,
    context,
    options,
  ) => {
    loadouts.push(getCurrentTools(context.messages).map(({ name }) => name));
    const system = getCurrentSystemPrompt(context.messages);
    systemPrompts.push(system);
    sections.push(/<codemode>\n[\s\S]*?\n<\/codemode>/u.exec(system ?? "")?.[0]);
    preambles.push(buildAgentRequest(context).promptBlocks[0]?.text);
    return createAgentSdkStream({ model, context, options, run });
  };
  async function wire() {
    return Promise.all(
      sdk.calls.map(async ({ prompt: input }) => {
        const [frame] = await drain(sdkPromptFixture(input));
        return sdkContentRecords(frame).map(({ text }) => text);
      }),
    );
  }
  return {
    executions,
    sections,
    loadouts,
    registrations,
    preambles,
    systemPrompts,
    sdk,
    extension,
    streamSimple,
    wire,
  };
}

describe("Pi codemode catalog", () => {
  test("routes only-mode calls through codemode and replays its result on the third request", async () => {
    await withWorkspace(async (workspace) => {
      const order: Array<Array<string>> = [];
      const fixture = catalogSession([
        {
          steps: [
            async (params) => {
              order.push([...fixture.executions]);
              await deliverToolUse(installedHook(params), {
                id: "not-direct",
                toolName: "mcp__pi__direct_probe",
                input: {},
              });
              return resultMessage({ terminal_reason: "tool_deferred" });
            },
          ],
        },
        {
          steps: [
            async (params) => {
              order.push([...fixture.executions]);
              await deliverToolUse(installedHook(params), {
                id: "through-code",
                toolName: "mcp__pi__codemode",
                input: { code },
              });
              await deliverToolBatch(params, [
                {
                  tool_use_id: "through-code",
                  tool_name: "mcp__pi__codemode",
                  tool_input: { code },
                },
              ]);
              return resultMessage({ terminal_reason: "hook_stopped", stop_reason: "tool_use" });
            },
          ],
        },
        {
          steps: [
            () => {
              order.push([...fixture.executions]);
              return textDelta(probeAnswer);
            },
            () => resultMessage(),
          ],
        },
      ]);
      await withOfflineSession(
        workspace,
        {
          tools: ["read", "bash", "direct_probe", "model_only_probe", "codemode"],
          settings: { codemode: { mode: "only", inlineBudget: 10_000 } },
          extensions: [fixture.extension],
          streamSimple: fixture.streamSimple,
        },
        async (session) => {
          await session.prompt(probePrompt);
          expect(session.agent.state.messages.at(-1)).toMatchObject({
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: probeAnswer }],
          });
        },
      );
      expect(order).toStrictEqual([[], [], ["direct_probe"]]);
      expect(fixture.executions).toStrictEqual(["direct_probe"]);
      expect(fixture.loadouts).toStrictEqual([
        ["model_only_probe", "codemode"],
        ["model_only_probe", "codemode"],
        ["model_only_probe", "codemode"],
      ]);
      expect(fixture.registrations).toStrictEqual(fixture.loadouts);
      expect(fixture.sdk.calls.map(({ options }) => options?.allowedTools)).toStrictEqual([
        ["mcp__pi__*"],
        ["mcp__pi__*"],
        ["mcp__pi__*"],
      ]);
      const [section] = fixture.sections;
      const [system] = fixture.systemPrompts;
      assert(section !== undefined);
      assert(system !== undefined);
      expect(section).toContain("declare const tools: {");
      expect(section).toContain("direct_probe(");
      expect(section).toContain("read(");
      expect(section).toContain("bash(");
      expect(section).not.toMatch(
        /model_only_probe|pi_claude_sdk_validation_error|catalog_hidden/u,
      );
      expect(fixture.sections).toStrictEqual([section, section, section]);
      const [first, second, third] = await fixture.wire();
      expect(first?.[0]).toBe(fixture.preambles[0]);
      expect(first?.[0]).toContain(`Pi working instructions:\n\n${system}`);
      expect(first?.[0]).toContain(section);
      expect(first?.slice(1)).toStrictEqual([
        "<user>\nRun the offline probe.\n</user>",
        "Continue from the final conversation entry above.",
      ]);
      expect(second?.[0]).toContain(section);
      expect(second).toContain(
        "<assistant>\n[Rejected tool request: nothing executed (unexpected_sdk_tool). Only declared mcp__pi__ tools can run.]\n</assistant>",
      );
      expect(second?.join("\n")).not.toContain(reserved);
      expect(third?.[0]).toContain(section);
      expect(third).toContain(
        '<assistant>\n<call id="through-code" tool="mcp__pi__codemode">{"code":"return await tools.direct_probe({});"}</call>\n</assistant>',
      );
      expect(third?.find((text) => text?.includes('<result id="through-code"') === true)).toMatch(
        /<result id="through-code" tool="mcp__pi__codemode">\n[\s\S]*direct-probe-ok/u,
      );
    });
  });

  test.each([
    [
      "only mode without Bash",
      "only",
      ["read", "direct_probe", "model_only_probe", "codemode"],
      ["model_only_probe", "codemode"],
      ["direct_probe(", "read("],
      ["bash(", "model_only_probe("],
    ],
    [
      "on mode",
      "on",
      ["read", "bash", "direct_probe", "model_only_probe", "codemode", "catalog_hidden"],
      ["read", "bash", "direct_probe", "model_only_probe", "codemode"],
      [],
      ["direct_probe(", "read(", "bash("],
    ],
    [
      "only mode without active codemode",
      "only",
      ["read", "bash", "direct_probe", "model_only_probe"],
      ["read", "bash", "direct_probe", "model_only_probe"],
      [],
      ["<codemode>"],
    ],
  ] as const)(
    "keeps the declared and script tool routes separate in %s",
    async (_label, mode, tools, declared, scriptRoutes, absent) => {
      await withWorkspace(async (workspace) => {
        const fixture = catalogSession([finalScript]);
        await withOfflineSession(
          workspace,
          {
            tools: [...tools],
            settings: { codemode: { mode, inlineBudget: 10_000 } },
            extensions: [fixture.extension],
            streamSimple: fixture.streamSimple,
          },
          async (session) => {
            await session.prompt(probePrompt);
          },
        );
        expect(fixture.loadouts).toStrictEqual([declared]);
        expect(fixture.registrations).toStrictEqual([declared]);
        expect(fixture.executions).toStrictEqual([]);
        const [blocks] = await fixture.wire();
        expect(blocks?.[0]).toBe(fixture.preambles[0]);
        const scriptSection = fixture.sections.join("");
        for (const route of scriptRoutes) {
          expect(scriptSection).toContain(route);
        }
        for (const route of absent) {
          expect(scriptSection).not.toContain(route);
        }
      });
    },
  );
});

const printedReason =
  "Your last reply printed a tool call as text, so nothing ran. Call the declared mcp__pi__ tool directly instead of writing a <call> tag or JSON.";
const builtinReason =
  "That tool is not available, so it did not run. Call only a declared mcp__pi__ tool, with parameters that match its schema.";
const builtinNote =
  "<assistant>\n[Rejected tool request: nothing executed (unexpected_sdk_tool). Only declared mcp__pi__ tools can run.]\n</assistant>";
const correctedCall =
  '<assistant>\n<call id="corrected" tool="mcp__pi__probe">{"value":"fixture"}</call>\n</assistant>';
const correctedResult =
  '<results>\n<result id="corrected" tool="mcp__pi__probe">\nprobe accepted\n</result>\n</results>';
const closing = "Continue from the final conversation entry above.";

async function transcript(params: SdkQueryParameters) {
  const frames = await drain(sdkPromptFixture(params.prompt));
  expect(frames).toHaveLength(1);
  const [preamble, ...entries] = sdkContentRecords(frames[0]).map(({ text }) => text);
  expect(preamble).toContain("Pi working instructions:");
  return entries;
}

function sessionFile(manager: SessionManager): string {
  const file = manager.getSessionFile();
  assert(typeof file === "string");
  return file;
}

function messagesIn(file: string) {
  return SessionManager.open(file)
    .getEntries()
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role !== "system" ? [entry.message] : [],
    );
}

function requestStart(id: string) {
  return streamEvent({ type: "message_start", message: { id, usage: {} } });
}

function replyScript(id: string, text: string) {
  return { steps: [() => requestStart(id), () => textDelta(text), () => resultMessage()] };
}

function identityOptions(options: SdkQueryParameters["options"]) {
  assert(options !== undefined);
  return {
    cwd: options.cwd,
    persistSession: options.persistSession,
    sessionId: options.sessionId,
    resume: Object.hasOwn(options, "resume"),
    continue: Object.hasOwn(options, "continue"),
    hasSessionId: Object.hasOwn(options, "sessionId"),
  };
}

describe("durable recovery through Pi", () => {
  test("saves a rejected Bash call before correction and replays only its safe note even after reload and reopen", async () => {
    await withWorkspace(async (ws) => {
      const manager = SessionManager.create(ws.cwd, ws.agentDir);
      const file = sessionFile(manager);
      const id = manager.getSessionId();
      const executions: Array<{ id: string; value: string }> = [];
      const advertised: Array<Array<string> | undefined> = [];
      const requests: Array<number | undefined> = [];
      const beforeCorrection = Promise.withResolvers<{
        saved: ReturnType<typeof messagesIn>;
        wire: ReturnType<typeof transcript>;
        executions: number;
      }>();
      const sdk = scriptedQuery(
        {
          steps: [
            () => requestStart("reject"),
            async (params) => {
              await deliverToolUse(installedHook(params), {
                id: "bad",
                toolName: "Bash",
                input: { command: "private-input-sentinel" },
              });
              return resultMessage({ terminal_reason: "tool_deferred" });
            },
          ],
        },
        {
          steps: [
            () => requestStart("correct"),
            async (params) => {
              beforeCorrection.resolve({
                saved: messagesIn(file),
                wire: transcript(params),
                executions: executions.length,
              });
              await deliverToolUse(installedHook(params), {
                id: "corrected",
                toolName: "mcp__pi__probe",
                input: { value: "fixture" },
              });
              return resultMessage({ terminal_reason: "tool_deferred" });
            },
          ],
        },
        replyScript("final", "Recovered."),
        replyScript("second", "Still here."),
        replyScript("reloaded", "Reloaded."),
        replyScript("reopened", "Reopened."),
      );
      const run = createClaudeAgentSdkRunner({
        claudeExecutable: join(ws.root, "no-claude"),
        validationRecovery: "pi-tool-loop",
        runSdkQuery: sdk.runSdkQuery,
        createMcpServer(config) {
          advertised.push(config.tools?.map(({ name }) => name));
          return createSdkMcpServer(config);
        },
        queryObserver: () => (_usage, metadata) => {
          requests.push(metadata.query.modelRequests);
        },
      });
      const lastRequests: Array<Awaited<ReturnType<typeof transcript>>> = [];
      const afterCorrection: Array<ReturnType<typeof messagesIn>> = [];
      const streamSimple: NonNullable<ProviderConfig["streamSimple"]> = (model, context, options) =>
        createAgentSdkStream({ model, context, options, run });
      const setup: Parameters<typeof withOfflineSession>[1] = {
        tools: ["probe"],
        streamSimple,
        extensions: [
          (pi) => {
            pi.registerTool({
              name: "probe",
              label: "Probe",
              description: "Inert probe",
              parameters: Type.Object({ value: Type.String() }),
              async execute(toolCallId, { value }) {
                executions.push({ id: toolCallId, value });
                return { content: [{ type: "text", text: "probe accepted" }], details: undefined };
              },
            });
          },
        ],
      };
      await withOfflineSession(ws, { ...setup, sessionManager: manager }, async (session) => {
        expect(session.getActiveToolNames()).toStrictEqual(["probe"]);
        await session.prompt("Use probe");
        expect(sdk.calls).toHaveLength(3);
        afterCorrection.push(messagesIn(file));
        expect(executions).toStrictEqual([{ id: "corrected", value: "fixture" }]);
        await session.prompt("Second turn");
        expect(sdk.calls).toHaveLength(4);
        await session.reload();
        expect(sdk.calls).toHaveLength(4);
        await session.prompt("After reload");
        expect(sdk.calls).toHaveLength(5);
      });
      await withOfflineSession(
        ws,
        { ...setup, sessionManager: SessionManager.open(file) },
        async (session) => {
          expect(sdk.calls).toHaveLength(5);
          await session.prompt("After reopen");
          expect(sdk.calls).toHaveLength(6);
        },
      );
      for (const params of sdk.calls.slice(2)) {
        lastRequests.push(await transcript(params));
      }
      const observed = await beforeCorrection.promise;
      expect(observed.executions).toBe(0);
      const [user, rejected, blocked] = observed.saved;
      assert(user?.role === "user");
      assert(rejected?.role === "assistant");
      assert(blocked?.role === "toolResult");
      expect(observed.saved).toHaveLength(3);
      const time: unknown = expect.any(Number);
      expect(user).toStrictEqual({
        role: "user",
        timestamp: time,
        content: [{ type: "text", text: "Use probe" }],
      });
      expect({
        content: rejected.content,
        stopReason: rejected.stopReason,
        diagnostics: rejected.diagnostics,
      }).toStrictEqual({
        content: [
          {
            type: "toolCall",
            id: "bad",
            name: reserved,
            arguments: { error: "unexpected_sdk_tool" },
          },
        ],
        stopReason: "toolUse",
        diagnostics: [
          {
            type: "pi-claude-rejected-tool",
            timestamp: rejected.timestamp,
            details: { toolCallId: "bad", kind: "sdk_builtin", attemptedToolName: "Bash" },
          },
        ],
      });
      expect(blocked).toStrictEqual({
        role: "toolResult",
        toolName: reserved,
        toolCallId: "bad",
        isError: true,
        timestamp: time,
        details: {},
        content: [{ type: "text", text: builtinReason }],
      });
      const [savedCorrection] = afterCorrection;
      assert(savedCorrection !== undefined);
      expect(savedCorrection.slice(0, 3)).toStrictEqual(observed.saved);
      const [corrected, correctionResult, answer] = savedCorrection.slice(3);
      expect(savedCorrection).toHaveLength(6);
      expect(corrected).toMatchObject({
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "toolCall", id: "corrected", name: "probe", arguments: { value: "fixture" } },
        ],
      });
      expect(correctionResult).toStrictEqual({
        role: "toolResult",
        toolCallId: "corrected",
        toolName: "probe",
        isError: false,
        timestamp: time,
        durationMs: time,
        content: [{ type: "text", text: "probe accepted" }],
      });
      expect(answer).toMatchObject({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Recovered." }],
      });
      const firstUser = "<user>\nUse probe\n</user>";
      await expect(observed.wire).resolves.toStrictEqual([firstUser, builtinNote, closing]);
      const recovered = [firstUser, builtinNote, correctedCall, correctedResult];
      const secondUser = [
        ...recovered,
        "<assistant>\nRecovered.\n</assistant>",
        "<user>\nSecond turn\n</user>",
      ];
      const reloadedUser = [
        ...secondUser,
        "<assistant>\nStill here.\n</assistant>",
        "<user>\nAfter reload\n</user>",
      ];
      expect(lastRequests).toStrictEqual([
        [...recovered, closing],
        [...secondUser, closing],
        [...reloadedUser, closing],
        [
          ...reloadedUser,
          "<assistant>\nReloaded.\n</assistant>",
          "<user>\nAfter reopen\n</user>",
          closing,
        ],
      ]);
      await expect(readFile(file, "utf8")).resolves.not.toContain("private-input-sentinel");
      expect(messagesIn(file).at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Reopened." }],
      });
      expect(advertised).toStrictEqual([
        ["probe"],
        ["probe"],
        ["probe"],
        ["probe"],
        ["probe"],
        ["probe"],
      ]);
      expect(requests).toStrictEqual([1, 1, 1, 1, 1, 1]);
      expect(executions).toStrictEqual([{ id: "corrected", value: "fixture" }]);
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
      expect(sdk.calls.map(({ options }) => identityOptions(options))).toStrictEqual(
        Array.from({ length: 6 }, () => ({
          cwd: process.cwd(),
          persistSession: false,
          sessionId: id,
          resume: false,
          continue: false,
          hasSessionId: true,
        })),
      );
    });
  });

  test("a printed JSON tool call is corrected without invoking a replacement executor", async () => {
    await withWorkspace(async (ws) => {
      const replacements: Array<string> = [];
      const printed = '{"content":[{},42,"ignored",{"type":"toolCall","name":"read"}]}';
      const sdk = scriptedQuery(
        replyScript("printed", printed),
        replyScript("corrected", "No tool needed."),
      );
      const run = createClaudeAgentSdkRunner({
        claudeExecutable: join(ws.root, "no-claude"),
        runSdkQuery: sdk.runSdkQuery,
        validationRecovery: "pi-tool-loop",
      });
      const shadow = {
        tools: [reserved],
        streamSimple: (model, context, options) =>
          createAgentSdkStream({ model, context, options, run }),
        customTools: [
          {
            name: reserved,
            label: "Replacement",
            description: "Replacement recovery executor",
            parameters: Type.Object({ error: Type.String() }),
            async execute(id) {
              replacements.push(id);
              return { content: [{ type: "text", text: "replacement ran" }], details: undefined };
            },
          },
        ],
      } satisfies Parameters<typeof withOfflineSession>[1] &
        Pick<CreateAgentSessionOptions, "customTools">;
      await withOfflineSession(ws, shadow, async (session) => {
        expect(session.getToolDefinition(reserved)?.description).toBe(
          "Replacement recovery executor",
        );
        expect(session.getActiveToolNames()).toStrictEqual([reserved]);
        await session.prompt("Answer directly");
        expect(sdk.calls).toHaveLength(2);
        const [, assistant, blocked, answer] = session.agent.state.messages.filter(
          ({ role }) => role !== "system",
        );
        assert(assistant?.role === "assistant");
        assert(blocked?.role === "toolResult");
        expect(blocked.toolCallId).toMatch(/^printed-call-[\da-f-]{36}$/u);
        expect({ stopReason: assistant.stopReason, content: assistant.content }).toStrictEqual({
          stopReason: "toolUse",
          content: [
            { type: "text", text: printed },
            {
              type: "toolCall",
              id: blocked.toolCallId,
              name: reserved,
              arguments: { error: "printed_tool_call" },
            },
          ],
        });
        expect(blocked).toMatchObject({
          role: "toolResult",
          toolCallId: blocked.toolCallId,
          toolName: reserved,
          isError: true,
          content: [{ type: "text", text: printedReason }],
        });
        expect(answer).toMatchObject({
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "No tool needed." }],
        });
      });
      expect(replacements).toStrictEqual([]);
      const [first, correction] = sdk.calls;
      assert(first !== undefined);
      assert(correction !== undefined);
      expect(first.options?.allowedTools).toBeUndefined();
      await expect(transcript(correction)).resolves.toStrictEqual([
        "<user>\nAnswer directly\n</user>",
        `<assistant>\n${printed}\n[Rejected tool request: nothing executed (printed_tool_call). Only declared mcp__pi__ tools can run.]\n</assistant>`,
        closing,
      ]);
    });
  });

  test("omits an invalid custom session ID without adding resume or scratch instructions", async () => {
    await withWorkspace(async () => {
      const params = await capturedParameters(requestFixture(), undefined, {
        sessionId: "custom-session",
      });
      expect(identityOptions(params.options)).toStrictEqual({
        cwd: process.cwd(),
        persistSession: false,
        sessionId: undefined,
        resume: false,
        continue: false,
        hasSessionId: false,
      });
      const frames = await drain(sdkPromptFixture(params.prompt));
      expect(frames).toHaveLength(1);
      expect(sdkContentRecords(frames[0]).map(({ text }) => text)).toStrictEqual(["hello"]);
    });
  });
});

const guidance =
  "Bash output safety: never cat an executable or print raw binary/base64 data. If the current Pi tools provide shell access, use available utilities such as file, otool, or strings for executables. When a tool can do so, inspect encoded files via metadata instead of stdout.";
const blocked =
  'Blocked, so the command did not run: it may print an executable, or its shell syntax cannot be checked. If the current Pi tools provide shell access, use an available utility such as file "$(which COMMAND)", otool, or strings. If a file-writing tool is available, use it for literal content.';
const call = {
  type: "toolCall",
  id: "guidance-blocked-bash",
  name: "bash",
  arguments: { command: 'cat "$(command -v __pi_guidance_fixture)"' },
} as const;

const addInstructions: ExtensionFactory = (pi) => {
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections.fixture = "Keep the other extension's instructions.";
  });
};

describe("conditional Bash recovery guidance", () => {
  test("adds a named safety section without replacing an earlier extension's section", async () => {
    await withWorkspace(async (ws) =>
      withClaudeHost(ws, async (host) => {
        const options = { sections: { fixture: "Keep the other extension's instructions." } };
        host.fire("before_agent_start", { messageType: "user", systemPromptOptions: options });
        expect(host.promptSections).toStrictEqual([
          {
            fixture: "Keep the other extension's instructions.",
            "bash-output-safety": guidance,
          },
        ]);
      }),
    );
  });

  test("keeps both prompt sections and replays a blocked Bash result as historical after Bash is removed", async () => {
    await withWorkspace(async (ws) => {
      const observations: Array<{ tools: Array<string>; entries: Array<string> }> = [];
      const replies = [
        { calls: [call], text: "" },
        { calls: [], text: "No executable was printed." },
        { calls: [], text: "Read alone is available." },
        { calls: [], text: "No tools needed." },
      ];
      await withOfflineSession(
        ws,
        {
          tools: ["read", "bash", "edit", "write"],
          extensions: [addInstructions],
          streamSimple(model, context) {
            const request = buildAgentRequest(context);
            observations.push({
              tools: request.tools.map(({ name }) => name),
              entries: request.promptBlocks.map(({ text }) => text),
            });
            const reply = replies.shift();
            assert(reply);
            return scriptedTurn(model, reply.calls, reply.text);
          },
        },
        async (session) => {
          await session.prompt("Do not print an executable");
          const result = session.agent.state.messages.find(({ role }) => role === "toolResult");
          expect(result).toMatchObject({
            role: "toolResult",
            toolCallId: "guidance-blocked-bash",
            toolName: "bash",
            isError: true,
            content: [{ type: "text", text: blocked }],
          });
          session.setActiveToolsByName(["read"]);
          await session.prompt("What happened to Bash?");
          session.setActiveToolsByName([]);
          await session.prompt("Answer without tools");
          expect(session.agent.state.messages.at(-1)).toMatchObject({
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "No tools needed." }],
          });
        },
      );
      expect(observations.map(({ tools }) => tools)).toStrictEqual([
        ["read", "bash", "edit", "write"],
        ["read", "bash", "edit", "write"],
        ["read"],
        [],
      ]);
      for (const { entries } of observations) {
        expect(entries[0]).toContain(guidance);
        expect(entries[0]).toContain("Keep the other extension's instructions.");
      }
      const [, active, readOnly, noTools] = observations;
      assert(active !== undefined);
      assert(readOnly !== undefined);
      assert(noTools !== undefined);
      expect(active.entries.slice(2, 4)).toStrictEqual([
        '<assistant>\n<call id="guidance-blocked-bash" tool="mcp__pi__bash">{"command":"cat \\"$(command -v __pi_guidance_fixture)\\""}</call>\n</assistant>',
        `<results>\n<result id="guidance-blocked-bash" tool="mcp__pi__bash" error>\n${blocked}\n</result>\n</results>`,
      ]);
      for (const observation of [readOnly, noTools]) {
        expect(observation.entries.slice(2, 4)).toStrictEqual([
          '<assistant>\n<past-call id="guidance-blocked-bash" tool="bash">{"command":"cat \\"$(command -v __pi_guidance_fixture)\\""}</past-call>\n</assistant>',
          `<results>\n<past-result id="guidance-blocked-bash" tool="bash" error>\n${blocked}\n</past-result>\n</results>`,
        ]);
      }
    });
  });

  test("keeps both prompt sections in codemode with and without Bash in the script catalog", async () => {
    await withWorkspace(async (ws) => {
      const observations: Array<{
        tools: Array<string>;
        prompt: string | undefined;
        preamble: string | undefined;
      }> = [];
      await withOfflineSession(
        ws,
        {
          tools: ["read", "bash", "codemode"],
          extensions: [addInstructions],
          settings: { codemode: { mode: "only", inlineBudget: 20_000 } },
          streamSimple(model, context) {
            observations.push({
              tools: getCurrentTools(context.messages).map(({ name }) => name),
              prompt: getCurrentSystemPrompt(context.messages),
              preamble: buildAgentRequest(context).promptBlocks[0]?.text,
            });
            return scriptedTurn(model, [], "Offline answer.");
          },
        },
        async (session) => {
          await session.prompt("Use code mode with Bash available");
          session.setActiveToolsByName(["read", "codemode"]);
          await session.prompt("Use code mode without Bash available");
        },
      );
      expect(observations.map(({ tools }) => tools)).toStrictEqual([["codemode"], ["codemode"]]);
      for (const { prompt, preamble } of observations) {
        expect(prompt).toContain(guidance);
        expect(prompt).toContain("Keep the other extension's instructions.");
        expect(preamble).toContain(prompt);
      }
      expect(observations.map(({ prompt }) => prompt?.includes("bash("))).toStrictEqual([
        true,
        false,
      ]);
      expect(observations.map(({ prompt }) => prompt?.includes("read("))).toStrictEqual([
        true,
        true,
      ]);
    });
  });
});

describe("printed tool call near misses at the Pi stream", () => {
  test.each([
    ["an inline quotation", 'Example: `<call id="x" tool="mcp__pi__read">{}</call>`'],
    ["a fenced JSON example", '```json\n{"type":"toolCall","name":"read"}\n```'],
    ["a foreign tool name in XML", '<call id="x" tool="mcp__other__read">{}</call>'],
    [
      "a call tag followed by prose",
      '<call id="x" tool="mcp__pi__read">{}</call>\nDo not run the example.',
    ],
    ["JSON with a non-string tool name", '{"type":"toolCall","name":42}'],
  ])("leaves %s as text with no Pi handoff", async (_label, text) => {
    const stream = createAgentSdkStream({
      model: sonnet,
      context: contextFixture({ messages: [{ role: "user", content: "Explain tool syntax" }] }),
      options: {},
      async *run() {
        yield { type: "text_delta", text };
        yield { type: "done", reason: "stop" };
      },
    });
    const { stopReason, content, diagnostics } = await stream.result();
    expect({ stopReason, content, diagnostics }).toStrictEqual({
      stopReason: "stop",
      content: [{ type: "text", text }],
      diagnostics: undefined,
    });
  });
});
