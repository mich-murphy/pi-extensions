import process from "node:process";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import type {
  MessageEndEvent,
  MessageEndEventResult,
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  RegisteredCommand,
  SessionShutdownEvent,
  SessionStartEvent,
  ToolResultEvent,
  ProviderConfig,
  ToolCallEventResult,
  ToolResultEventResult,
  ContextEvent,
  ContextEventResult,
  MessageStartEvent,
  TurnEndEvent,
  AgentSettledEvent,
} from "@earendil-works/pi-coding-agent";
import { Effect, Layer, Option } from "effect";
import { USAGE_LIMIT_CHANNEL } from "../shared/usage-limit";
import type { UsageLimitNotice } from "../shared/usage-limit";
import { createAnnouncedWorkCheck } from "./announced-work";
import type { AnnouncedWorkCheck } from "./announced-work";
import { createAgentSdkStream } from "./bridge";
import type { AgentSdkRun } from "./bridge";
import { cacheDiagnosticsTracker, parseCacheDiagnosticsMode } from "./cache-diagnostics";
import { createCommandRunner } from "./command-runtime";
import type { CommandRunner } from "./command-runtime";
import { formatModelStatus, models, providerModel } from "./models";
import {
  inspectBashCommand,
  sanitizeBashToolResult,
  sanitizeContextMessages,
} from "./output-safety";
import {
  blockedUntil,
  ClaudeUsageQueries,
  formatClaudeUsageStatus,
  inspectClaudeUsage,
} from "./sdk-usage";
import {
  ClaudeSdkVersionSources,
  formatClaudeSdkVersionStatus,
  inspectClaudeSdkVersions,
} from "./sdk-version-status";
import { createPlanLimitedRunner } from "./sdk/plan-limits";
import type { PlanLimitOptions } from "./sdk/plan-limits";
import type { UsageLimitObservation } from "./sdk/runner";
import { extraUsageAllowed } from "./sdk/subscription-environment";
import {
  blockValidationRecovery,
  decodeValidationInput,
  normalizeValidationResult,
  validationRecoveryTool,
  VALIDATION_ERROR_TOOL,
} from "./validation-recovery";

export type ClaudeEvents = {
  readonly before_agent_start: {
    readonly systemPromptOptions: { readonly sections: Record<string, string> };
  };
  readonly message_end: Pick<MessageEndEvent, "message">;
  readonly tool_call: ToolCallEvent;
  readonly tool_result: Pick<ToolResultEvent, "toolName" | "content" | "structuredContent">;
  readonly context: { readonly messages: ContextEvent["messages"] };
  readonly session_start: Pick<SessionStartEvent, "reason">;
  readonly message_start: Pick<MessageStartEvent, "message">;
  readonly turn_end: Pick<TurnEndEvent, "message">;
  readonly agent_settled: Pick<AgentSettledEvent, "aborted">;
  readonly session_shutdown: SessionShutdownEvent;
};

export type ClaudeContext = Pick<ExtensionContext, "hasUI"> & {
  readonly ui: Pick<ExtensionContext["ui"], "notify">;
};

export type ClaudeHandlers = {
  [K in keyof ClaudeEvents]: (
    event: ClaudeEvents[K],
    ctx: ClaudeContext &
      Partial<Pick<ExtensionContext, "hasPendingMessages">> & {
        readonly sessionManager?: Pick<
          ExtensionContext["sessionManager"],
          "getBranch" | "getSessionId"
        >;
      },
  ) => {
    readonly before_agent_start: undefined;
    readonly message_end: MessageEndEventResult | undefined;
    readonly tool_call: Pick<ToolCallEventResult, "block" | "reason"> | undefined;
    readonly tool_result: Pick<ToolResultEventResult, "content" | "structuredContent"> | undefined;
    readonly context: Pick<ContextEventResult, "messages">;
    readonly session_start: undefined;
    readonly message_start: undefined;
    readonly turn_end: undefined;
    readonly agent_settled: undefined;
    readonly session_shutdown: Promise<void>;
  }[K];
};

function usageLimitPublisher(
  events: Pick<ExtensionAPI["events"], "emit">,
): (limit: UsageLimitObservation) => void {
  return ({ resetsAt }) => {
    const notice: UsageLimitNotice = { provider: "claude", resetsAt };
    events.emit(USAGE_LIMIT_CHANNEL, notice);
  };
}

export type ClaudeRegistration = Pick<ExtensionAPI, "registerTool"> & {
  readonly events: Pick<ExtensionAPI["events"], "emit">;
  readonly registerCommand: (
    name: string,
    options: Pick<RegisteredCommand, "description" | "getArgumentCompletions"> & {
      readonly handler: (args: string, ctx: ClaudeContext) => Promise<void>;
    },
  ) => void;
  readonly registerProvider: (name: string, config: ProviderConfig) => void;
  readonly on: {
    (name: "before_agent_start", handler: ClaudeHandlers["before_agent_start"]): void;
    (name: "message_end", handler: ClaudeHandlers["message_end"]): void;
    (name: "tool_call", handler: ClaudeHandlers["tool_call"]): void;
    (name: "tool_result", handler: ClaudeHandlers["tool_result"]): void;
    (name: "context", handler: ClaudeHandlers["context"]): void;
    (name: "session_start", handler: ClaudeHandlers["session_start"]): void;
    (name: "message_start", handler: ClaudeHandlers["message_start"]): void;
    (name: "turn_end", handler: ClaudeHandlers["turn_end"]): void;
    (name: "agent_settled", handler: ClaudeHandlers["agent_settled"]): void;
    (name: "session_shutdown", handler: ClaudeHandlers["session_shutdown"]): void;
  };
};

type CommandServices = ClaudeSdkVersionSources | ClaudeUsageQueries;

const commandLayer: Layer.Layer<CommandServices> = Layer.mergeAll(
  ClaudeSdkVersionSources.layer,
  ClaudeUsageQueries.layer,
);

const CLAUDE_ACTIONS = [
  "status",
  "usage",
  "extra-usage",
  "extra-usage on",
  "extra-usage off",
] as const;

type ClaudeAction = (typeof CLAUDE_ACTIONS)[number];

const CLAUDE_USAGE = "Usage: /claude [status|usage|extra-usage [on|off]]";

function isClaudeAction(value: string): value is ClaudeAction {
  return CLAUDE_ACTIONS.some((action) => action === value);
}

type ExtraUsageSwitch = { allowed: boolean };

function extraUsageNotice(allowed: boolean): string {
  return allowed
    ? "Extra Usage allowed: turns continue at pay-as-you-go rates when the plan limit is hit, if your organisation permits it. `/claude extra-usage off` stops them."
    : "Extra Usage blocked: turns stop when the plan limit is hit. `/claude extra-usage on` allows them.";
}

function registerClaudeCommand(
  pi: ClaudeRegistration,
  observedModels: ReadonlyMap<string, string>,
  commands: CommandRunner<CommandServices>,
  extraUsage: ExtraUsageSwitch,
): void {
  pi.registerCommand("claude", {
    description:
      "Show Agent SDK versions and observed model mappings (status, the default), remaining Claude subscription usage (usage), or show or switch whether turns may bill to Extra Usage (extra-usage [on|off])",
    getArgumentCompletions: (prefix) =>
      CLAUDE_ACTIONS.flatMap((value) =>
        value.startsWith(prefix) ? [{ value, label: value }] : [],
      ),
    handler: async (args, ctx) => {
      if (!ctx.hasUI) {
        return;
      }

      const action = args.trim() === "" ? "status" : args.trim().split(/\s+/u).join(" ");

      if (!isClaudeAction(action)) {
        ctx.ui.notify(CLAUDE_USAGE, "warning");

        return;
      }

      if (action.startsWith("extra-usage")) {
        if (action !== "extra-usage") {
          extraUsage.allowed = action === "extra-usage on";
        }

        ctx.ui.notify(
          extraUsageNotice(extraUsage.allowed),
          extraUsage.allowed ? "warning" : "info",
        );

        return;
      }

      const notice =
        action === "status"
          ? await commands.report(inspectClaudeSdkVersions(), (status) => ({
              text: `${formatClaudeSdkVersionStatus(status)}\n\n${formatModelStatus(observedModels)}`,
              level: status.updateSuggested || status.belowMinimum ? "warning" : "info",
            }))
          : await commands.report(inspectClaudeUsage(), (status) => ({
              text: formatClaudeUsageStatus(status),
              level: "info",
            }));

      if (notice !== undefined) {
        ctx.ui.notify(notice.text, notice.level);
      }
    },
  });
}

function registerAnnouncedWorkCheck(pi: ClaudeRegistration): AnnouncedWorkCheck {
  const check = createAnnouncedWorkCheck();
  pi.on("session_start", (_event, ctx) => {
    check.started(ctx);

    return undefined;
  });
  pi.on("message_start", ({ message }) => {
    if (message.role === "user") {
      check.prompted();
    }

    return undefined;
  });

  pi.on("turn_end", ({ message }) => {
    if (
      message.role === "assistant" &&
      message.stopReason !== "toolUse" &&
      message.stopReason !== "error"
    ) {
      check.ended();
    }

    return undefined;
  });

  pi.on("agent_settled", () => {
    check.ended();

    return undefined;
  });

  return check;
}

function registerSafetyHooks(pi: ClaudeRegistration): void {
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections["bash-output-safety"] =
      "Bash output safety: never cat an executable or print raw binary/base64 data. If the current Pi tools provide shell access, use available utilities such as file, otool, or strings for executables. When a tool can do so, inspect encoded files via metadata instead of stdout.";

    return undefined;
  });
  pi.on("message_end", (event, ctx) => {
    const { message } = event;

    if (
      message.role !== "toolResult" ||
      message.toolName !== VALIDATION_ERROR_TOOL ||
      !message.isError
    ) {
      return undefined;
    }

    return normalizeValidationResult(
      message,
      ctx.sessionManager
        ?.getBranch()
        .flatMap((entry) => (entry.type === "message" ? [entry.message] : [])) ?? [],
    );
  });
  pi.on("tool_call", (event) => {
    const recovery =
      event.toolName === VALIDATION_ERROR_TOOL
        ? blockValidationRecovery(
            event.toolName,
            Option.getOrUndefined(decodeValidationInput(event.input)),
          )
        : undefined;

    if (recovery) {
      return recovery;
    }

    if (!isToolCallEventType("bash", event)) {
      return undefined;
    }

    const reason = inspectBashCommand(event.input.command);

    return reason === undefined ? undefined : { block: true, reason };
  });
  pi.on("tool_result", (event, ctx) => {
    if (event.toolName !== "bash") {
      return undefined;
    }

    const sanitized = sanitizeBashToolResult(event.content, event.structuredContent);

    if (!sanitized.detected) {
      return undefined;
    }

    if (ctx.hasUI) {
      ctx.ui.notify(
        `Quarantined ${sanitized.detected}-like bash output; it was kept out of the context.`,
        "warning",
      );
    }

    return sanitized.structuredContent === undefined
      ? { content: sanitized.content }
      : { content: sanitized.content, structuredContent: sanitized.structuredContent };
  });
  pi.on("context", (event) => ({ messages: sanitizeContextMessages(event.messages) }));
}

function registerProvider(
  pi: ClaudeRegistration,
  runClaudeAgentSdk: AgentSdkRun,
  announcedWork: AnnouncedWorkCheck,
): void {
  pi.registerProvider("claude", {
    name: "Claude subscription via official Agent SDK",
    baseUrl: "agent-sdk://local-claude-code",
    apiKey: "claude-managed-auth",
    api: "claude",
    models: models.map((model) => providerModel(model)),
    streamSimple: (model, context, options) =>
      createAgentSdkStream({ model, context, options, run: runClaudeAgentSdk, announcedWork }),
  });
}

export default function registerClaudeProvider(
  pi: ClaudeRegistration,
  createRunner: (options: PlanLimitOptions) => AgentSdkRun = createPlanLimitedRunner,
): void {
  pi.registerTool(validationRecoveryTool);
  const observedModels = new Map<string, string>();
  const extraUsage: ExtraUsageSwitch = { allowed: extraUsageAllowed(process.env) };

  const runClaudeAgentSdk = createRunner({
    validationRecovery: "pi-tool-loop",
    cacheDiagnostics: Effect.runSync(
      cacheDiagnosticsTracker(parseCacheDiagnosticsMode(process.env)),
    ),
    modelObserver: (observation) => {
      observedModels.set(observation.selector, observation.canonicalModel);
    },
    usageLookup: (modelId) => blockedUntil(modelId).pipe(Effect.provide(ClaudeUsageQueries.layer)),
    usageLimitObserver: usageLimitPublisher(pi.events),
    allowExtraUsage: () => extraUsage.allowed,
  });

  const commands = createCommandRunner(commandLayer);
  pi.on("session_shutdown", async () => {
    await commands.dispose();
  });
  registerClaudeCommand(pi, observedModels, commands, extraUsage);
  registerSafetyHooks(pi);
  registerProvider(pi, runClaudeAgentSdk, registerAnnouncedWorkCheck(pi));
}
