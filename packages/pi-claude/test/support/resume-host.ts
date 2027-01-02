import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { testTui } from "../../../../test-support/pi-tui";
import { registerClaudeResume } from "../../resume";
import type {
  ResumeContext,
  ResumeDependencies,
  ResumeEvents,
  ResumeHandlers,
  ResumeRegistration,
} from "../../resume";
import { sonnet } from "../fixtures";

export function entry(
  message: Extract<AgentMessage, { role: "assistant" | "user" }>,
  id = "a1",
): ProjectedSessionEntry {
  return {
    sourceEntry: { type: "message", id, parentId: null, timestamp: "", message },
    messages: [message],
  };
}

export function failure(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    api: sonnet.api,
    provider: sonnet.provider,
    model: sonnet.id,
    content: [{ type: "text", text: "FAILED_ATTEMPT_SENTINEL" }],
    timestamp: 0,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage: "Synthetic subscription failure.",
    ...overrides,
  };
}

export function fakePi(
  mode: ResumeContext["mode"] = "tui",
  sessionManager = SessionManager.inMemory(),
) {
  const hooks: Partial<ResumeHandlers> = {};
  const renderers = new Map<string, Parameters<ResumeRegistration["registerMessageRenderer"]>[1]>();
  const widgets = new Map<string, Parameters<ResumeContext["ui"]["setWidget"]>[1]>();
  const notifications: Array<{ text: string; level: string | undefined }> = [];
  const sent: Array<{
    message: Parameters<ResumeRegistration["sendMessage"]>[0];
    options: Parameters<ResumeRegistration["sendMessage"]>[1];
    at: number;
  }> = [];
  const appended: Array<{ customType: string; data: unknown }> = [];
  const stderr: Array<string> = [];
  const timers = new Map<() => void, number>();
  let elapsed = 0;
  let offset = 0;
  let idle = true;
  let queued = false;
  const deps: ResumeDependencies = {
    now: () => elapsed + offset,
    after: (delay, fire) => {
      timers.set(fire, elapsed + Math.ceil(delay));
      return () => void timers.delete(fire);
    },
    random: () => 0,
    formatTime: (epochMs) => `@${String(epochMs)}`,
    writeStderr: (line) => void stderr.push(line),
  };
  const pi: ResumeRegistration = {
    on<K extends keyof ResumeEvents>(name: K, handler: ResumeHandlers[K]) {
      hooks[name] = handler;
    },
    sendMessage: (message, options) => void sent.push({ message, options, at: deps.now() }),
    appendEntry: (customType, data) => {
      sessionManager.appendCustomEntry(customType, data);
      appended.push({ customType, data });
    },
    registerMessageRenderer: (name, renderer) => void renderers.set(name, renderer),
  };
  const ctx: ResumeContext = {
    mode,
    sessionManager,
    isIdle: () => idle,
    hasPendingMessages: () => queued,
    ui: {
      notify: (text, level) => void notifications.push({ text, level }),
      setWidget: (name, content) => {
        if (content === undefined) {
          widgets.delete(name);
        } else {
          widgets.set(name, content);
        }
      },
    },
  };

  return {
    pi,
    ctx,
    deps,
    sent,
    appended,
    stderr,
    widgets,
    renderers,
    notifications,
    fire<K extends keyof ResumeEvents>(name: K, event: ResumeEvents[K]) {
      const handler = hooks[name];
      if (handler === undefined) {
        throw new Error(`test setup: no ${name} hook`);
      }
      return handler(event, ctx);
    },
    advanceTo(time: number) {
      for (;;) {
        const next = [...timers.entries()]
          .filter(([, at]) => at <= time)
          .toSorted((a, b) => a[1] - b[1])[0];
        if (next === undefined) {
          break;
        }
        const [fire, at] = next;
        elapsed = at;
        timers.delete(fire);
        fire();
      }
      elapsed = time;
    },
    timerCount: () => timers.size,
    jumpWallBy(delta: number) {
      offset += delta;
    },
    setIdle(value: boolean) {
      idle = value;
    },
    setQueued(value: boolean) {
      queued = value;
    },
    widgetText() {
      const widget = widgets.get("claude-resume");
      return widget?.(testTui(), { fg: (color, text) => `<${color}>${text}</${color}>` })
        .render(160)
        .join("\n")
        .trim();
    },
  };
}

export const originalTask = { role: "user", content: "keep this task", timestamp: 0 } as const;
const userStart = { messageType: "user" } as const;

export function resumeScenario(host = fakePi(), random = 0, register = registerClaudeResume) {
  const submissions: Array<{ timers: number; widget: string | undefined }> = [];
  const resume = register(
    {
      ...host.pi,
      sendMessage: (message, options) => {
        submissions.push({ timers: host.timerCount(), widget: host.widgetText() });
        host.pi.sendMessage(message, options);
      },
    },
    { ...host.deps, random: () => random },
  );
  function turn() {
    host.fire("turn_start", { type: "turn_start" });
    return resume.beginInvocation(sonnet);
  }
  function start(startEvent: ResumeEvents["before_agent_start"] = userStart) {
    host.fire("before_agent_start", startEvent);
    host.fire("agent_start", { type: "agent_start" });
    return turn();
  }
  function beforeSettle(
    failed = failure(),
    overrides: Partial<ResumeEvents["agent_before_settle"]> = {},
  ) {
    host.fire("turn_end", { type: "turn_end" });
    return host.fire("agent_before_settle", {
      type: "agent_before_settle",
      outcome: "error",
      continue: false,
      entries: [],
      context: {
        contextEntries: [entry(originalTask, "user"), entry(failed)],
        contextMessages: [originalTask, failed],
        llmMessages: [originalTask, failed],
        pendingMessages: [],
        canContinue: false,
      },
      ...overrides,
    });
  }
  function settled(aborted = false) {
    host.fire("agent_settled", { type: "agent_settled", aborted });
  }
  function fail(resetsAt = 60_000, startEvent?: ResumeEvents["before_agent_start"]) {
    const failed = failure();
    start(startEvent)(resetsAt, failed);
    const result = beforeSettle(failed);
    settled();
    return result;
  }
  return { ...host, resume, submissions, start, turn, beforeSettle, settled, fail };
}
