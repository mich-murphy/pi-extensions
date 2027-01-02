import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage, Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { BeforeAgentStartEventResult } from "@earendil-works/pi-coding-agent";
import { ModelSelectorComponent } from "@earendil-works/pi-coding-agent";
import { getKeybindings, setKeybindings } from "@earendil-works/pi-tui";
import { Option } from "effect";
import { assert, describe, expect, test } from "vitest";
import { getThemeByName } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { testKeybindings, testTui } from "../../../test-support/pi-tui";
import type { ClaudeEvents } from "../index";
import {
  blockValidationRecovery,
  decodeValidationInput,
  normalizeValidationResult,
} from "../validation-recovery";
import { base64Notice, binaryNotice, refusal, textBlock } from "./safety-oracles";
import { withClaudeHost } from "./support/host";
import { withOfflineSession } from "./support/session";
import { withWorkspace } from "./support/workspace";
import type { Workspace } from "./support/workspace";

const allowed = {
  text: "Extra Usage allowed: turns continue at pay-as-you-go rates when the plan limit is hit, if your organisation permits it. `/claude extra-usage off` stops them.",
  level: "warning",
};
const extraUsageBlocked = {
  text: "Extra Usage blocked: turns stop when the plan limit is hit. `/claude extra-usage on` allows them.",
  level: "info",
};
const malformed = {
  text: "Usage: /claude [status|usage|extra-usage [on|off]|resume [on|off]]",
  level: "warning",
};
const missingClaude = {
  text: "Claude Code (`claude`) was not found. Install it or set `PI_CLAUDE_PATH`.",
  level: "error",
};

async function withCommandWorkspace<T>(
  run: (workspace: Workspace) => Promise<T>,
  env: Readonly<NodeJS.ProcessEnv> = {},
) {
  return withWorkspace(run, { ...env, PATH: "" });
}

describe("Registered Claude command", () => {
  test.each(["", "\t \n \u2003", "status", " \tstatus\u2003"])(
    "shows the safe missing-executable status notice for %j",
    async (args) => {
      await withCommandWorkspace(async (ws) =>
        withClaudeHost(ws, async (host) => {
          const command = host.commands.get("claude");
          assert(command);
          await command.handler(args, host.ctx);
          expect(host.notices).toStrictEqual([missingClaude]);
        }),
      );
    },
  );

  test.each(["usage", " \n usage\t\u2003"])(
    "dispatches %j to usage and reports a failed start as an error",
    async (args) => {
      await withCommandWorkspace(async (ws) =>
        withClaudeHost(ws, async (host) => {
          const command = host.commands.get("claude");
          assert(command);
          await command.handler(args, host.ctx);
          expect(host.notices).toStrictEqual([
            { text: "Could not start a Claude session to read usage.", level: "error" },
          ]);
        }),
      );
    },
  );

  test("shows and changes the saved resume setting without invoking the SDK or changing Extra Usage", async () => {
    await withCommandWorkspace(async (ws) =>
      withClaudeHost(ws, async (host) => {
        const command = host.commands.get("claude");
        assert(command);
        for (const args of ["resume", " resume\t off ", "resume", "resume on", "extra-usage"]) {
          await command.handler(args, host.ctx);
        }
        const states = ["on", "off", "off", "on"];
        expect(host.notices).toStrictEqual([
          ...states.map((on) => ({
            text: `Claude resume is ${on} for this session.`,
            level: "info",
          })),
          extraUsageBlocked,
        ]);
        expect(host.appended).toStrictEqual(
          [false, true].map((enabled) => ({
            customType: "pi-claude-resume-toggle",
            data: { version: 1, enabled, sessionId: host.ctx.sessionManager.getSessionId() },
          })),
        );
      }),
    );
  });

  test.each([
    ["absent", {}, extraUsageBlocked],
    ["on", { PI_CLAUDE_ALLOW_EXTRA_USAGE: "1" }, allowed],
    ["zero", { PI_CLAUDE_ALLOW_EXTRA_USAGE: "0" }, extraUsageBlocked],
    ["empty", { PI_CLAUDE_ALLOW_EXTRA_USAGE: "" }, extraUsageBlocked],
    ["non-exact on", { PI_CLAUDE_ALLOW_EXTRA_USAGE: " 1" }, extraUsageBlocked],
    ["arbitrary truthy value", { PI_CLAUDE_ALLOW_EXTRA_USAGE: "true" }, extraUsageBlocked],
  ] as const)(
    "initializes Extra Usage with %s and keeps repeated reads stable",
    async (_case, env, expected) => {
      await withCommandWorkspace(
        async (ws) =>
          withClaudeHost(ws, async (host) => {
            const command = host.commands.get("claude");
            assert(command);
            await command.handler("extra-usage", host.ctx);
            await command.handler("\t\n extra-usage\u2003", host.ctx);
            expect(host.notices).toStrictEqual([expected, expected]);
          }),
        env,
      );
    },
  );

  test("switches only the registered Extra Usage value and keeps unrelated settings intact", async () => {
    await withCommandWorkspace(async (ws) => {
      const settings = join(ws.agentDir, "settings.json");
      await writeFile(settings, '{"theme":"fixture","retry":{"enabled":false}}\n');
      await withClaudeHost(ws, async (host) => {
        const command = host.commands.get("claude");
        assert(command);
        const steps = [
          ["extra-usage off", extraUsageBlocked],
          ["extra-usage on", allowed],
          [" \textra-usage \n \u2003on\t", allowed],
          ["extra-usage\u2003off", extraUsageBlocked],
          ["extra-usage off", extraUsageBlocked],
          ["extra-usage\ton", allowed],
        ] as const;
        for (const [action, notice] of steps) {
          await command.handler(action, host.ctx);
          await command.handler("extra-usage", host.ctx);
          expect(host.notices.splice(0)).toStrictEqual([notice, notice]);
        }
      });
      await expect(readFile(settings, "utf8")).resolves.toBe(
        '{"theme":"fixture","retry":{"enabled":false}}\n',
      );
      await expect(readdir(ws.agentDir)).resolves.toStrictEqual(["settings.json"]);
      await expect(readdir(ws.home)).resolves.toStrictEqual([]);
      await withClaudeHost(ws, async (host) => {
        const command = host.commands.get("claude");
        assert(command);
        await command.handler("extra-usage", host.ctx);
        expect(host.notices).toStrictEqual([extraUsageBlocked]);
      });
    });
  });

  test("rejects malformed and case-mismatched commands without changing the Extra Usage switch", async () => {
    await withCommandWorkspace(async (ws) =>
      withClaudeHost(ws, async (host) => {
        const command = host.commands.get("claude");
        assert(command);
        const rejects = [
          "status usage",
          "Status",
          "usage status",
          "Usage",
          "extra-usage maybe",
          "EXTRA-USAGE on",
          "extra-usage ON",
          "extra-usage OFF",
          "extra-usage on?",
          "extra-usage off?",
          "extra-usage on extra",
          "extra-usage off extra",
          "extra-usage on off",
          "extra-usageon",
          "extra-usage off\u200bon",
          "resume ON",
          "resume on extra",
          "resume later",
          "unknown",
        ];
        for (const action of rejects) {
          await command.handler(action, host.ctx);
          await command.handler("extra-usage", host.ctx);
          expect(host.notices.splice(0)).toStrictEqual([malformed, extraUsageBlocked]);
        }
        await command.handler("extra-usage on", host.ctx);
        expect(host.notices.splice(0)).toStrictEqual([allowed]);
        for (const action of rejects) {
          await command.handler(action, host.ctx);
          await command.handler("extra-usage", host.ctx);
          expect(host.notices.splice(0)).toStrictEqual([malformed, allowed]);
        }
      }),
    );
  });

  test("is silent and leaves the switch unchanged for headless commands", async () => {
    await withCommandWorkspace(async (ws) =>
      withClaudeHost(ws, async (host) => {
        const command = host.commands.get("claude");
        assert(command);
        const headless = { ...host.ctx, hasUI: false };
        for (const action of [
          "",
          "status",
          "usage",
          "extra-usage",
          "extra-usage on",
          "extra-usage off",
          "extra-usage maybe",
        ]) {
          await command.handler(action, headless);
          await command.handler("extra-usage", host.ctx);
          expect(host.notices.splice(0)).toStrictEqual([extraUsageBlocked]);
        }
        await command.handler("extra-usage on", host.ctx);
        expect(host.notices.splice(0)).toStrictEqual([allowed]);
        await command.handler("extra-usage off", headless);
        await command.handler("extra-usage", host.ctx);
        expect(host.notices).toStrictEqual([allowed]);
      }),
    );
  });

  test("registers no old slash aliases and completes only exact case-sensitive prefixes in command order", async () => {
    await withCommandWorkspace(async (ws) =>
      withClaudeHost(ws, async (host) => {
        expect([...host.commands.keys()]).toStrictEqual(["claude"]);
        const complete = host.commands.get("claude")?.getArgumentCompletions;
        assert(complete);
        const status = { value: "status", label: "status" };
        const usage = { value: "usage", label: "usage" };
        const extra = { value: "extra-usage", label: "extra-usage" };
        const on = { value: "extra-usage on", label: "extra-usage on" };
        const off = { value: "extra-usage off", label: "extra-usage off" };
        const resume = { value: "resume", label: "resume" };
        const resumeOn = { value: "resume on", label: "resume on" };
        const resumeOff = { value: "resume off", label: "resume off" };
        expect(complete("")).toStrictEqual([
          status,
          usage,
          extra,
          on,
          off,
          resume,
          resumeOn,
          resumeOff,
        ]);
        const groups = [
          [["s", "st", "sta", "stat", "statu", "status"], [status]],
          [["u", "us", "usa", "usag", "usage"], [usage]],
          [
            [
              "e",
              "ex",
              "ext",
              "extr",
              "extra",
              "extra-",
              "extra-u",
              "extra-us",
              "extra-usa",
              "extra-usag",
              "extra-usage",
            ],
            [extra, on, off],
          ],
          [
            ["extra-usage ", "extra-usage o"],
            [on, off],
          ],
          [["extra-usage on"], [on]],
          [["extra-usage of", "extra-usage off"], [off]],
          [
            ["r", "resume"],
            [resume, resumeOn, resumeOff],
          ],
          [
            ["resume ", "resume o"],
            [resumeOn, resumeOff],
          ],
          [["resume of"], [resumeOff]],
          [
            [
              "S",
              "Usage",
              "Extra",
              " status",
              "status ",
              "extra-usage\t",
              "extra-usage  o",
              "extra-usage O",
              "extra-usage on ",
              "extra-usage off?",
              "sdk",
            ],
            [],
          ],
        ] as const;
        for (const [prefixes, rows] of groups) {
          for (const prefix of prefixes) {
            expect({ prefix, rows: complete(prefix) }).toStrictEqual({ prefix, rows });
          }
        }
      }),
    );
  });
});

const reserved = "pi_claude_sdk_validation_error";
const notFound = "Tool pi_claude_sdk_validation_error not found";
const fallback =
  "The tool did not run: its parameters do not match its schema. Call the declared mcp__pi__ tool again with valid parameters. Do not call pi_claude_sdk_validation_error.";
const unavailable =
  "That tool is not available, so it did not run. Call only a declared mcp__pi__ tool, with parameters that match its schema.";
const printed =
  "Your last reply printed a tool call as text, so nothing ran. Call the declared mcp__pi__ tool directly instead of writing a <call> tag or JSON.";

const call: ToolCall = {
  type: "toolCall",
  id: "bad",
  name: reserved,
  arguments: { error: "unexpected_sdk_tool" },
};
const assistant: AssistantMessage = {
  role: "assistant",
  provider: "claude",
  api: "claude",
  model: "claude-sonnet-5-6",
  stopReason: "toolUse",
  timestamp: 11,
  content: [
    call,
    { type: "toolCall", id: "sibling", name: "read", arguments: { path: "fixture" } },
  ],
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
};
const laterUser = { role: "user", content: "hello", timestamp: 9 } as const;
const failedResult: ToolResultMessage = {
  role: "toolResult",
  toolName: reserved,
  toolCallId: "bad",
  isError: true,
  content: [{ type: "text", text: notFound }],
  timestamp: 12,
  durationMs: 4,
  details: { source: "offline" },
  nestedCalls: {
    complete: true,
    calls: [{ id: "nested", name: "probe", arguments: { n: 2 }, status: "ok", durationMs: 2 }],
  },
};

function historyWithCall(patch: Partial<ToolCall>): Array<AgentMessage> {
  return [{ ...assistant, content: [{ ...call, ...patch }] }];
}

function normalized(text: string) {
  return {
    message: {
      role: "toolResult",
      toolName: "pi_claude_sdk_validation_error",
      toolCallId: "bad",
      isError: true,
      content: [{ type: "text", text }],
      timestamp: 12,
      durationMs: 4,
      details: { source: "offline" },
      nestedCalls: {
        complete: true,
        calls: [{ id: "nested", name: "probe", arguments: { n: 2 }, status: "ok", durationMs: 2 }],
      },
    },
  };
}

describe("reserved recovery input", () => {
  test.each([
    ["absent input", undefined],
    ["null input", null],
    ["scalar", "ZQ1000000000QZ"],
    ["array", [{ error: "printed_tool_call" }]],
    ["numeric code", { error: 42 }],
    ["null code", { error: null }],
    ["nested code", { error: { value: "printed_tool_call" } }],
    ["nested object", { arguments: { error: "printed_tool_call", extra: "ZQ9000000000000000QZ" } }],
    ["near-miss code", { error: "printed_tool_call " }],
  ])("returns the fixed schema reason for %s", (_label, raw) => {
    const decoded = decodeValidationInput(raw);
    expect(decoded).toStrictEqual(Option.none());
    expect(blockValidationRecovery(reserved, Option.getOrUndefined(decoded))).toStrictEqual({
      block: true,
      reason: fallback,
    });
  });
});

describe("reserved result normalization", () => {
  test.each([
    ["current provider and missing tool text", "claude", notFound],
    ["legacy provider and missing tool text", "claude-sdk", notFound],
    ["current provider and canonical text", "claude", unavailable],
  ] as const)(
    "normalizes %s without changing input or result metadata",
    (_label, provider, text) => {
      const message: ToolResultMessage = {
        ...structuredClone(failedResult),
        content: [{ type: "text", text }],
      };
      const history: Array<AgentMessage> = [
        { ...assistant, content: [{ ...call, arguments: { error: "printed_tool_call" } }] },
        { ...assistant, provider },
        laterUser,
      ];
      const before = structuredClone({ message, history });
      expect(normalizeValidationResult(message, history)).toStrictEqual(normalized(unavailable));
      expect({ message, history }).toStrictEqual(before);
    },
  );

  test.each<[string, AgentMessage, ReadonlyArray<AgentMessage>]>([
    ["empty history", failedResult, []],
    ["Anthropic assistant", failedResult, [{ ...assistant, provider: "anthropic" }]],
    ["foreign assistant", failedResult, [{ ...assistant, provider: "other" }]],
    ["ordinary stop", failedResult, [{ ...assistant, stopReason: "stop" }]],
    [
      "only an older assistant matches",
      failedResult,
      [assistant, { ...assistant, content: [] }, laterUser],
    ],
    ["wrong call ID", failedResult, historyWithCall({ id: "elsewhere" })],
    ["wrong call name", failedResult, historyWithCall({ name: "read" })],
    ["unknown code", failedResult, historyWithCall({ arguments: { error: "unknown" } })],
    ["numeric code", failedResult, historyWithCall({ arguments: { error: 42 } })],
    [
      "extra argument",
      failedResult,
      historyWithCall({ arguments: { error: "unexpected_sdk_tool", extra: "private" } }),
    ],
    ["wrong result ID", { ...failedResult, toolCallId: "sibling" }, [assistant]],
    ["wrong result name", { ...failedResult, toolName: "read" }, [assistant]],
    ["successful result", { ...failedResult, isError: false }, [assistant]],
    [
      "multiple content blocks",
      { ...failedResult, content: [...failedResult.content, { type: "text", text: "extra" }] },
      [assistant],
    ],
    ...[
      "Tool pi_claude_sdk_validation_error not found!",
      "Tool execution was cancelled",
      "Tool execution aborted",
      "Independent tool error",
      printed,
    ].map<[string, AgentMessage, Array<AgentMessage>]>((text) => [
      text,
      { ...failedResult, content: [{ type: "text", text }] },
      [assistant],
    ]),
  ])("does not rewrite a result when the mismatch is %s", (_label, message, history) => {
    const before = structuredClone({ message, history });
    expect(normalizeValidationResult(message, history)).toBeUndefined();
    expect({ message, history }).toStrictEqual(before);
  });

  test("only the failed reserved message hook reads the saved branch", async () => {
    await withWorkspace(async (workspace) =>
      withClaudeHost(workspace, async (host) => {
        const reads: Array<string> = [];
        const sessionManager = {
          getBranch() {
            reads.push("branch");
            return [
              {
                type: "message" as const,
                id: "assistant",
                parentId: null,
                timestamp: "2026-01-01T00:00:00.000Z",
                message: {
                  ...assistant,
                  content: [{ ...call, arguments: { error: "printed_tool_call" } }],
                },
              },
            ];
          },
        };
        expect([
          host.fire("message_end", { message: laterUser }, { sessionManager }),
          host.fire(
            "message_end",
            { message: { ...failedResult, toolName: "read" } },
            { sessionManager },
          ),
          host.fire(
            "message_end",
            { message: { ...failedResult, isError: false } },
            { sessionManager },
          ),
        ]).toStrictEqual([undefined, undefined, undefined]);
        expect(reads).toStrictEqual([]);
        expect(
          host.fire("message_end", { message: failedResult }, { sessionManager }),
        ).toStrictEqual(normalized(printed));
        expect(reads).toStrictEqual(["branch"]);
      }),
    );
  });
});

function styledBinary(controls: number) {
  return (
    "\u001b[31m\0\u001b[12;40H.".repeat(controls) +
    "\u001b[31m.\u001b[12;40H.".repeat(500 - controls)
  );
}

describe("Registered Bash safety hooks", () => {
  const tools = ["bash", "Bash", "read", "local-tool"];
  const discovery = 'cat "$(command -v __pi_fixture_42)"';
  const safe = "printf '%s' fixture-42";
  const blocked = { block: true, reason: refusal };

  const callCases = [
    ["bash", "discovered executable", discovery, blocked],
    ["Bash", "discovered executable", discovery, undefined],
    ["read", "discovered executable", discovery, undefined],
    ["local-tool", "discovered executable", discovery, undefined],
    ...tools.map((tool) => [tool, "plain text", safe, undefined] as const),
  ] as const;

  test.each(callCases)(
    "checks %s tool calls with %s without notifying or changing the input",
    async (tool, _label, command, expected) => {
      await withWorkspace(async (ws) =>
        withClaudeHost(ws, async (host) => {
          const input = Object.freeze({ command });
          const event = Object.freeze({
            type: "tool_call" as const,
            toolName: tool,
            toolCallId: "call",
            input,
          });
          expect(host.fire("tool_call", event)).toStrictEqual(expected);
          expect(event.input).toStrictEqual({ command });
          expect(host.notices).toStrictEqual([]);
        }),
      );
    },
  );

  const resultCases = [
    {
      label: "plain text",
      output: "a short fixture",
      marker: "short",
      replacement: undefined,
      warning: undefined,
    },
    {
      label: "binary data",
      output: "\u0001fixture.".repeat(700),
      marker: "fixture.",
      replacement: binaryNotice("6,300", "; exit code 3 (0.2s)"),
      warning: {
        text: "Quarantined binary-like bash output; it was kept out of the context.",
        level: "warning",
      },
    },
    {
      label: "base64 data",
      output: "QWxh".repeat(2300),
      marker: "QWxh",
      replacement: base64Notice("9,200", "; exit code 3 (0.2s)"),
      warning: {
        text: "Quarantined base64-like bash output; it was kept out of the context.",
        level: "warning",
      },
    },
  ];

  const resultCasesByToolAndUI = tools.flatMap((tool) =>
    [true, false].flatMap((hasUI) =>
      resultCases.map((row) => ({
        ...row,
        tool,
        hasUI,
        expected:
          tool === "bash" && row.replacement !== undefined
            ? {
                content: [textBlock(row.replacement)],
                structuredContent: {
                  output: row.replacement,
                  exit_code: 3,
                  wall_time_seconds: 0.2,
                  truncated: false,
                },
              }
            : undefined,
        notices: tool === "bash" && hasUI && row.warning !== undefined ? [row.warning] : [],
      })),
    ),
  );

  test.each(resultCasesByToolAndUI)(
    "filters $tool results with $label (UI: $hasUI)",
    async ({ tool, hasUI, output, marker, expected, notices }) => {
      await withWorkspace(async (ws) =>
        withClaudeHost(ws, async (host) => {
          const block = Object.freeze(textBlock(output));
          const content = [block];
          const structuredContent = Object.freeze({
            output,
            exit_code: 3,
            wall_time_seconds: 0.2,
            truncated: false,
          });
          const event = Object.freeze({ toolName: tool, content, structuredContent });
          const result = host.fire("tool_result", event, { hasUI });
          expect(result).toStrictEqual(expected);
          expect(JSON.stringify([result])).not.toContain(marker);
          expect(content).toStrictEqual([textBlock(output)]);
          expect(structuredContent).toStrictEqual({
            output,
            exit_code: 3,
            wall_time_seconds: 0.2,
            truncated: false,
          });
          expect(host.notices).toStrictEqual(notices);
        }),
      );
    },
  );

  const styledBase64 = "\u001b[31mA\u001b[12;40HA".repeat(512);

  test.each([
    ["just below the base64 minimum", styledBase64 + "A".repeat(7167), undefined],
    [
      "at the base64 minimum",
      styledBase64 + "A".repeat(7168),
      { content: [textBlock(base64Notice("14,848"))] },
    ],
    ["just below the binary density cutoff", styledBinary(14), undefined],
    [
      "at the binary density cutoff",
      styledBinary(15),
      { content: [textBlock(binaryNotice("7,500"))] },
    ],
  ])("classifies parameterized CSI output %s", async (_label, output, expected) => {
    await withWorkspace(async (ws) =>
      withClaudeHost(ws, async (host) => {
        const event = { toolName: "bash", content: [textBlock(output)] };
        expect(host.fire("tool_result", event, { hasUI: false })).toStrictEqual(expected);
      }),
    );
  });

  test("replaces images and binary structured output with the base64 display notice", async () => {
    await withWorkspace(async (ws) =>
      withClaudeHost(ws, async (host) => {
        const content = [
          textBlock("QWxh".repeat(2300)),
          { type: "image" as const, mimeType: "image/png", data: "c3ludGhldGlj" },
        ];
        const structuredContent = {
          output: "\0fixture.".repeat(700),
          exit_code: 3,
          wall_time_seconds: 0.2,
          truncated: true,
        };
        const notice = base64Notice("9,200", "; exit code 3 (0.2s)");
        expect(
          host.fire("tool_result", { toolName: "bash", content, structuredContent }),
        ).toStrictEqual({
          content: [textBlock(notice)],
          structuredContent: { ...structuredContent, output: notice },
        });
        expect(host.notices).toStrictEqual([
          {
            text: "Quarantined base64-like bash output; it was kept out of the context.",
            level: "warning",
          },
        ]);
      }),
    );
  });

  test("replaces a display-only Bash result without inventing structured output", async () => {
    await withWorkspace(async (ws) =>
      withClaudeHost(ws, async (host) => {
        const output = `${"\0display-only-marker".repeat(300)}\n\nCommand exited with code 3`;
        const content = [Object.freeze(textBlock(output))];
        const result = host.fire("tool_result", { toolName: "bash", content }, { hasUI: false });
        expect(result).toStrictEqual({
          content: [textBlock(`${binaryNotice("6,028")}\n\nCommand exited with code 3`)],
        });
        expect(JSON.stringify(result)).not.toContain("display-only-marker");
        expect(content).toStrictEqual([textBlock(output)]);
        expect(host.notices).toStrictEqual([]);
      }),
    );
  });

  test("rewrites a recorded Bash message in the context hook without mutating history", async () => {
    await withWorkspace(async (ws) =>
      withClaudeHost(ws, async (host) => {
        const user = { role: "user", content: "inspect it", timestamp: 42 } as const;
        const metadata = {
          role: "toolResult",
          toolName: "bash",
          toolCallId: "recorded",
          isError: true,
          timestamp: 43,
        } as const;
        const output = "\0payload".repeat(5000);
        const recorded = Object.freeze({
          ...metadata,
          content: [Object.freeze(textBlock(output))],
        });
        const history = [user, recorded];
        const result = host.fire("context", { messages: history });
        expect(result).toStrictEqual({
          messages: [user, { ...metadata, content: [textBlock(binaryNotice("40,000"))] }],
        });
        expect(result?.messages?.[0]).toBe(user);
        expect(JSON.stringify(result)).not.toContain("payload");
        expect(history).toStrictEqual([user, { ...metadata, content: [textBlock(output)] }]);
        expect(host.notices).toStrictEqual([]);
      }),
    );
  });

  test("adds only the named safety advice alongside another extension's section without a Claude model", async () => {
    await withWorkspace(async (ws) =>
      withClaudeHost(ws, async (host) => {
        const sections = { "mm-mode": "Router." };
        const fire: (
          name: "before_agent_start",
          event: ClaudeEvents["before_agent_start"],
        ) => BeforeAgentStartEventResult | undefined = host.fire.bind(host);
        expect(
          fire("before_agent_start", { messageType: "user", systemPromptOptions: { sections } }),
        ).toBeUndefined();
        expect(sections).toStrictEqual({
          "mm-mode": "Router.",
          "bash-output-safety":
            "Bash output safety: never cat an executable or print raw binary/base64 data. If the current Pi tools provide shell access, use available utilities such as file, otool, or strings for executables. When a tool can do so, inspect encoded files via metadata instead of stdout.",
        });
      }),
    );
  });
});

const piCapabilities = {
  label: "Agent SDK",
  reasoning: true,
  thinkingLevelMap: {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  },
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 128_000,
};

function withPickerUi(run: () => void): void {
  const themeKey = Symbol.for("@earendil-works/pi-coding-agent:theme");
  const previousTheme = Object.getOwnPropertyDescriptor(globalThis, themeKey);
  const previousKeys = getKeybindings();
  const theme = getThemeByName("system");
  assert(theme !== undefined, "test setup: Pi system theme is unavailable");
  try {
    Object.defineProperty(globalThis, themeKey, { configurable: true, value: theme });
    setKeybindings(testKeybindings());
    run();
  } finally {
    setKeybindings(previousKeys);
    if (previousTheme === undefined) {
      Reflect.deleteProperty(globalThis, themeKey);
    } else {
      Object.defineProperty(globalThis, themeKey, previousTheme);
    }
  }
}

const allClaudeRows = [
  "claude-fable-5-2 · Agent SDK [claude]",
  "claude-haiku-5-5 · Agent SDK [claude]",
  "claude-opus-5-6 · Agent SDK [claude]",
  "claude-sonnet-5-6 · Agent SDK [claude]",
];
const searchCases = [
  ["Agent SDK", allClaudeRows],
  ["aGeNt sDk", allClaudeRows],
  ["claude/", allClaudeRows],
  ["CLAUDE-FABLE-5-2", ["claude-fable-5-2 · Agent SDK [claude]"]],
  ["opus agent", ["claude-opus-5-6 · Agent SDK [claude]"]],
  ["claude-haiku-4-5", []],
] as const;

function pickerText(picker: ModelSelectorComponent): Array<string> {
  return picker.render(120).map((line) => stripVTControlCharacters(line).trimEnd());
}

function pickerRows(lines: ReadonlyArray<string>): Array<string> {
  return lines
    .flatMap((line) => (line.endsWith(" [claude]") ? [line.replace(/^[ →✓]+/u, "")] : []))
    .toSorted();
}

describe("Claude models in Pi", () => {
  test("registers four exact Pi models in family order with subscription costs and no SDK-only fields", async () => {
    await withWorkspace(async (workspace) =>
      withClaudeHost(workspace, async ({ providers }) => {
        expect([...providers.keys()]).toStrictEqual(["claude"]);
        expect(providers.get("claude")?.models).toStrictEqual([
          { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", ...piCapabilities },
          { id: "claude-opus-5-6", name: "Claude Opus 5.6", ...piCapabilities },
          { id: "claude-fable-5-2", name: "Claude Fable 5.2", ...piCapabilities },
          { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", ...piCapabilities },
        ]);
      }),
    );
  });

  test("offers low through max reasoning and finds and selects subscription models in Pi's picker", async () => {
    await withWorkspace(async (workspace) =>
      withOfflineSession(
        workspace,
        {
          tools: [],
          streamSimple() {
            throw new Error("the model picker must not generate a response");
          },
        },
        async (session) => {
          const { modelRuntime, model } = session;
          const scoped = modelRuntime
            .getAvailableSnapshot()
            .filter(({ provider }) => provider === "claude")
            .map((entry) => ({ model: entry }));
          const original = structuredClone(scoped);
          const levels = ["low", "medium", "high", "xhigh", "max"];
          expect(
            Object.fromEntries(
              scoped.map(({ model: entry }) => [entry.id, getSupportedThinkingLevels(entry)]),
            ),
          ).toStrictEqual({
            "claude-sonnet-5-6": levels,
            "claude-opus-5-6": levels,
            "claude-fable-5-2": levels,
            "claude-haiku-5-5": levels,
          });
          expect(model?.id).toBe("claude-sonnet-5-6");
          const selected: Array<Model<string>> = [];
          withPickerUi(() => {
            const tui = testTui();
            for (const [query, rows] of searchCases) {
              const picker = new ModelSelectorComponent(
                tui,
                model,
                modelRuntime,
                scoped,
                () => {
                  throw new Error("search alone must not select a model");
                },
                () => undefined,
                query,
              );
              try {
                expect({ query, rows: pickerRows(pickerText(picker)) }).toStrictEqual({
                  query,
                  rows,
                });
              } finally {
                picker.dispose();
              }
            }
            const picker = new ModelSelectorComponent(
              tui,
              model,
              modelRuntime,
              scoped,
              (picked: Model<string>) => {
                selected.push(picked);
              },
              () => undefined,
              "haiku",
            );
            try {
              const lines = pickerText(picker);
              expect(pickerRows(lines)).toStrictEqual(["claude-haiku-5-5 · Agent SDK [claude]"]);
              expect(lines).toContain("→   claude-haiku-5-5 · Agent SDK [claude]");
              expect(lines).toContain("  Model Name: Claude Haiku 5.5");
              expect(
                selected.map(({ provider, id, name, label }) => ({ provider, id, name, label })),
              ).toStrictEqual([]);
              picker.handleInput("\r");
            } finally {
              picker.dispose();
            }
          });
          expect(
            selected.map(({ provider, id, name, label }) => ({ provider, id, name, label })),
          ).toStrictEqual([
            {
              provider: "claude",
              id: "claude-haiku-5-5",
              name: "Claude Haiku 5.5",
              label: "Agent SDK",
            },
          ]);
          const [picked] = selected;
          assert(picked !== undefined, "test setup: Haiku was not selected");
          await session.setModel(picked, { persist: false });
          expect(session.model?.id).toBe("claude-haiku-5-5");
          expect(scoped).toStrictEqual(original);
        },
      ),
    );
  });
});
