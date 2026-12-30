import { setImmediate } from "node:timers/promises";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader,
  ExtensionRunner,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
  ExtensionContext,
  ExtensionUIContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { Type } from "typebox";
import { RUNNING_SUBAGENTS_CHANNEL } from "../../../shared/running-subagents.ts";
import type { RunOutcome } from "../../contract.ts";
import { SUBAGENTS_NAMESPACE, TOOL_NAMES } from "../../contract.ts";
import subagents from "../../index.ts";

export const cwd = new URL(".", import.meta.url).pathname;
export const choice = { provider: "fixture", model: "one", thinking: "off" } as const;
export const second = { ...choice, model: "two", thinking: "high" } as const;
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const model: Model<Api> = {
  provider: choice.provider,
  id: choice.model,
  name: "One",
  api: "fixture-api",
  baseUrl: "offline://fixture",
  reasoning: true,
  input: ["text"],
  cost,
  contextWindow: 40_000,
  maxTokens: 8192,
};
const alternative = { ...model, id: second.model };
const offer = (name: string) => ({
  name,
  description: `${name} help. Extra.`,
  exposure: "direct" as const,
  parameters: Type.Object({}),
  sourceInfo: {
    path: "/fixture",
    source: "local" as const,
    scope: "temporary" as const,
    origin: "top-level" as const,
  },
});
const inventory = [
  offer("read"),
  offer("codemode"),
  offer("subagent"),
  offer("get_subagent_result"),
  offer("steer_subagent"),
  offer("peers_list"),
  { ...offer("scriptless"), exposure: "codemode" as const },
  {
    ...offer("mcp__demo__part"),
    exposure: "codemode" as const,
    namespace: { name: "mcp__demo", description: "Demo namespace." },
  },
];

export type State = {
  entries: Array<SessionEntry>;
  file: string | undefined;
  owner: string;
  idle: boolean;
  autoDeliver: boolean;
  leaf: string | null;
  reloading?: SessionManager | undefined;
  withoutFirstModel?: boolean;
};

export function state(owner: string): State {
  return {
    entries: [],
    file: `/parent/${owner}.jsonl`,
    owner,
    idle: true,
    autoDeliver: true,
    leaf: null,
  };
}

const messageSchema = Schema.Struct({
  customType: Schema.String,
  display: Schema.Boolean,
  content: Schema.String,
  details: Schema.Struct({ id: Schema.String }),
});
export type Message = typeof messageSchema.Type;
export type Draft<T extends SessionEntry["type"]> = Omit<
  Extract<SessionEntry, { type: T }>,
  "id" | "timestamp" | "parentId"
>;
export type DraftEntry = Draft<"custom"> | Draft<"custom_message"> | Draft<"message">;
const decodeMessage = Schema.decodeUnknownSync(messageSchema);
const catalog = await ModelRuntime.create({
  authPath: "/dev/null",
  modelsPath: null,
  refreshOnCreate: false,
  allowModelNetwork: false,
});

export async function host(
  s: State,
  children: NonNullable<Parameters<typeof subagents>[1]>,
  options: Partial<ExtensionUIContext> = {},
  mode: ExtensionContext["mode"] = "tui",
) {
  const reports: Array<{ message: Message; triggerTurn: boolean }> = [];
  const statuses: Array<string | undefined> = [];
  const notifications: Array<string> = [];
  const running: Array<unknown> = [];
  const queued: Array<Message> = [];
  const prompts: Array<{ content: string; model: string }> = [];
  let active = ["codemode", "read", "subagent", "get_subagent_result", "steer_subagent"];
  let current = model;
  let thinking: "off" | "high" = choice.thinking;
  const append = (entry: DraftEntry) => {
    const id = `entry-${s.entries.length + 1}`;
    s.entries.push({ id, timestamp: "2026-12-28T00:00:00Z", parentId: s.leaf, ...entry });
    s.leaf = id;
  };
  const persist = (message: Message) => {
    append({ type: "custom_message", ...message });
  };
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager: SettingsManager.inMemory(),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      (pi) => {
        pi.events.on(RUNNING_SUBAGENTS_CHANNEL, (notice) => {
          running.push(notice);
        });
        subagents(pi, children);
      },
    ],
  });
  await loader.reload();
  const { runtime, extensions } = loader.getExtensions();
  const [extension] = extensions;
  if (extension === undefined) {
    throw new Error("Fixture extension failed to register");
  }
  const manager = s.reloading ?? SessionManager.inMemory(cwd);
  s.reloading = undefined;
  manager.getEntries = () => s.entries;
  manager.getBranch = () => s.entries;
  manager.getSessionFile = () => s.file;
  manager.getSessionId = () => s.owner;
  manager.getLeafId = () => s.leaf;
  const modelsHere = new ModelRegistry(catalog);
  modelsHere.getAll = () => (s.withoutFirstModel === true ? [alternative] : [model, alternative]);
  const runner = new ExtensionRunner(extensions, runtime, cwd, manager, modelsHere);
  runner.bindCore(
    {
      ...runtime,
      getThinkingLevel: () => thinking,
      getActiveTools: () => active,
      setActiveTools: (names) => {
        active = names;
      },
      getAllTools: () => inventory,
      appendEntry: (customType, data) => {
        append({ type: "custom", customType, data });
      },
      sendMessage(raw, deliveryOptions) {
        const message = decodeMessage(raw);
        const triggerTurn = deliveryOptions?.triggerTurn === true;
        reports.push({ message, triggerTurn });
        if (triggerTurn && !s.idle) {
          queued.push(message);
        } else if (s.autoDeliver) {
          persist(message);
          if (triggerTurn) {
            s.idle = false;
            prompts.push({ content: message.content, model: current.id });
          }
        }
      },
    },
    {
      getModel: () => current,
      getScopedModels: () => [],
      isIdle: () => s.idle,
      isProjectTrusted: () => true,
      getSignal: () => undefined,
      abort: () => undefined,
      hasPendingMessages: () => queued.length > 0,
      shutdown: () => undefined,
      getContextUsage: () => undefined,
      compact: () => undefined,
      getSystemPrompt: () => "base",
    },
  );
  runner.setUIContext(
    {
      ...runner.getUIContext(),
      setStatus: (_key, status) => {
        statuses.push(status);
      },
      notify: (notice) => {
        notifications.push(notice);
      },
      ...options,
    },
    mode,
  );
  let invalidated = false;
  const emit = async (type: string, data: object = {}): Promise<void> => {
    if (invalidated) {
      return;
    }
    await Promise.all(
      (extension.handlers.get(type) ?? []).map(async (handler) =>
        handler({ type, ...data }, runner.createContext()),
      ),
    );
    if (type === "session_shutdown" && "reason" in data && data.reason === "reload") {
      runner.invalidate();
      invalidated = true;
      s.reloading = manager;
    }
  };
  return {
    tools: extension.tools,
    reports,
    prompts,
    statuses,
    running,
    notifications,
    queued,
    persist,
    append,
    commands: extension.commands,
    renderers: extension.messageRenderers,
    emit,
    activate: (...names: Array<string>) => {
      active = names;
    },
    active: () => active,
    changeModel() {
      current = alternative;
      thinking = second.thinking;
    },
    async settle(aborted: boolean) {
      s.idle = true;
      if (!aborted) {
        const result = await runner.emitBoundary(
          { type: "agent_before_settle", outcome: "completed" },
          () => ({
            contextEntries: [],
            contextMessages: [],
            llmMessages: [],
            pendingMessages: [],
            canContinue: true,
          }),
        );
        for (const entry of result.entries.filter(({ type }) => type === "custom_message")) {
          const { type: _type, ...message } = entry;
          persist(decodeMessage(message));
        }
        for (const message of queued) {
          persist(message);
        }
      }
      queued.splice(0);
      await emit("agent_settled", { aborted });
    },
    async call(
      action: keyof typeof TOOL_NAMES,
      args: object,
      signal = new AbortController().signal,
    ) {
      const tool = extension.tools.get(TOOL_NAMES[action]);
      if (tool === undefined) {
        throw new Error(`Missing ${SUBAGENTS_NAMESPACE} tool ${action}`);
      }
      const result = await tool.definition.execute(
        "codemode/1",
        args,
        signal,
        undefined,
        runner.createToolContext("codemode/1", signal),
      );
      return Schema.decodeUnknownSync(Schema.JsonObject)(result.structuredContent);
    },
    renderReport(message: Message, width: number) {
      const render = extension.messageRenderers.get(message.customType);
      return (
        render?.(
          { ...message, role: "custom", timestamp: 0 },
          { expanded: true, outputPad: 0, keyText: () => "", keyHint: () => "" },
          runner.getUIContext().theme,
        )?.render(width) ?? []
      );
    },
    async command(name = "subagents", args = "") {
      await extension.commands.get(name)?.handler(args, runner.createCommandContext());
    },
  };
}

export function conversationEntry(role: "assistant" | "user"): Draft<"message"> {
  const message =
    role === "user"
      ? ({ role, content: "question", timestamp: 0 } as const)
      : {
          role,
          content: [{ type: "text" as const, text: "answer" }],
          timestamp: 0,
          stopReason: "stop" as const,
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
        };
  return { type: "message", message };
}

export const turn = async () => setImmediate();
export const answered = (text: string): RunOutcome => ({ state: "answered", text });

export const reportBodies = (s: State) =>
  s.entries.flatMap((entry) =>
    entry.type === "custom_message" && typeof entry.content === "string" ? [entry.content] : [],
  );
