import { join } from "node:path";
import type { ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import type {
  MessageEndEvent,
  SessionStartEvent,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { registerFeedback } from "../../feedback.ts";
import type {
  FeedbackContext,
  FeedbackDependencies,
  FeedbackParams,
  FeedbackRegistration,
  FeedbackTool,
  NoteRenderer,
} from "../../feedback.ts";
import type { FooterContext } from "../../footer.ts";
import type { ToolSource } from "../../owner.ts";
import type { AreaCommand } from "../../report-area.ts";
import type { FeedbackCommandContext } from "../../toggle.ts";
import { BASE_TIME } from "./rows.ts";
import { createSession } from "./session.ts";
import type { TestSession } from "./session.ts";
import type { TemporaryLedger } from "./temporary-ledger.ts";

type Context = FeedbackContext &
  FooterContext &
  FeedbackCommandContext & {
    readonly sessionManager: TestSession;
  };
type Notice = { readonly text: string; readonly level: Parameters<Context["ui"]["notify"]>[1] };
type Status = { readonly key: string; readonly text: string | undefined };
type Command = Parameters<FeedbackRegistration["registerCommand"]>[1];
export type Events = {
  session_start: SessionStartEvent;
  tool_execution_start: ToolExecutionStartEvent;
  tool_execution_end: ToolExecutionEndEvent;
  message_end: MessageEndEvent;
  session_shutdown: { readonly type: "session_shutdown" };
  agent_end: { readonly type: "agent_end" };
  before_agent_start: { readonly type: "before_agent_start" };
  session_compact: { readonly type: "session_compact" };
};
export type EventType = keyof Events;
type Handler<K extends EventType> = (event: Events[K], ctx: Context) => void | Promise<void>;
export type Call = {
  readonly id: string;
  readonly name: string;
  readonly args?: ToolCall["arguments"];
  readonly parent?: string;
};
export type Completion = {
  readonly result: unknown;
  readonly isError: boolean;
  readonly durationMs?: number;
};
export type Source = ToolSource & {
  readonly exposure?: "direct" | "hidden" | "deferred" | "codemode" | "model-only";
  readonly defaultActive?: boolean;
};

export type HostOptions = {
  readonly session?: TestSession;
  readonly hasUI?: boolean;
  readonly model?: FeedbackContext["model"];
  readonly loadout?: ReadonlyArray<string>;
  readonly tools?: ReadonlyArray<Source>;
  readonly excludeTools?: ReadonlyArray<string>;
  readonly areaCommands?: ReadonlyArray<AreaCommand>;
  readonly pendingNamespaces?: ReturnType<FeedbackRegistration["getPendingNamespaces"]>;
  readonly register?: (pi: FeedbackRegistration, deps: FeedbackDependencies) => void;
  readonly dependencies?: Partial<Omit<FeedbackDependencies, "ledger">>;
};

const TOOL = "harness_feedback";

export function builtin(name: string, readOnlyHint = name === "read"): Source {
  return {
    name,
    sourceInfo: { path: `builtin:${name}`, source: "builtin" },
    annotations: { readOnlyHint },
  };
}

export type FeedbackHost = ReturnType<typeof createHost>;

export function createHost(ledger: TemporaryLedger, options: HostOptions = {}) {
  let session = options.session ?? createSession();
  const hasUI = options.hasUI ?? true;
  let model = options.model;
  const dependencies: FeedbackDependencies = {
    packagesDir: join(ledger.dir, "packages"),
    ownPackages: ["pi-claude", "pi-feedback", "pi-skills"],
    home: ledger.dir,
    agentDir: ledger.agentDir,
    piVersion: "1.10.0",
    clock: ledger.clock,
    ...options.dependencies,
    ledger: ledger.file,
  };
  const src = {
    path: join(dependencies.packagesDir, "pi-feedback", "index.ts"),
    source: "extension",
  };
  const tools = new Map<string, Source>();
  const registrations: Array<FeedbackTool> = [];
  const definitions = new Map<string, FeedbackTool>();
  const commands = new Map<string, Command>();
  const renderers = new Map<string, NoteRenderer>();
  const notices: Array<Notice> = [];
  const statusCalls: Array<Status> = [];
  const statuses = new Map<string, string>();
  const warnings: Array<string> = [];
  const listeners: { [K in EventType]: Array<Handler<K>> } = {
    session_start: [],
    tool_execution_start: [],
    tool_execution_end: [],
    message_end: [],
    session_shutdown: [],
    agent_end: [],
    before_agent_start: [],
    session_compact: [],
  };
  const startedCalls = new Map<string, Call>();
  const hooks: {
    beforeStart?: () => Promise<void>;
    beforeEntry?: (type: string, data: unknown) => void;
    afterEntry?: (type: string, data: unknown) => void;
    status?: (status: Status) => void;
  } = {};
  let active: Array<string> = [];
  let pending = new Set<string>();
  let restored = new Set<string>();
  let closed = false;
  const allowed = (name: string) => options.excludeTools?.includes(name) !== true;

  const applyLoadout = (requested: ReadonlyArray<string>) => {
    active = [
      ...new Set([...active.filter((name) => requested.includes(name)), ...requested]),
    ].filter((name) => {
      const tool = tools.get(name);
      return tool !== undefined && tool.exposure !== "hidden";
    });
    for (const name of active) {
      pending.delete(name);
    }
  };
  const restoreLoadout = (names: ReadonlyArray<string>) => {
    restored = new Set(names);
    pending = new Set(names.filter((name) => allowed(name)));
    applyLoadout(names);
  };
  const setActiveTools: FeedbackRegistration["setActiveTools"] = (names) => {
    const previous = active;
    applyLoadout(names);
    if (previous.some((name) => restored.has(name) && !active.includes(name))) {
      pending.clear();
    }
  };
  const autoActive = (tool: Source | undefined) =>
    tool !== undefined &&
    tool.defaultActive !== false &&
    ["direct", "model-only"].includes(tool.exposure ?? "direct");
  const registerTool = (tool: Source) => {
    if (!allowed(tool.name)) {
      return;
    }
    const activate = autoActive(tool) && !autoActive(tools.get(tool.name));
    tools.set(tool.name, { ...tool, exposure: tool.exposure ?? "direct" });
    applyLoadout([...active, ...(activate ? [tool.name] : []), ...pending]);
  };
  for (const tool of options.tools ?? [builtin("read"), builtin("bash")]) {
    registerTool(tool);
  }

  const ctx = (): Context => ({
    sessionManager: session,
    get model() {
      return model;
    },
    hasUI,
    ui: {
      notify: (text, level) => {
        if (hasUI) {
          notices.push({ text, level });
        }
      },
      theme: { fg: (color, text) => `<${color}>${text}</${color}>` },
      setStatus: (key, text) => {
        const status = { key, text };
        statusCalls.push(status);
        if (!hasUI) {
          throw new Error("Cannot set status without a UI.");
        }
        if (text === undefined) {
          statuses.delete(key);
        } else {
          statuses.set(key, text);
        }
        hooks.status?.(status);
      },
    },
  });

  const pi: FeedbackRegistration = {
    on: <K extends EventType>(name: K, handler: Handler<K>) => {
      listeners[name].push(handler);
    },
    registerTool: (tool) => {
      registrations.push(tool);
      definitions.set(tool.name, tool);
      registerTool({ ...tool, sourceInfo: src });
    },
    registerCommand: (name, command) => {
      commands.set(name, command);
    },
    registerEntryRenderer: (type, render) => {
      renderers.set(type, render);
    },
    appendEntry: (type: string, data: unknown) => {
      hooks.beforeEntry?.(type, data);
      session.appendCustom(type, data);
      hooks.afterEntry?.(type, data);
    },
    getAllTools: () => [...tools.values()],
    getCommands: () => [
      ...[...commands.values()].map(() => ({ source: "extension", sourceInfo: src })),
      ...(options.areaCommands ?? []),
    ],
    getPendingNamespaces: () => options.pendingNamespaces ?? [],
    getActiveTools: () => [...active],
    setActiveTools,
  };
  (options.register ?? registerFeedback)(pi, {
    writeWarning: (text) => {
      warnings.push(text);
    },
    ...dependencies,
  });
  if (options.loadout !== undefined) {
    restoreLoadout(options.loadout);
  }

  const ensureOpen = () => {
    if (closed) {
      throw new Error("The test Pi host has shut down.");
    }
  };
  const emit = async <K extends EventType>(event: Events[K] & { readonly type: K }) => {
    const context = ctx();
    const handlers = [...listeners[event.type]];
    for (const handler of handlers) {
      await handler(event, context);
    }
  };
  const start = async (
    reason: SessionStartEvent["reason"] = "startup",
    previousSessionFile?: string,
  ) => {
    ensureOpen();
    if (hooks.beforeStart !== undefined) {
      await hooks.beforeStart();
    }
    await emit({
      type: "session_start",
      reason,
      ...(previousSessionFile === undefined ? null : { previousSessionFile }),
    });
  };
  const startCall = async (call: Call) => {
    ensureOpen();
    if (startedCalls.has(call.id)) {
      throw new Error(`Tool call ${call.id} already started.`);
    }
    if (call.parent !== undefined && !startedCalls.has(call.parent)) {
      throw new Error(`No open parent tool call ${call.parent}.`);
    }
    startedCalls.set(call.id, call);
    await emit({
      type: "tool_execution_start",
      toolCallId: call.id,
      toolName: call.name,
      args: call.args ?? {},
      ...(call.parent === undefined ? null : { parentToolCallId: call.parent }),
    });
  };
  const endCall = async (call: Call, result: Completion) => {
    const started = startedCalls.get(call.id);
    if (started === undefined || started.name !== call.name || started.parent !== call.parent) {
      throw new Error(`No matching open tool call ${call.id}.`);
    }
    if ([...startedCalls.values()].some(({ parent }) => parent === call.id)) {
      throw new Error(`Tool call ${call.id} still has an open child.`);
    }
    startedCalls.delete(call.id);
    await emit({
      type: "tool_execution_end",
      toolCallId: call.id,
      toolName: call.name,
      ...result,
      ...(call.parent === undefined ? null : { parentToolCallId: call.parent }),
    });
  };
  const call = async (input: Call, result: Completion) => {
    await startCall(input);
    await endCall(input, result);
  };
  const message = async (value: MessageEndEvent["message"]) => {
    ensureOpen();
    await emit({ type: "message_end", message: value });
    return session.appendMessage(value);
  };
  const feedbackTool = () => {
    const tool = definitions.get(TOOL);
    if (tool === undefined) {
      throw new Error("The extension did not register harness_feedback.");
    }
    return tool;
  };
  const validate = (args: ToolCall["arguments"]) => {
    const tool = feedbackTool();
    const parsed: unknown = validateToolArguments(tool, {
      type: "toolCall",
      id: TOOL,
      name: tool.name,
      arguments: args,
    });
    if (parsed === null || typeof parsed !== "object") {
      throw new Error("Pi validated a non-object feedback argument.");
    }
    return parsed;
  };
  const submit = async (params: FeedbackParams, id = "feedback-1") => {
    ensureOpen();
    return feedbackTool().execute(id, params, undefined, undefined, ctx());
  };

  return {
    pi,
    dependencies,
    tools,
    registrations,
    commands,
    renderers,
    notices,
    statuses,
    statusCalls,
    warnings,
    hooks,
    session: () => session,
    setModel: (next: FeedbackContext["model"]) => {
      model = next;
    },
    active: pi.getActiveTools,
    declarations: () =>
      active.filter((name) => {
        const exposure = tools.get(name)?.exposure;
        return exposure === "direct" || exposure === "model-only";
      }),
    pending: () => [...pending],
    registerTool,
    restoreLoadout,
    emit,
    start,
    startCall,
    endCall,
    call,
    message,
    feedbackTool,
    validate,
    submit,
    success: async (name: string, id: string, text = "OK") =>
      call(
        { name, id },
        { result: { content: [{ type: "text", text }] }, isError: false, durationMs: 1 },
      ),
    failure: async (name: string, id: string, text: string) =>
      call(
        { name, id },
        { result: { content: [{ type: "text", text }] }, isError: true, durationMs: 1 },
      ),
    assistant: async (calls: ReadonlyArray<Call>) =>
      message({
        role: "assistant",
        content: calls.map(({ id, name, args }) => ({
          type: "toolCall",
          id,
          name,
          arguments: args ?? {},
        })),
        api: "anthropic-messages",
        provider: "anthropic",
        model: "synthetic",
        timestamp: BASE_TIME,
        stopReason: "toolUse",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      }),
    dispatch: async (params: FeedbackParams, id = "feedback-1") => {
      if (!tools.has(TOOL) || !active.includes(TOOL)) {
        throw new Error("harness_feedback is not active.");
      }
      validate(params);
      const input = { id, name: TOOL, args: params };
      await startCall(input);
      const result = await submit(params, id);
      await endCall(input, { result, isError: result.isError ?? false, durationMs: 1 });
      return result;
    },
    command: async (args = "") => {
      ensureOpen();
      const command = commands.get("feedback");
      if (command === undefined) {
        throw new Error("The extension did not register /feedback.");
      }
      await command.handler(args, ctx());
    },
    startRun: async () => {
      ensureOpen();
      await emit({ type: "before_agent_start" });
    },
    endRun: async () => {
      ensureOpen();
      await emit({ type: "agent_end" });
    },
    shutdown: async () => {
      closed = true;
      await emit({ type: "session_shutdown" });
    },
    switchSession: async (
      next: TestSession,
      reason: "new" | "resume" | "fork" = "resume",
      loadout?: ReadonlyArray<string>,
    ) => {
      ensureOpen();
      const previous = session.file;
      session = next;
      if (loadout !== undefined) {
        restoreLoadout(loadout);
      }
      await start(reason, previous);
    },
    reopen: (next: HostOptions = {}) =>
      createHost(ledger, {
        ...options,
        model,
        loadout: [...active, ...pending],
        session: session.reopen(),
        ...next,
        dependencies: { ...dependencies, ...next.dependencies },
      }),
  };
}
