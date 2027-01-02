import process from "node:process";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type {
  AgentBeforeSettleEvent,
  AgentSettledEvent,
  BeforeAgentStartEvent,
  BoundaryResult,
  ContextEvent,
  ContextEventResult,
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
  InputEventResult,
  MessageRenderOptions,
  MessageRenderer,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";
import type { Types } from "effect";
import { formatIsoOffset, makeZoned } from "effect/DateTime";
import { isSome } from "effect/Option";
import { readSessionSetting, saveSessionSetting } from "../shared/session-setting.ts";
import type { SettingSession } from "../shared/session-setting.ts";
import { ceilMinute, formatLocalTime } from "./usage-limit";

const MARKER = "claude-resume";
const SETTING = "pi-claude-resume-toggle";
const LEGACY_SETTING = "pi-retry-toggle";
const markerTypes = new Set([MARKER, "retry", "auto-resume"]);
const MINUTE = 60_000;
const MAX_WAIT = 24 * 60 * MINUTE;
const CLOCK_SKEW = 2 * MINUTE;

export type ResumeCommandContext = {
  readonly sessionManager: SettingSession;
  readonly ui: Pick<ExtensionContext["ui"], "notify">;
};

export type ResumeContext = ResumeCommandContext &
  Pick<ExtensionContext, "mode" | "isIdle" | "hasPendingMessages"> & {
    readonly ui: {
      readonly setWidget: (
        key: string,
        widget: ((tui: TUI, theme: Pick<Theme, "fg">) => Component) | undefined,
      ) => void;
    };
  };

export type ResumeEvents = {
  readonly before_agent_start:
    | Pick<Extract<BeforeAgentStartEvent, { messageType: "user" }>, "messageType">
    | { readonly messageType: "custom"; readonly message: { readonly customType: string } };
  readonly agent_start: { readonly type: "agent_start" };
  readonly turn_start: { readonly type: "turn_start" };
  readonly turn_end: { readonly type: "turn_end" };
  readonly agent_before_settle: Pick<
    AgentBeforeSettleEvent,
    "type" | "outcome" | "context" | "entries" | "continue"
  >;
  readonly agent_settled: AgentSettledEvent;
  readonly model_select: {
    readonly model: Pick<Model<Api>, "provider" | "api" | "id">;
    readonly previousModel?: ResumeEvents["model_select"]["model"] | undefined;
  };
  readonly input: Pick<InputEvent, "type" | "source">;
  readonly context: Pick<ContextEvent, "messages"> & { readonly type?: "context" };
  readonly session_tree: { readonly type: "session_tree" };
  readonly session_shutdown: { readonly type: "session_shutdown" };
};

export type ResumeHandlers = {
  [K in keyof ResumeEvents]: (
    event: ResumeEvents[K],
    ctx: ResumeContext,
  ) => K extends "agent_before_settle"
    ? BoundaryResult | undefined
    : K extends "input"
      ? InputEventResult
      : K extends "context"
        ? ContextEventResult | undefined
        : undefined;
};

export type ResumeRegistration = Pick<ExtensionAPI, "appendEntry" | "sendMessage"> & {
  readonly on: Types.UnionToIntersection<
    {
      [K in keyof ResumeHandlers]: (name: K, handler: ResumeHandlers[K]) => void;
    }[keyof ResumeHandlers]
  >;
  readonly registerMessageRenderer: (
    customType: string,
    renderer: (
      message: Pick<Parameters<MessageRenderer>[0], "content">,
      options: MessageRenderOptions,
      theme: Pick<Theme, "fg">,
    ) => Component,
  ) => void;
};

export type ResumeDependencies = {
  readonly now: () => number;
  readonly after: (delayMs: number, fire: () => void) => () => void;
  readonly random: () => number;
  readonly formatTime: (epochMs: number) => string;
  readonly writeStderr: (line: string) => void;
};

const defaults: ResumeDependencies = {
  now: () => Date.now(),
  after: (delay, fire) => {
    const timer = setTimeout(fire, Math.ceil(delay));
    return () => {
      clearTimeout(timer);
    };
  },
  random: () => Math.random(),
  formatTime: formatLocalTime,
  writeStderr: (line) => process.stderr.write(`${line}\n`),
};

export type PublishReset = (resetsAt: number, failed: AssistantMessage) => void;

export type ClaudeResume = {
  readonly beginInvocation: (model: ResumeEvents["model_select"]["model"]) => PublishReset;
  readonly command: (action: "" | "on" | "off", ctx: ResumeCommandContext) => void;
};

type Identity = ResumeEvents["model_select"]["model"];

type Invocation = {
  readonly model: Identity;
  notice?: { readonly resetsAt: number; readonly failed: AssistantMessage };
};

type Wait = {
  readonly ctx: ResumeContext;
  readonly model: Identity;
  readonly resetMinute: number;
  readonly dueAt: number;
  stop: () => void;
  settled: boolean;
};

function sameModel(left: Identity, right: Identity): boolean {
  return left.provider === right.provider && left.api === right.api && left.id === right.id;
}

function matchesFailure(model: Identity, failed: AssistantMessage): boolean {
  return (
    failed.stopReason === "error" &&
    sameModel(model, { provider: failed.provider, api: failed.api, id: failed.model })
  );
}

function reportOnly(ctx: ResumeContext): boolean {
  return ctx.mode === "print" || ctx.mode === "json";
}

function reportReset(
  pi: ResumeRegistration,
  ctx: ResumeContext,
  resetsAt: number,
  writeStderr: ResumeDependencies["writeStderr"],
): void {
  if (ctx.mode === "json") {
    pi.appendEntry(MARKER, { resetsAt });
  } else {
    const local = makeZoned(resetsAt);
    const time = isSome(local) ? formatIsoOffset(local.value) : new Date(resetsAt).toISOString();
    writeStderr(`Usage limit resets at ${time}`);
  }
}

export function registerClaudeResume(
  pi: ResumeRegistration,
  deps: ResumeDependencies = defaults,
): ClaudeResume {
  const { now, after, random, formatTime, writeStderr } = deps;
  let inTurn = false;
  let closed = false;
  let resumed = false;
  let invocation: Invocation | undefined;
  let wait: Wait | undefined;
  let preference: { readonly sessionId: string; readonly enabled: boolean } | undefined;

  const enabled = (session: SettingSession): boolean =>
    (preference?.sessionId === session.getSessionId() ? preference.enabled : undefined) ??
    readSessionSetting(session, SETTING) ??
    readSessionSetting(session, LEGACY_SETTING) ??
    true;

  const cancel = (): void => {
    if (wait !== undefined) {
      const { ctx, stop } = wait;
      wait = undefined;
      stop();
      ctx.ui.setWidget(MARKER, undefined);
    }
  };

  const discard = (): undefined => {
    inTurn = false;
    invocation = undefined;
    cancel();
    return undefined;
  };

  const arm = (pending: Wait, delay: number): void => {
    pending.stop();
    const stop = after(delay, () => {
      if (wait !== pending || pending.stop !== stop) {
        return;
      }

      const remaining = pending.dueAt - now();
      const { ctx } = pending;
      if (pending.settled && remaining <= 0 && ctx.isIdle() && !ctx.hasPendingMessages()) {
        cancel();
        pi.sendMessage(
          {
            customType: MARKER,
            content: `Resumed after the usage limit reset at ${formatTime(pending.resetMinute)}`,
            display: true,
          },
          { triggerTurn: true },
        );
      } else {
        arm(pending, pending.settled && remaining > 0 ? Math.min(MINUTE, remaining) : MINUTE);
      }
    });
    pending.stop = stop;
  };

  const startWait = (
    resetsAt: number,
    model: Identity,
    current: number,
    ctx: ResumeContext,
  ): void => {
    cancel();
    const resetMinute = ceilMinute(resetsAt);
    const target = resetsAt > current ? resetMinute : current + MINUTE;
    const time = formatTime(target);
    const pending: Wait = {
      ctx,
      model,
      resetMinute,
      dueAt: target + random() * MINUTE,
      stop: () => undefined,
      settled: false,
    };
    ctx.ui.notify(
      `Usage limit reached. Resume planned for ${time}; \`/claude resume off\` cancels.`,
      "warning",
    );
    ctx.ui.setWidget(
      MARKER,
      (_tui, theme) =>
        new Text(
          `${theme.fg("warning", "⏸ ")}${theme.fg("muted", `Usage limit reached · target ${time} · `)}${theme.fg("dim", "/claude resume off to cancel")}`,
          1,
          0,
        ),
    );
    wait = pending;
    arm(pending, MINUTE);
  };

  for (const type of markerTypes) {
    pi.registerMessageRenderer(
      type,
      (message, _options, theme) =>
        new Text(
          theme.fg("dim", `↻ ${typeof message.content === "string" ? message.content : ""}`),
          1,
          0,
        ),
    );
  }

  pi.on("before_agent_start", (event) => {
    discard();
    resumed = event.messageType === "custom" && event.message.customType === MARKER;
  });
  pi.on("agent_start", discard);
  pi.on("turn_start", () => {
    inTurn = !closed;
    invocation = undefined;
  });
  pi.on("turn_end", () => {
    inTurn = false;
  });
  pi.on("model_select", ({ model, previousModel }) => {
    const expected = wait?.model ?? invocation?.model ?? previousModel;
    if (expected !== undefined && !sameModel(expected, model)) {
      discard();
    }
  });
  pi.on("session_tree", discard);

  pi.on("agent_before_settle", (event, ctx) => {
    const currentInvocation = invocation;
    invocation = undefined;
    inTurn = false;
    if (event.outcome !== "error" || currentInvocation?.notice === undefined) {
      return undefined;
    }

    const {
      model,
      notice: { resetsAt, failed },
    } = currentInvocation;
    const tail = event.context.contextEntries.findLast(
      ({ sourceEntry }) => sourceEntry.type === "message" || sourceEntry.type === "custom_message",
    );
    if (
      tail?.sourceEntry.type !== "message" ||
      tail.sourceEntry.message !== failed ||
      !matchesFailure(model, failed)
    ) {
      return undefined;
    }

    if (reportOnly(ctx)) {
      reportReset(pi, ctx, resetsAt, writeStderr);
      return undefined;
    }

    const current = now();
    const delay = resetsAt - current;
    if (
      resumed ||
      !enabled(ctx.sessionManager) ||
      tail.messages.length === 0 ||
      event.continue ||
      event.context.pendingMessages.length !== 0 ||
      delay < -CLOCK_SKEW ||
      delay > MAX_WAIT
    ) {
      return undefined;
    }

    startWait(resetsAt, model, current, ctx);
    return {
      entries: [
        ...event.entries,
        { type: "context_edit", targetId: tail.sourceEntry.id, replacement: null },
      ],
    };
  });

  pi.on("agent_settled", (event) => {
    invocation = undefined;
    inTurn = false;
    if (event.aborted) {
      cancel();
    } else if (wait !== undefined) {
      wait.settled = true;
      const remaining = wait.dueAt - now();
      if (remaining > 0 && remaining < MINUTE) {
        arm(wait, remaining);
      }
    }
  });
  pi.on("input", (event, ctx) => {
    if (event.source !== "extension") {
      const waiting = wait !== undefined;
      discard();
      if (waiting) {
        ctx.ui.notify("Resume cancelled: your new prompt takes over.", "info");
      }
    }
    return { action: "continue" };
  });
  pi.on("context", (event) => {
    const messages = event.messages.filter(
      (message) => message.role !== "custom" || !markerTypes.has(message.customType),
    );
    return messages.length === event.messages.length ? undefined : { messages };
  });
  pi.on("session_shutdown", () => {
    closed = true;
    discard();
  });

  return {
    beginInvocation: ({ provider, api, id }) => {
      const current: Invocation = { model: { provider, api, id } };
      if (inTurn) {
        invocation = current;
      }
      return (resetsAt, failed) => {
        if (
          inTurn &&
          invocation === current &&
          current.notice === undefined &&
          matchesFailure(current.model, failed) &&
          typeof resetsAt === "number" &&
          Number.isFinite(new Date(resetsAt).getTime())
        ) {
          current.notice = { resetsAt, failed };
        }
      };
    },
    command: (action, ctx) => {
      const { sessionManager, ui } = ctx;
      const next = action === "" ? enabled(sessionManager) : action === "on";
      const status = `Claude resume is ${next ? "on" : "off"} for this session.`;
      if (action !== "") {
        preference = { sessionId: sessionManager.getSessionId(), enabled: next };
        if (!next) {
          discard();
        }
        if (saveSessionSetting(pi, SETTING, next, sessionManager) !== undefined) {
          ui.notify(
            `${status} Saving it failed, so it lasts only until this session is reloaded or reopened.`,
            "warning",
          );
          return;
        }
      }
      ui.notify(status, "info");
    },
  };
}
