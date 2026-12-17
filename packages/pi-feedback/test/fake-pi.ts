import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  MessageEndEvent,
  SessionStartEvent,
  SessionTreeEvent,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import type { BatchCall } from "../batch.ts";
import type {
  FeedbackContext,
  FeedbackRegistration,
  FeedbackTool,
  NoteRenderer,
} from "../feedback.ts";
import type { FooterContext } from "../footer.ts";
import type { FeedbackCommandContext } from "../toggle.ts";
import type { TriageRegistration } from "../triage-tool.ts";
import { TRIAGE_TOOL } from "../triage-verdict.ts";

type TriageTool = Parameters<TriageRegistration["registerTool"]>[0];

type Command = Parameters<FeedbackRegistration["registerCommand"]>[1];

type StartHandler = (event: ToolExecutionStartEvent) => void;

type SessionStartHandler = (
  event: SessionStartEvent,
  ctx: { sessionManager: SessionManager } & FooterContext,
) => void | Promise<void>;

type SessionTreeHandler = (event: SessionTreeEvent) => void;

type ShutdownHandler = () => Promise<void>;

type RunStartHandler = () => void;

type AgentEndHandler = (event: { type: "agent_end" }) => Promise<void>;

type CompactHandler = (event: { type: "session_compact" }) => void;

type Handler =
  | EndHandler
  | MessageHandler
  | StartHandler
  | SessionStartHandler
  | SessionTreeHandler
  | ShutdownHandler
  | RunStartHandler
  | AgentEndHandler
  | CompactHandler;

type Exposure = NonNullable<FeedbackTool["exposure"]>;

type EndHandler = (event: ToolExecutionEndEvent, ctx: FeedbackContext) => Promise<void>;

type MessageHandler = (event: Pick<MessageEndEvent, "message">) => void;

function isFeedbackTool(tool: FeedbackTool | TriageTool): tool is FeedbackTool {
  return tool.name !== TRIAGE_TOOL;
}

function isEndHandler(name: string, _handler: Handler): _handler is EndHandler {
  return name === "tool_execution_end";
}

function isStartHandler(name: string, _handler: Handler): _handler is StartHandler {
  return name === "tool_execution_start";
}

function isSessionStartHandler(name: string, _handler: Handler): _handler is SessionStartHandler {
  return name === "session_start";
}

function isSessionTreeHandler(name: string, _handler: Handler): _handler is SessionTreeHandler {
  return name === "session_tree";
}

function isShutdownHandler(name: string, _handler: Handler): _handler is ShutdownHandler {
  return name === "session_shutdown";
}

function isAgentEndHandler(name: string, _handler: Handler): _handler is AgentEndHandler {
  return name === "agent_end";
}

function isCompactHandler(name: string, _handler: Handler): _handler is CompactHandler {
  return name === "session_compact";
}

function isRunStartHandler(name: string, _handler: Handler): _handler is RunStartHandler {
  return name === "before_agent_start";
}

const renderOptions = { expanded: false, keyText: () => "", keyHint: () => "" };
const plainTheme = { fg: (_color: string, text: string) => text };

function renderText(component: Component | undefined): string {
  return (component?.render(200) ?? [])
    .map((line) => line.trim())
    .join("\n")
    .trim();
}

export function fakePi(
  packagesDir: string,
  agentDir = "/home/u/.pi/agent",
  sessionManager = SessionManager.inMemory("/repo", { id: "session-a" }),
  excluded: ReadonlyArray<string> = [],
) {
  const tools: Array<FeedbackTool> = [];
  const triageTools: Array<TriageTool> = [];
  const extensionTools = new Map<string, { exposure: Exposure; defaultActive: boolean }>();
  const renderers = new Map<string, NoteRenderer>();
  const commands = new Map<string, Command>();
  const endHandlers: Array<EndHandler> = [];
  const messageHandlers: Array<MessageHandler> = [];
  const startHandlers: Array<StartHandler> = [];
  const sessionStartHandlers: Array<SessionStartHandler> = [];
  const sessionTreeHandlers: Array<SessionTreeHandler> = [];
  const shutdownHandlers: Array<ShutdownHandler> = [];
  const agentEndHandlers: Array<AgentEndHandler> = [];
  const runStartHandlers: Array<RunStartHandler> = [];
  const compactHandlers: Array<CompactHandler> = [];
  const notes: Array<{ customType: string; data: unknown }> = [];
  const notifications: Array<{ message: string; level: string | undefined }> = [];
  const statusCalls: Array<{ key: string; text: string | undefined }> = [];
  let ui = true;
  let starting: Array<Promise<void>> = [];
  const footerUi: FooterContext["ui"] = {
    theme: { fg: (color: string, text: string) => `<${color}>${text}</${color}>` },
    setStatus: (key, text) => {
      statusCalls.push({ key, text });
    },
  };
  const builtins = ["read", "bash"];
  let active = [...builtins];
  let pending = new Set<string>();
  let restored = new Set<string>();
  let appendError: Error | undefined;
  let registrations = 0;
  const pendingNamespaces: Array<string> = [];

  const isRegistered = (name: string): boolean =>
    builtins.includes(name) || (extensionTools.has(name) && !excluded.includes(name));

  const isDeclarable = (name: string): boolean =>
    isRegistered(name) && extensionTools.get(name)?.exposure !== "hidden";

  const isActivatedOnRegistration = (name: string): boolean =>
    isDeclarable(name) && extensionTools.get(name)?.defaultActive !== false;

  const applyLoadout = (names: ReadonlyArray<string>): void => {
    active = [...new Set(names)].filter((name) => isDeclarable(name));

    for (const name of active) {
      pending.delete(name);
    }
  };

  const register = (name: string, exposure: Exposure, defaultActive: boolean): void => {
    const before = isActivatedOnRegistration(name);
    extensionTools.set(name, { exposure, defaultActive });
    const activated = !before && isActivatedOnRegistration(name) ? [name] : [];
    applyLoadout([...active, ...activated, ...pending]);
  };

  const restore = (names: ReadonlyArray<string> | undefined): void => {
    if (names !== undefined) {
      restored = new Set(names);
      pending = new Set(names.filter((name) => !excluded.includes(name)));
      applyLoadout(names);
    }
  };

  const registered: Array<{
    name: string;
    sourceInfo: { path: string; source: string };
    namespace?: { name: string };
    annotations?: { readOnlyHint: boolean };
  }> = [
    { name: "read", sourceInfo: { path: "builtin:read", source: "builtin" } },
    { name: "bash", sourceInfo: { path: "builtin:bash", source: "builtin" } },
    {
      name: "pi_claude_sdk_validation_error",
      sourceInfo: { path: `${packagesDir}/pi-claude/index.ts`, source: "local" },
      annotations: { readOnlyHint: true },
    },
    { name: "outside", sourceInfo: { path: "/elsewhere/pi-claude/index.ts", source: "local" } },
  ];

  const slashCommands = [
    {
      name: "skills",
      source: "extension",
      sourceInfo: { path: `${packagesDir}/pi-skills/index.ts` },
    },
    {
      name: "skill:tidy",
      source: "skill",
      sourceInfo: { path: `${agentDir}/skills/tidy/SKILL.md` },
    },
  ];

  const execs: Array<{
    command: string;
    args: ReadonlyArray<string>;
    signal: AbortSignal | undefined;
  }> = [];
  let execResult = { stdout: "", stderr: "", code: 0, killed: false, truncated: false };
  let execHeld: Promise<void> | undefined;

  const pi: FeedbackRegistration & TriageRegistration & Pick<ExtensionAPI, "exec"> = {
    exec: async (command, args, options) => {
      const signal = options?.signal;
      execs.push({ command, args, signal });
      const aborted = new Promise<void>((resolve) => {
        signal?.addEventListener("abort", () => {
          resolve();
        });
      });
      await Promise.race([execHeld ?? Promise.resolve(), aborted]);

      return signal?.aborted === true ? { ...execResult, killed: true } : execResult;
    },
    registerTool: (tool: FeedbackTool | TriageTool) => {
      if (!isFeedbackTool(tool)) {
        triageTools.push(tool);

        return;
      }

      registrations += 1;
      const index = tools.findIndex((known) => known.name === tool.name);
      tools.splice(index === -1 ? tools.length : index, 1, tool);
      register(tool.name, tool.exposure ?? "direct", true);
    },
    registerEntryRenderer: (customType, renderer) => {
      renderers.set(customType, renderer);
    },
    registerCommand: (name, options) => {
      commands.set(name, options);
    },
    on: (name: string, handler: Handler) => {
      if (isShutdownHandler(name, handler)) {
        shutdownHandlers.push(handler);
      } else if (isAgentEndHandler(name, handler)) {
        agentEndHandlers.push(handler);
      } else if (isCompactHandler(name, handler)) {
        compactHandlers.push(handler);
      } else if (isRunStartHandler(name, handler)) {
        runStartHandlers.push(handler);
      } else if (isSessionStartHandler(name, handler)) {
        sessionStartHandlers.push(handler);
      } else if (isSessionTreeHandler(name, handler)) {
        sessionTreeHandlers.push(handler);
      } else if (isEndHandler(name, handler)) {
        endHandlers.push(handler);
      } else if (isStartHandler(name, handler)) {
        startHandlers.push(handler);
      } else {
        messageHandlers.push(handler);
      }
    },
    appendEntry: (customType, data) => {
      if (appendError !== undefined) {
        throw appendError;
      }

      sessionManager.appendCustomEntry(customType, data);
      notes.push({ customType, data });
    },
    getAllTools: () => [
      ...registered,
      ...tools.flatMap((tool) =>
        isRegistered(tool.name)
          ? [
              {
                name: tool.name,
                sourceInfo: { path: `${packagesDir}/pi-feedback/index.ts`, source: "local" },
              },
            ]
          : [],
      ),
    ],
    getCommands: () => slashCommands,
    getPendingNamespaces: () => pendingNamespaces.map((name) => ({ namespace: { name } })),
    getActiveTools: () => [...active],
    setActiveTools: (names) => {
      const previous = active;
      applyLoadout(names);

      if (previous.some((name) => !active.includes(name) && restored.has(name))) {
        pending.clear();
      }
    },
  };

  const ctx = (): FeedbackContext => ({
    sessionManager,
    model: { provider: "claude", id: "claude-opus-5-5" },
  });

  const commandCtx: FeedbackCommandContext = {
    sessionManager,
    model: { provider: "claude", id: "claude-opus-5-5" },
    ui: {
      notify: (message, level) => {
        notifications.push({ message, level });
      },
    },
  };

  const tool = (): FeedbackTool => {
    const [first] = tools;

    if (first === undefined) {
      throw new Error("test setup: no tool registered");
    }

    return first;
  };

  const emitEnd = async (event: ToolExecutionEndEvent, model = ctx().model): Promise<void> => {
    for (const handler of endHandlers) {
      await handler(event, { sessionManager, model });
    }
  };

  return {
    pi,
    tools,
    triageTools,
    execs,
    holdExec: () => {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      execHeld = promise.then(() => undefined);

      return () => {
        resolve(undefined);
      };
    },
    setExecResult: (next: { stdout: string; stderr: string; code: number }) => {
      execResult = { ...next, killed: false, truncated: false };
    },
    notes,
    notifications,
    statusCalls,
    status: (key: string) => statusCalls.findLast((call) => call.key === key)?.text,
    withoutUi: () => {
      ui = false;
    },
    active: () => active,
    sessionManager,
    failAppends: (error: Error | undefined) => {
      appendError = error;
    },
    pending: () => [...pending],
    useSession: (id: string) => {
      sessionManager.newSession({ id });
    },
    registerTestTool: (name: string, exposure: NonNullable<FeedbackTool["exposure"]>) => {
      register(name, exposure, true);
    },
    registrations: () => registrations,
    connectMcp: (server: string, connecting: boolean) => {
      if (connecting) {
        pendingNamespaces.push(`mcp__${server}`);
      } else {
        registered.push({
          name: `mcp__${server}__search`,
          sourceInfo: { path: "builtin:mcp", source: "builtin" },
          namespace: { name: `mcp__${server}` },
        });
      }
    },
    registerExtensionTool: (name: string, path: string, namespace?: string) => {
      const definition = { name, sourceInfo: { path, source: "local" } };
      registered.push(
        namespace === undefined ? definition : { ...definition, namespace: { name: namespace } },
      );
    },
    forget: (name: string) => {
      registered.splice(0, registered.length, ...registered.filter((known) => known.name !== name));
      pendingNamespaces.splice(
        0,
        pendingNamespaces.length,
        ...pendingNamespaces.filter((namespace) => namespace !== name),
      );
    },
    registerLate: (name: string) => {
      register(name, "direct", false);
    },
    compacted: () => {
      for (const handler of compactHandlers) {
        handler({ type: "session_compact" });
      }
    },
    runStart: () => {
      for (const handler of runStartHandlers) {
        handler();
      }
    },
    runEnd: async () => {
      for (const handler of agentEndHandlers) {
        await handler({ type: "agent_end" });
      }
    },
    shutdown: async () => {
      for (const handler of shutdownHandlers) {
        await handler();
      }
    },
    start: (reason: SessionStartEvent["reason"], restoredTools?: ReadonlyArray<string>) => {
      restore(restoredTools);

      starting = sessionStartHandlers.map(async (handler) =>
        handler({ type: "session_start", reason }, { sessionManager, hasUI: ui, ui: footerUi }),
      );
    },
    ready: async () => Promise.all(starting),
    tree: (newLeafId: string | null, restoredTools?: ReadonlyArray<string>) => {
      const oldLeafId = sessionManager.getLeafId();

      if (newLeafId === null) {
        sessionManager.resetLeaf();
      } else {
        sessionManager.branch(newLeafId);
      }

      restore(restoredTools);

      for (const handler of sessionTreeHandlers) {
        handler({ type: "session_tree", newLeafId, oldLeafId });
      }
    },
    call: async (params: Parameters<FeedbackTool["execute"]>[1]) =>
      tool().execute("call-1", params, undefined, undefined, ctx()),
    batch: (calls: ReadonlyArray<BatchCall>) => {
      const message: MessageEndEvent["message"] = {
        role: "assistant",
        content: calls.map((call) => ({
          type: "toolCall",
          id: call.id,
          name: call.name,
          arguments: { ...call.args },
        })),
        api: "anthropic-messages",
        provider: "claude",
        model: "claude",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: 0,
      };

      for (const handler of messageHandlers) {
        handler({ message });
      }
    },
    toolResult: (toolCallId: string) => {
      const message: MessageEndEvent["message"] = {
        role: "toolResult",
        toolCallId,
        toolName: "bash",
        content: [{ type: "text", text: "done" }],
        isError: false,
        timestamp: 0,
      };

      for (const handler of messageHandlers) {
        handler({ message });
      }
    },
    emitEnd,
    end: async (toolName: string, isError: boolean, text: string, toolCallId = "call-2") => {
      const event: ToolExecutionEndEvent = {
        type: "tool_execution_end",
        toolCallId,
        toolName,
        result: { content: [{ type: "text", text }] },
        isError,
      };

      await emitEnd(event);
    },
    nestedStart: (
      parentToolCallId: string,
      toolCallId: string,
      toolName: string,
      args: JsonObject,
    ) => {
      const event: ToolExecutionStartEvent = {
        type: "tool_execution_start",
        toolCallId,
        toolName,
        args,
        parentToolCallId,
      };

      for (const handler of startHandlers) {
        handler(event);
      }
    },
    nestedEnd: async (
      parentToolCallId: string,
      toolCallId: string,
      toolName: string,
      isError: boolean,
      text: string,
    ) => {
      const event: ToolExecutionEndEvent = {
        type: "tool_execution_end",
        toolCallId,
        toolName,
        result: { content: [{ type: "text", text }] },
        isError,
        parentToolCallId,
      };

      await emitEnd(event);
    },
    command: async (args: string) => {
      const command = commands.get("feedback");

      if (command === undefined) {
        throw new Error("test setup: no /feedback command");
      }

      await command.handler(args, commandCtx);
    },
    completions: (prefix: string) =>
      (commands.get("feedback")?.getArgumentCompletions(prefix) ?? []).map((item) => item.value),
    render: (customType: string, data: JsonValue) =>
      renderText(renderers.get(customType)?.({ data }, renderOptions, plainTheme)),
  };
}
