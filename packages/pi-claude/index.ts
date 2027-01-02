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
  ToolResultEvent,
  ProviderConfig,
  ToolCallEventResult,
  ToolResultEventResult,
  ContextEvent,
  ContextEventResult,
} from "@earendil-works/pi-coding-agent";
import { Effect, Layer, Option } from "effect";
import { isOneOf } from "../shared/is-one-of.ts";
import { createAgentSdkStream } from "./bridge";
import type { AgentSdkRun } from "./bridge";
import { createCommandRunner } from "./command-runtime";
import type { CommandRunner } from "./command-runtime";
import { formatModelStatus, models, providerModel } from "./models";
import {
  inspectBashCommand,
  sanitizeBashToolResult,
  sanitizeContextMessages,
} from "./output-safety";
import { registerClaudeResume } from "./resume";
import type {
  ClaudeResume,
  ResumeCommandContext,
  ResumeContext,
  ResumeEvents,
  ResumeHandlers,
  ResumeRegistration,
} from "./resume";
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
import { extraUsageAllowed } from "./sdk/subscription-environment";
import {
  blockValidationRecovery,
  decodeValidationInput,
  normalizeValidationResult,
  validationRecoveryTool,
  VALIDATION_ERROR_TOOL,
} from "./validation-recovery";

export type ClaudeEvents = Omit<
  ResumeEvents,
  "before_agent_start" | "context" | "session_shutdown"
> & {
  readonly before_agent_start: ResumeEvents["before_agent_start"] & {
    readonly systemPromptOptions: { readonly sections: Record<string, string> };
  };
  readonly message_end: Pick<MessageEndEvent, "message">;
  readonly tool_call: ToolCallEvent;
  readonly tool_result: Pick<ToolResultEvent, "toolName" | "content" | "structuredContent">;
  readonly context: { readonly messages: ContextEvent["messages"] };
  readonly session_shutdown: SessionShutdownEvent;
};

export type ClaudeContext = Pick<ExtensionContext, "hasUI"> & ResumeCommandContext;

export type ClaudeHandlers = {
  [K in keyof ClaudeEvents]: (
    event: ClaudeEvents[K],
    ctx: ClaudeContext &
      ResumeContext & {
        readonly sessionManager: Pick<ExtensionContext["sessionManager"], "getBranch">;
      },
  ) => ({
    readonly before_agent_start: undefined;
    readonly message_end: MessageEndEventResult | undefined;
    readonly tool_call: Pick<ToolCallEventResult, "block" | "reason"> | undefined;
    readonly tool_result: Pick<ToolResultEventResult, "content" | "structuredContent"> | undefined;
    readonly context: Pick<ContextEventResult, "messages"> | undefined;
    readonly session_shutdown: void | Promise<void>;
  } & {
    [
      E in Exclude<keyof ResumeHandlers, "before_agent_start" | "context" | "session_shutdown">
    ]: ReturnType<ResumeHandlers[E]>;
  })[K];
};

export type ClaudeRegistration = Omit<ResumeRegistration, "on"> &
  Pick<ExtensionAPI, "registerTool"> & {
    readonly registerCommand: (
      name: string,
      options: Pick<RegisteredCommand, "description" | "getArgumentCompletions"> & {
        readonly handler: (args: string, ctx: ClaudeContext) => Promise<void>;
      },
    ) => void;
    readonly registerProvider: (name: string, config: ProviderConfig) => void;
    readonly on: <K extends keyof ClaudeHandlers>(name: K, handler: ClaudeHandlers[K]) => void;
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
  "resume",
  "resume on",
  "resume off",
] as const;

type ClaudeAction = (typeof CLAUDE_ACTIONS)[number];

const CLAUDE_USAGE = "Usage: /claude [status|usage|extra-usage [on|off]|resume [on|off]]";

function isClaudeAction(value: string): value is ClaudeAction {
  return isOneOf(CLAUDE_ACTIONS, value);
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
  resume: ClaudeResume,
): void {
  pi.registerCommand("claude", {
    description:
      "Show Agent SDK versions and subscription usage (status, usage), or control billing and continuation after a plan reset (extra-usage, resume)",
    getArgumentCompletions: (prefix) =>
      CLAUDE_ACTIONS.flatMap((value) =>
        value.startsWith(prefix) ? [{ value, label: value }] : [],
      ),
    handler: async (args, ctx) => {
      if (!ctx.hasUI) {
        return;
      }

      const action = args.trim().replaceAll(/\s+/gu, " ") || "status";

      if (!isClaudeAction(action)) {
        ctx.ui.notify(CLAUDE_USAGE, "warning");

        return;
      }

      if (action.startsWith("resume")) {
        const option = action === "resume on" ? "on" : "off";
        resume.command(action === "resume" ? "" : option, ctx);
        return;
      }

      if (action === "extra-usage on" || action === "extra-usage off") {
        extraUsage.allowed = action === "extra-usage on";
      }
      if (action.startsWith("extra-usage")) {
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

function registerSafetyHooks(pi: ClaudeRegistration): void {
  pi.on("before_agent_start", (event: ClaudeEvents["before_agent_start"]) => {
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
        .getBranch()
        .flatMap((entry) => (entry.type === "message" ? [entry.message] : [])),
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

function registerProvider(pi: ClaudeRegistration, run: AgentSdkRun, resume: ClaudeResume): void {
  pi.registerProvider("claude", {
    name: "Claude subscription via official Agent SDK",
    baseUrl: "agent-sdk://local-claude-code",
    apiKey: "claude-managed-auth",
    api: "claude",
    models: models.map((model) => providerModel(model)),
    streamSimple: (model, context, options) =>
      createAgentSdkStream({
        model,
        context,
        options,
        run,
        publishReset: resume.beginInvocation(model),
      }),
  });
}

export default function registerClaudeProvider(pi: ClaudeRegistration): void {
  pi.registerTool(validationRecoveryTool);
  const resume = registerClaudeResume(pi);
  const observedModels = new Map<string, string>();
  const extraUsage: ExtraUsageSwitch = { allowed: extraUsageAllowed(process.env) };

  const runClaudeAgentSdk = createPlanLimitedRunner({
    validationRecovery: "pi-tool-loop",
    modelObserver: (observation) => {
      observedModels.set(observation.selector, observation.canonicalModel);
    },
    usageLookup: (modelId) => blockedUntil(modelId).pipe(Effect.provide(ClaudeUsageQueries.layer)),
    allowExtraUsage: () => extraUsage.allowed,
  });

  const commands = createCommandRunner(commandLayer);
  pi.on("session_shutdown", async () => {
    await commands.dispose();
  });
  registerClaudeCommand(pi, observedModels, commands, extraUsage, resume);
  registerSafetyHooks(pi);
  registerProvider(pi, runClaudeAgentSdk, resume);
}
