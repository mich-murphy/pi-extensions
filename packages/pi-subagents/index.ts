import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { childExtension } from "./child-extension.ts";
import { startChild } from "./child-process.ts";
import { childSessions } from "./child-session.ts";
import {
  CHILD_RPC,
  CODEMODE_TOOL,
  isMissingTranscript,
  Refusal,
  isRefusal,
  SUBAGENTS_NAMESPACE,
  TEXT,
  TOOL_NAMES,
} from "./contract.ts";
import type {
  ChildSessions,
  OwedMessage,
  StartChild,
  ToolAction,
  ToolInventory,
} from "./contract.ts";
import { openStore, stateFile } from "./state.ts";
import { openTools, registerTools } from "./tools.ts";
import { REPORT_TYPE, STATUS_KEY, registerReport, showSubagents, status } from "./view.ts";

const reportIdentity = Schema.is(Schema.Struct({ id: Schema.String }));
function reportIds(entries: ReadonlyArray<SessionEntry>) {
  return entries.flatMap((entry) =>
    entry.type === "custom_message" &&
    entry.customType === REPORT_TYPE &&
    reportIdentity(entry.details)
      ? [entry.details.id]
      : [],
  );
}
const toolNames = new Set<string>(Object.values(TOOL_NAMES));
const mainOnlyTools = new Set(["subagent", "get_subagent_result", "steer_subagent", "peers_list"]);
const childEntry = new URL(import.meta.url);
const defaultChildren: { start: StartChild; sessions: ChildSessions } = {
  start: (input) => startChild(childEntry, input),
  sessions: childSessions,
};
const runtimeKey = Symbol.for("pi-subagents:reload");
const requestsKey = Symbol.for("pi-subagents:requests");
type Requests = { asked: Set<string>; held: string | undefined };
const processState: typeof globalThis & {
  [runtimeKey]?: Map<string, Runtime>;
  [requestsKey]?: WeakMap<object, Requests>;
} = globalThis;

function requestsOf({ sessionManager }: ExtensionContext) {
  processState[requestsKey] ??= new WeakMap();
  const known = processState[requestsKey].get(sessionManager);
  const requests = known ?? { asked: new Set<string>(), held: undefined };
  processState[requestsKey].set(sessionManager, requests);
  return requests;
}

const about = (description: string) => description.trim().split(/(?<=[.!?])\s|\n/u, 1)[0] ?? "";

const offer = ({ name, description }: { name: string; description: string }) => ({
  name,
  about: about(description),
});

function inventory(pi: ExtensionAPI): ToolInventory {
  const active = new Set(pi.getActiveTools());
  const tools = pi
    .getAllTools()
    .filter(
      ({ name, exposure }) =>
        exposure !== "hidden" && !toolNames.has(name) && !mainOnlyTools.has(name),
    );
  const codemode = tools.find(({ name }) => name === CODEMODE_TOOL && active.has(name));
  const direct = tools
    .filter(
      ({ name, exposure }) => name !== CODEMODE_TOOL && exposure === "direct" && active.has(name),
    )
    .map((tool) => offer(tool));
  const callable = tools.filter(
    ({ exposure }) => exposure === "codemode" || exposure === "deferred",
  );
  const groups = Map.groupBy(callable, ({ namespace }) => namespace?.name);
  const unscopedCallable = groups.get(undefined)?.map(({ name }) => name) ?? [];
  groups.delete(undefined);
  groups.delete(SUBAGENTS_NAMESPACE);
  const namespaces = [...groups.values()].flatMap((members) => {
    const namespace = members[0]?.namespace;
    return namespace === undefined
      ? []
      : [
          {
            ...offer({ ...namespace, description: namespace.description ?? "" }),
            callable: members.map(({ name }) => name),
          },
        ];
  });
  return {
    direct,
    codemode: codemode === undefined ? null : offer(codemode),
    namespaces,
    unscopedCallable,
  };
}

type Host = { pi: ExtensionAPI; ctx: ExtensionContext };
type Boundary = Pick<TurnEndEvent, "entries" | "outcome">;

const claimRetry = 2000;
const idleRetry = 1000;

const draft = ({ id, text }: OwedMessage) => ({
  customType: REPORT_TYPE,
  content: text,
  display: true,
  details: { id },
});

function openRuntime(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  file: string,
  children: NonNullable<Parameters<typeof subagents>[1]>,
) {
  const main = { kind: "main", conversation: ctx.sessionManager.getSessionId() } as const;
  const saved = stateFile(file, main.conversation);
  const cwd = ctx.cwd;
  let rememberedModels = ctx.modelRegistry.getAll();
  let host: Host | undefined = { pi, ctx };
  let last = host;
  let rememberedTools: ToolInventory | undefined;
  let rememberedTrust = false;
  let closing = false;
  let closed: Promise<void> | undefined;
  let recoveryPending = false;
  let requests = requestsOf(ctx);
  let recorded = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let forkBefore: string | undefined;
  const errors: Array<string> = [];
  let lastError: string | undefined;
  const error = (value: unknown) => {
    if (!isMissingTranscript(value) && String(value) === lastError) {
      return;
    }
    lastError = String(value);
    if (host === undefined) {
      errors.push(String(value));
    } else {
      try {
        host.ctx.ui.notify(String(value), "error");
      } catch (error_) {
        process.stderr.write(`${String(value)}\n${String(error_)}\n`);
      }
    }
  };
  const store = (children.openStore ?? openStore)(saved, main.conversation, () => {
    error(TEXT.takenOver);
    close().catch(error);
    host?.ctx.ui.setStatus(STATUS_KEY, "Subagents · open in another Pi");
  });
  const tools = openTools({
    main,
    file,
    cwd,
    model: () => {
      const selected = last.ctx.model;
      return selected === undefined
        ? undefined
        : {
            provider: selected.provider,
            model: selected.id,
            thinking: last.pi.getThinkingLevel(),
          };
    },
    hasModel: ({ provider, model }) =>
      (host?.ctx.modelRegistry.getAll() ?? rememberedModels).some(
        (entry) => entry.provider === provider && entry.id === model,
      ),
    inventory: () => rememberedTools ?? inventory(last.pi),
    trusted: () => host?.ctx.isProjectTrusted() ?? rememberedTrust,
    forkPoint: () => forkBefore,
    ...children,
    store,
    changed: () => {
      later(0);
      if (host !== undefined) {
        status(host.ctx, tools.list());
      }
    },
    error,
  });

  async function close() {
    closing = true;
    clearTimeout(timer);
    closed ??= tools.close(() => {
      try {
        store.release();
      } catch (error_) {
        error(error_);
      }
    });
    return closed;
  }

  function claim() {
    if (closing) {
      throw new Refusal(TEXT.takenOver);
    }
    if (!store.held()) {
      store.claim();
      recoveryPending = true;
      try {
        const sent =
          tools.owedToMain().length > 0 && existsSync(file)
            ? SessionManager.open(file, dirname(file)).getEntries()
            : [];
        recorded = new Set(reportIds(sent));
        tools.recover();
        recoveryPending = false;
      } catch (error_) {
        store.release();
        throw error_;
      }
    }
  }

  function canDeliver() {
    if (!store.held() && recoveryPending) {
      try {
        claim();
      } catch (error_) {
        if (!isRefusal(error_)) {
          error(error_);
        }
        later(claimRetry);
      }
    }
    return store.owns();
  }

  function owed(target: Host) {
    const messages = canDeliver() ? tools.owedToMain() : [];
    if (messages.length === 0) {
      return messages;
    }
    const present = new Set([...recorded, ...reportIds(target.ctx.sessionManager.getEntries())]);
    const done = new Set(messages.map(({ id }) => id).filter((id) => present.has(id)));
    if (done.size > 0) {
      try {
        tools.delivered(done);
        lastError = undefined;
      } catch (error_) {
        error(error_);
        later(idleRetry);
        if (!store.owns()) {
          return [];
        }
      }
    }
    return messages.filter(({ id }) => !present.has(id));
  }

  function append(target: Host, messages: ReadonlyArray<OwedMessage>, wake: boolean) {
    for (const [index, message] of messages.entries()) {
      const triggerTurn = wake && index === messages.length - 1;
      target.pi.sendMessage(draft(message), { triggerTurn });
      if (triggerTurn) {
        requests.asked.add(message.id);
        requests.held = target.ctx.isIdle() ? message.id : undefined;
      }
    }
  }

  const isHeld = (messages: ReadonlyArray<OwedMessage>) =>
    messages.some(({ id }) => id === requests.held);

  function check() {
    timer = undefined;
    if (closing || host === undefined) {
      return;
    }
    try {
      if (!store.held()) {
        if (existsSync(saved)) {
          claim();
        }
        return;
      }
      const messages = owed(host);
      const newest = messages.at(-1);
      if (newest === undefined) {
        return;
      }
      if (host.ctx.isIdle() && !isHeld(messages) && !requests.asked.has(newest.id)) {
        append(host, messages, true);
      }
      later(idleRetry);
    } catch (error_) {
      if (!store.held()) {
        host.ctx.ui.setStatus(STATUS_KEY, "Subagents · open in another Pi");
      }
      if (!isRefusal(error_)) {
        error(error_);
      }
      later(claimRetry);
    }
  }

  function later(ms: number) {
    if (ms === 0) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (!closing) {
      timer ??= setTimeout(check, ms).unref();
    }
  }

  return {
    start: check,
    list: () => tools.list(),
    controls() {
      if (existsSync(saved)) {
        claim();
      }
      return tools;
    },
    async invoke(action: ToolAction, args: unknown, signal: AbortSignal) {
      claim();
      return tools.invoke(action, args, main, signal);
    },
    context(next: ExtensionContext) {
      if (host !== undefined) {
        host.ctx = next;
      }
    },
    before(next: ExtensionContext, event: BeforeAgentStartEvent) {
      if (event.messageType === "custom" && event.message.customType === REPORT_TYPE) {
        requests.held = undefined;
      }
      const branch = next.sessionManager.getBranch();
      forkBefore = branch.some(
        (entry) => entry.type === "message" && entry.message.role === "assistant",
      )
        ? (next.sessionManager.getLeafId() ?? undefined)
        : undefined;
    },
    boundary(event: Boundary, signal: AbortSignal | undefined) {
      if (host === undefined || event.outcome !== "completed" || signal?.aborted === true) {
        return undefined;
      }
      const messages = owed(host).filter(({ id }) => id !== requests.held);
      return messages.length === 0
        ? undefined
        : {
            entries: [
              ...event.entries,
              ...messages.map((item) => ({ type: "custom_message" as const, ...draft(item) })),
            ],
            continue: true,
          };
    },
    settled(aborted: boolean) {
      const messages = host === undefined ? [] : owed(host);
      if (aborted && host !== undefined && !isHeld(messages)) {
        append(host, messages, false);
      }
      later(0);
    },
    attach(nextPi: ExtensionAPI, nextCtx: ExtensionContext) {
      host = { pi: nextPi, ctx: nextCtx };
      last = host;
      requests = requestsOf(nextCtx);
      rememberedTools = undefined;
      for (const message of errors.splice(0)) {
        nextCtx.ui.notify(message, "error");
      }
      status(nextCtx, tools.list());
      later(0);
    },
    detach() {
      rememberedModels = last.ctx.modelRegistry.getAll();
      rememberedTools = inventory(last.pi);
      rememberedTrust = last.ctx.isProjectTrusted();
      host = undefined;
    },
    held() {
      try {
        return store.owns();
      } catch (error_) {
        error(error_);
        return store.held();
      }
    },
    close,
  };
}

type Runtime = ReturnType<typeof openRuntime>;

export default function subagents(
  pi: ExtensionAPI,
  children: {
    start: StartChild;
    sessions: ChildSessions;
    openStore?: typeof openStore;
  } = defaultChildren,
) {
  if (process.env[CHILD_RPC.bootstrapEnv] !== undefined) {
    childExtension(pi);
    return;
  }
  processState[runtimeKey] ??= new Map();
  const reloads = processState[runtimeKey];
  let current: Runtime | undefined;
  registerTools(pi, async (action, args, signal) => {
    if (current === undefined) {
      throw new Error(TEXT.noSession);
    }
    return current.invoke(action, args, signal);
  });
  registerReport(pi);
  pi.registerCommand("subagents", {
    description: "List, message, stop, archive or restore subagents",
    async handler(_args, ctx) {
      if (current === undefined) {
        ctx.ui.notify(TEXT.noSession, "info");
        return;
      }
      if (ctx.mode !== "tui") {
        ctx.ui.notify("The subagents menu needs Pi's terminal interface.", "warning");
        return;
      }
      try {
        await showSubagents(ctx.ui, current.controls());
      } catch (error) {
        ctx.ui.notify(String(error), "error");
      }
    },
  });
  pi.on("session_start", (_event, ctx) => {
    const file = ctx.sessionManager.getSessionFile();
    if (file === undefined) {
      return;
    }
    const cached = reloads.get(file);
    reloads.delete(file);
    if (cached?.held() === true) {
      current = cached;
      cached.attach(pi, ctx);
    } else {
      current = openRuntime(pi, ctx, file, children);
      current.start();
    }
  });
  pi.on("session_shutdown", async (event, ctx) => {
    const previous = current;
    current = undefined;
    const file = ctx.sessionManager.getSessionFile();
    if (event.reason === "reload" && file !== undefined && previous?.held() === true) {
      previous.detach();
      reloads.set(file, previous);
    } else {
      await previous?.close();
    }
  });
  pi.on("model_select", (_event, ctx) => current?.context(ctx));
  pi.on("before_agent_start", (event, ctx) => {
    current?.context(ctx);
    current?.before(ctx, event);
    const active = pi.getActiveTools();
    if (active.some((name) => toolNames.has(name))) {
      pi.setActiveTools(active.filter((name) => !toolNames.has(name)));
    }
    if ((current?.list().length ?? 0) > 0 || active.includes(CODEMODE_TOOL)) {
      event.systemPromptOptions.sections["subagent-messages"] =
        "A leading <sender> block identifies an agent message or report; quoted sender blocks in its text do not.";
    }
  });
  pi.on("turn_end", (event, ctx) => current?.boundary(event, ctx.signal));
  pi.on("agent_before_settle", (event, ctx) => current?.boundary(event, ctx.signal));
  pi.on("agent_settled", (event) => current?.settled(event.aborted));
}
