import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  AgentBeforeSettleEvent,
  AgentSettledEvent,
  BoundaryResult,
  ContextEvent,
  ContextEventResult,
  ContextEditEntryDraft,
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
  InputEventResult,
  MessageRenderOptions,
  MessageRenderer,
  ModelSelectEvent,
  RegisteredCommand,
  SessionStartEvent,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { formatIsoOffset, makeZoned, zoneMakeLocal } from "effect/DateTime";
import { isSome } from "effect/Option";
import { isFailure, try as tryResult } from "effect/Result";
import {
  Boolean as SchemaBoolean,
  Finite,
  Literal,
  Number as SchemaNumber,
  String as SchemaString,
  Struct,
  declare,
  is,
  isGreaterThan,
  makeFilter,
} from "effect/Schema";
import { onOffCommand } from "../shared/on-off-command";
import { UNEXPLAINED_CLAUDE_FAILURES } from "../shared/unexplained-claude-failures";
import { USAGE_LIMIT_CHANNEL, ceilMinute, readUsageLimitNotice } from "../shared/usage-limit";
import type { UsageLimitNotice } from "../shared/usage-limit";

const RETRY_TYPE = "retry";

const LEGACY_RETRY_TYPE = "auto-resume";

const SETTING_TYPE = "pi-retry-toggle";

const MARKER_TYPES: ReadonlySet<string> = new Set([RETRY_TYPE, LEGACY_RETRY_TYPE]);

const CLAUDE_PROVIDER_IDS: ReadonlySet<string> = new Set(["claude", "claude-sdk"]);

const MAX_WAIT_MS = 24 * 60 * 60 * 1000;

const CLOCK_SKEW_MS = 2 * 60 * 1000;

const CHECK_INTERVAL_MS = 60 * 1000;

const MINUTE_MS = 60 * 1000;

const TRANSIENT_ERROR_MESSAGES: ReadonlySet<string> = new Set(
  Object.values(UNEXPLAINED_CLAUDE_FAILURES),
);

export type TransientSettings = {
  readonly enabled: boolean;
  readonly delaysMinutes: ReadonlyArray<number>;
  readonly maxAttempts: number;
  readonly windowMinutes: number;
};

const DEFAULT_TRANSIENT_SETTINGS: TransientSettings = {
  enabled: true,
  delaysMinutes: [1, 2, 5, 10, 15],
  maxAttempts: 8,
  windowMinutes: 120,
};

export type ThemeColors = Pick<Theme, "fg">;

export type WidgetFactory = (tui: TUI, theme: ThemeColors) => Component;

export type MarkerRenderer = (
  message: Pick<Parameters<MessageRenderer>[0], "content">,
  options: MessageRenderOptions,
  theme: ThemeColors,
) => Component;

export type RetryContext = Pick<ExtensionContext, "mode" | "isIdle"> & {
  readonly sessionManager: Pick<ExtensionContext["sessionManager"], "getEntries" | "getSessionId">;
  readonly model?: { readonly contextWindow: number } | undefined;
  readonly ui: Pick<ExtensionContext["ui"], "notify"> & {
    readonly setWidget: (key: string, content: WidgetFactory | undefined) => void;
  };
};

export type RetryHandlers = {
  session_start: (event: Pick<SessionStartEvent, "type" | "reason">, ctx: RetryContext) => void;
  agent_start: (event: { readonly type: "agent_start" }) => void;
  turn_start: (event: { readonly type: "turn_start" }) => void;
  turn_end: (event: { readonly type: "turn_end" }, ctx: RetryContext) => void;
  model_select: (event: {
    readonly type: "model_select";
    readonly model: Pick<ModelSelectEvent["model"], "provider">;
  }) => void;
  session_tree: (event: { readonly type: "session_tree" }) => void;
  agent_before_settle: (
    event: Pick<AgentBeforeSettleEvent, "type" | "outcome" | "context" | "entries">,
    ctx: RetryContext,
  ) => BoundaryResult | undefined;
  agent_settled: (event: AgentSettledEvent) => void;
  input: (event: Pick<InputEvent, "type" | "source">, ctx: RetryContext) => InputEventResult;
  context: (event: ContextEvent) => ContextEventResult | undefined;
  session_shutdown: (event: { readonly type: "session_shutdown" }) => void;
};

export type RetryRegistration = Pick<ExtensionAPI, "sendMessage" | "appendEntry"> & {
  readonly getSettings: () => RetrySettingsInput | ReturnType<ExtensionAPI["getSettings"]>;
  readonly registerMessageRenderer: (customType: string, renderer: MarkerRenderer) => void;
  readonly events: Pick<ExtensionAPI["events"], "on">;
  readonly registerCommand: (
    name: string,
    options: Pick<RegisteredCommand, "description" | "getArgumentCompletions"> & {
      readonly handler: (args: string, ctx: RetryContext) => Promise<void>;
    },
  ) => void;
  readonly on: {
    (name: "session_start", handler: RetryHandlers["session_start"]): void;
    (name: "agent_start", handler: RetryHandlers["agent_start"]): void;
    (name: "turn_start", handler: RetryHandlers["turn_start"]): void;
    (name: "turn_end", handler: RetryHandlers["turn_end"]): void;
    (name: "model_select", handler: RetryHandlers["model_select"]): void;
    (name: "session_tree", handler: RetryHandlers["session_tree"]): void;
    (name: "agent_before_settle", handler: RetryHandlers["agent_before_settle"]): void;
    (name: "agent_settled", handler: RetryHandlers["agent_settled"]): void;
    (name: "input", handler: RetryHandlers["input"]): void;
    (name: "context", handler: RetryHandlers["context"]): void;
    (name: "session_shutdown", handler: RetryHandlers["session_shutdown"]): void;
  };
};

export type RetryDependencies = {
  readonly now: () => number;
  readonly monotonicNow: () => number;
  readonly every: (intervalMs: number, tick: () => void) => () => void;
  readonly after: (delayMs: number, fire: () => void) => () => void;
  readonly random: () => number;
  readonly formatTime: (epochMs: number) => string;
  readonly writeStderr: (line: string) => void;
};

type WaitPlan = { readonly dueAt: number } & (
  | { readonly reason: "usage-limit"; readonly resetsAt: number }
  | { readonly reason: "transient"; readonly attempt: number; readonly expiresAt: number }
);

type Wait = WaitPlan & {
  readonly ctx: RetryContext;
  stop: () => void;
  timer: "every" | "once";
  settled: boolean;
};

type Streak = { readonly attempts: number; readonly firstFailureAt: number };

export type RetrySettingsInput =
  | {
      readonly piRetry?: unknown;
      readonly autoResume?: unknown;
    }
  | ReadonlyArray<unknown>
  | string
  | boolean
  | null
  | undefined;

type DataDescriptor = { readonly value?: unknown };

function ownField(input: unknown, key: string): DataDescriptor | undefined {
  if (input === null || input === undefined) {
    return undefined;
  }

  const descriptor: DataDescriptor | undefined = Object.getOwnPropertyDescriptor(input, key);

  return descriptor;
}

function isSettingsObject(input: unknown): boolean {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

const transientMinutes = Finite.check(isGreaterThan(0));
const isTransientMinutes = is(transientMinutes);

const isTransientSettings = is(
  Struct({
    enabled: SchemaBoolean,
    delaysMinutes: declare<ReadonlyArray<number>>(
      (input): input is ReadonlyArray<number> =>
        Array.isArray(input) &&
        input.length > 0 &&
        input.every((delay) => isTransientMinutes(delay)),
    ),
    maxAttempts: SchemaNumber.check(makeFilter(Number.isInteger), isGreaterThan(0)),
    windowMinutes: transientMinutes,
  }),
);

function validateTransientSettings(transient: unknown): TransientSettings | undefined {
  const candidate: unknown = Object.fromEntries(
    Object.entries(DEFAULT_TRANSIENT_SETTINGS).map(([key, fallback]) => [
      key,
      ownField(transient, key)?.value ?? fallback,
    ]),
  );
  return isTransientSettings(candidate) ? candidate : undefined;
}

function readTransientSettings(settings: unknown): TransientSettings | undefined {
  const section =
    ownField(settings, "piRetry")?.value ?? ownField(settings, "autoResume")?.value ?? {};
  const transient = isSettingsObject(section)
    ? (ownField(section, "transient")?.value ?? {})
    : null;

  if (!isSettingsObject(transient)) {
    return undefined;
  }

  return validateTransientSettings(transient);
}

const isSavedSetting = is(
  Struct({ version: Literal(1), enabled: SchemaBoolean, sessionId: SchemaString }),
);

function savedSetting(sessionManager: RetryContext["sessionManager"]): boolean | undefined {
  const sessionId = sessionManager.getSessionId();

  return sessionManager
    .getEntries()
    .flatMap((entry) =>
      entry.type === "custom" &&
      entry.customType === SETTING_TYPE &&
      isSavedSetting(entry.data) &&
      entry.data.sessionId === sessionId
        ? [entry.data.enabled]
        : [],
    )
    .at(-1);
}

function isTransientFailure(message: AssistantMessage, contextWindow?: number): boolean {
  return (
    (isRetryableAssistantError(message) && !isContextOverflow(message, contextWindow)) ||
    TRANSIENT_ERROR_MESSAGES.has(message.errorMessage ?? "")
  );
}

function sameProvider(notice: string, failed: string): boolean {
  return notice === failed || (CLAUDE_PROVIDER_IDS.has(notice) && CLAUDE_PROVIDER_IDS.has(failed));
}

function reportOnly(ctx: RetryContext): boolean {
  return ctx.mode === "print" || ctx.mode === "json";
}

function failedAttempt(
  event: Pick<AgentBeforeSettleEvent, "context">,
  ctx: RetryContext,
): { readonly id: string; readonly message: AssistantMessage } | undefined {
  const tail = event.context.contextEntries.findLast(
    ({ sourceEntry }) => sourceEntry.type === "message" || sourceEntry.type === "custom_message",
  );
  if (tail === undefined || (tail.messages.length === 0 && !reportOnly(ctx))) {
    return undefined;
  }

  const last = tail.sourceEntry;
  return last.type === "message" &&
    last.message.role === "assistant" &&
    last.message.stopReason === "error"
    ? { id: last.id, message: last.message }
    : undefined;
}

function omit(targetId: string): ContextEditEntryDraft {
  return { type: "context_edit", targetId, replacement: null };
}

function transientWaitPlan(
  settings: TransientSettings,
  current: number,
  firstFailureAt: number,
  attempts: number,
) {
  const attempt = attempts + 1;
  const { delaysMinutes, windowMinutes } = settings;
  const delayMinutes = delaysMinutes[Math.min(attempt, delaysMinutes.length) - 1] ?? 0;
  return {
    reason: "transient",
    attempt,
    dueAt: current + delayMinutes * MINUTE_MS,
    expiresAt: firstFailureAt + windowMinutes * MINUTE_MS,
  } as const;
}

const renderMarker: MarkerRenderer = (message, _options, theme) =>
  new Text(
    theme.fg("dim", `↻ ${typeof message.content === "string" ? message.content : ""}`),
    1,
    0,
  );

export function registerRetry(pi: RetryRegistration, dependencies: RetryDependencies): void {
  const { now, monotonicNow, every, after, random, formatTime, writeStderr } = dependencies;
  const timeFor = (plan: WaitPlan): number =>
    plan.reason === "usage-limit" ? now() : monotonicNow();
  let enabled = true;
  let acceptingNotice = false;
  let switchedAway = false;
  let publishedThisTurn: UsageLimitNotice | undefined;
  let wait: Wait | undefined;
  let streak: Streak | undefined;
  let warnedAboutSettings = false;
  let unsaved = false;

  const cancel = (): void => {
    if (wait === undefined) {
      return;
    }

    const { ctx, stop } = wait;
    wait = undefined;
    stop();
    ctx.ui.setWidget(RETRY_TYPE, undefined);
  };

  const giveUp = (ctx: RetryContext, retries: number): void => {
    streak = undefined;
    ctx.ui.notify(
      `Provider error persists after ${String(retries)} automatic retries. Send a message to continue.`,
      "warning",
    );
  };

  const resume = (pending: Wait, current: number): void => {
    if (!pending.settled) {
      return;
    }

    const { ctx, dueAt } = pending;

    if (pending.reason === "transient" && current > pending.expiresAt) {
      const { attempt } = pending;
      cancel();
      giveUp(ctx, attempt - 1);

      return;
    }

    if (current < dueAt || !ctx.isIdle()) {
      return;
    }

    const content =
      pending.reason === "usage-limit"
        ? `Retried after the usage limit reset at ${formatTime(pending.resetsAt)}`
        : `Retried after a transient provider error (attempt ${String(pending.attempt)})`;

    cancel();
    pi.sendMessage({ customType: RETRY_TYPE, content, display: true }, { triggerTurn: true });
  };

  const arm = (pending: Wait, current: number): void => {
    const remaining = pending.dueAt - current;
    const once = pending.settled && remaining > 0 && remaining <= CHECK_INTERVAL_MS;

    if (!once && pending.timer === "every") {
      return;
    }

    pending.stop();
    pending.timer = once ? "once" : "every";
    pending.stop = once ? after(remaining, check) : every(CHECK_INTERVAL_MS, check);
  };

  const check = (): void => {
    const pending = wait;
    if (pending === undefined) {
      return;
    }

    const current = timeFor(pending);
    resume(pending, current);

    if (wait === pending) {
      arm(pending, current);
    }
  };

  const startWait = (plan: WaitPlan, ctx: RetryContext, announcedAt: number): void => {
    cancel();
    const time = formatTime(announcedAt);

    const [notice, label] =
      plan.reason === "usage-limit"
        ? [
            `Usage limit reached. Retry planned for ${time}; \`/retry off\` cancels.`,
            "Usage limit reached",
          ]
        : [
            `Provider error. Retry planned for ${time} (attempt ${String(plan.attempt)}); \`/retry off\` cancels.`,
            `Provider error · attempt ${String(plan.attempt)}`,
          ];

    ctx.ui.notify(notice, "warning");
    ctx.ui.setWidget(RETRY_TYPE, (_tui, theme) => {
      const reason = theme.fg("muted", `${label} · target ${time} · `);

      return new Text(
        `${theme.fg("warning", "⏸ ")}${reason}${theme.fg("dim", "/retry off to cancel")}`,
        1,
        0,
      );
    });
    wait = {
      ...plan,
      ctx,
      stop: every(CHECK_INTERVAL_MS, check),
      timer: "every",
      settled: false,
    };
  };

  const report = (resetsAt: number, ctx: RetryContext): void => {
    if (ctx.mode === "json") {
      pi.appendEntry(RETRY_TYPE, { resetsAt });
    } else {
      const local = makeZoned(resetsAt, { timeZone: zoneMakeLocal() });
      const time = isSome(local) ? formatIsoOffset(local.value) : new Date(resetsAt).toISOString();
      writeStderr(`Usage limit resets at ${time}`);
    }
  };

  const transientSettings = (ctx: RetryContext): TransientSettings => {
    const settings = readTransientSettings(pi.getSettings());

    if (settings !== undefined) {
      return settings;
    }

    if (!warnedAboutSettings) {
      warnedAboutSettings = true;
      ctx.ui.notify("Invalid piRetry.transient settings; using the defaults.", "warning");
    }

    return DEFAULT_TRANSIENT_SETTINGS;
  };

  const afterUsageLimit = (
    resetsAt: number,
    targetId: string,
    ctx: RetryContext,
  ): ContextEditEntryDraft | undefined => {
    if (reportOnly(ctx)) {
      report(resetsAt, ctx);

      return undefined;
    }

    const current = now();
    const delay = resetsAt - current;

    if (!enabled || delay < -CLOCK_SKEW_MS || delay > MAX_WAIT_MS) {
      return undefined;
    }

    streak = undefined;
    const resumesAt = delay > 0 ? ceilMinute(resetsAt) : current + MINUTE_MS;
    const dueAt = resumesAt + random() * MINUTE_MS;
    startWait({ dueAt, reason: "usage-limit", resetsAt: ceilMinute(resetsAt) }, ctx, resumesAt);

    return omit(targetId);
  };

  const afterTransientFailure = (
    failed: { readonly id: string; readonly message: AssistantMessage },
    ctx: RetryContext,
  ): ContextEditEntryDraft | undefined => {
    if (
      !enabled ||
      (ctx.mode !== "tui" && ctx.mode !== "rpc") ||
      !isTransientFailure(failed.message, ctx.model?.contextWindow)
    ) {
      return undefined;
    }

    const settings = transientSettings(ctx);

    if (!settings.enabled) {
      return undefined;
    }

    const current = monotonicNow();
    const firstFailureAt = streak?.firstFailureAt ?? current;
    const plan = transientWaitPlan(settings, current, firstFailureAt, streak?.attempts ?? 0);
    const announcedAt = now() + Math.max(0, plan.dueAt - monotonicNow());

    if (
      plan.attempt > settings.maxAttempts ||
      plan.dueAt > plan.expiresAt ||
      !Number.isFinite(new Date(announcedAt).getTime())
    ) {
      giveUp(ctx, plan.attempt - 1);

      return undefined;
    }

    streak = { attempts: plan.attempt, firstFailureAt };
    startWait(plan, ctx, announcedAt);

    return omit(failed.id);
  };

  pi.events.on(USAGE_LIMIT_CHANNEL, (data) => {
    if (acceptingNotice) {
      publishedThisTurn = readUsageLimitNotice(data);
    }
  });

  for (const type of MARKER_TYPES) {
    pi.registerMessageRenderer(type, renderMarker);
  }

  pi.on("session_start", (_event, ctx) => {
    enabled = savedSetting(ctx.sessionManager) ?? true;
  });

  pi.on("agent_start", () => {
    cancel();
    publishedThisTurn = undefined;
  });

  pi.on("turn_start", () => {
    acceptingNotice = true;
    switchedAway = false;
    publishedThisTurn = undefined;
  });

  pi.on("turn_end", (_event, ctx) => {
    acceptingNotice = reportOnly(ctx);
  });

  pi.on("model_select", ({ model }) => {
    if (!CLAUDE_PROVIDER_IDS.has(model.provider)) {
      cancel();
      switchedAway = true;
    }
  });

  pi.on("session_tree", () => {
    cancel();
    publishedThisTurn = undefined;
    streak = undefined;
  });

  pi.on("agent_before_settle", (event, ctx) => {
    const notice = publishedThisTurn;
    publishedThisTurn = undefined;

    if (event.outcome === "completed") {
      streak = undefined;

      return undefined;
    }

    const failed = event.outcome === "error" ? failedAttempt(event, ctx) : undefined;

    if (failed === undefined || switchedAway) {
      return undefined;
    }

    if (notice?.provider !== undefined && !sameProvider(notice.provider, failed.message.provider)) {
      return undefined;
    }

    const omission =
      notice === undefined
        ? afterTransientFailure(failed, ctx)
        : afterUsageLimit(notice.resetsAt, failed.id, ctx);

    return omission === undefined ? undefined : { entries: [...event.entries, omission] };
  });

  pi.on("agent_settled", (event) => {
    if (event.aborted) {
      cancel();
      streak = undefined;
    } else if (wait !== undefined) {
      wait.settled = true;
      arm(wait, timeFor(wait));
    }
  });

  pi.on("input", (event, ctx) => {
    if (event.source === "extension") {
      return { action: "continue" };
    }

    streak = undefined;

    if (wait !== undefined) {
      cancel();
      ctx.ui.notify("Retry cancelled: your new prompt takes over.", "info");
    }

    return { action: "continue" };
  });

  pi.on("context", (event) => {
    const messages = event.messages.filter(
      (message) => message.role !== "custom" || !MARKER_TYPES.has(message.customType),
    );

    return messages.length === event.messages.length ? undefined : { messages };
  });

  pi.on("session_shutdown", () => {
    cancel();
    publishedThisTurn = undefined;
    streak = undefined;
  });

  pi.registerCommand(
    RETRY_TYPE,
    onOffCommand<RetryContext>({
      name: RETRY_TYPE,
      label: "Retry",
      description:
        "Turn automatic retry after usage limits and transient provider errors on or off for this session",
      enabled: () => enabled,
      apply: (next, ctx) => {
        enabled = next;

        if (!enabled) {
          cancel();
          streak = undefined;
        }

        unsaved = isFailure(
          tryResult(() => {
            pi.appendEntry(SETTING_TYPE, {
              version: 1,
              enabled: next,
              sessionId: ctx.sessionManager.getSessionId(),
            });
          }),
        );
      },
      note: () =>
        unsaved
          ? " Saving it failed, so it lasts only until this session is reloaded or reopened."
          : "",
    }),
  );
}
