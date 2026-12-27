import type {
  AgentBeforeSettleEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionBoundaryDraft,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { onOffCommand } from "../shared/on-off-command";
import type { OnOffCommand, OnOffContext } from "../shared/on-off-command";
import { readSessionSetting } from "../shared/session-setting";
import type { SettingSession } from "../shared/session-setting";

const SETTING = "pi-unattended-toggle";
const REMINDER = "unattended";
const MAX_REMINDERS_IN_A_ROW = 3;
const ENDED_ON_PURPOSE = /(?:^|\n)\[\[(?:done|waiting)\]\]\s*$/u;

const REMINDER_TEXT =
  "Unattended mode is on, and your last reply ended without a tool call. " +
  "If authorized work remains that you can do now, make the tool calls in this reply. " +
  "If you already finished, or everything left needs the user or an outside event, " +
  "say so briefly and end with [[done]] or [[waiting]] alone on the last line. " +
  "This reminder is automatic: it is not the user, and it approves nothing.";

export type UnattendedHandlers = {
  readonly session_start: (
    event: { readonly type: "session_start" },
    ctx: { readonly sessionManager: SettingSession },
  ) => void;
  readonly agent_before_settle: (
    event: Pick<AgentBeforeSettleEvent, "outcome" | "entries" | "continue"> & {
      readonly context: Pick<
        AgentBeforeSettleEvent["context"],
        "contextMessages" | "pendingMessages"
      >;
    },
    ctx: Pick<ExtensionContext, "signal"> & {
      readonly sessionManager: Pick<ExtensionContext["sessionManager"], "getBranch">;
    },
  ) => { readonly entries: Array<SessionBoundaryDraft>; readonly continue: true } | undefined;
};

export type UnattendedRegistration = Pick<ExtensionAPI, "appendEntry"> & {
  readonly registerCommand: (
    name: string,
    options: OnOffCommand<OnOffContext & { readonly sessionManager: SettingSession }>,
  ) => void;
  readonly on: {
    (name: "session_start", handler: UnattendedHandlers["session_start"]): void;
    (name: "agent_before_settle", handler: UnattendedHandlers["agent_before_settle"]): void;
  };
};

type SettleEvent = Parameters<UnattendedHandlers["agent_before_settle"]>[0];

function stoppedWithoutSayingWhy({ contextMessages }: SettleEvent["context"]): boolean {
  const last = contextMessages.at(-1);
  if (last?.role !== "assistant" || last.stopReason !== "stop") {
    return false;
  }
  const text = last.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n");
  return !last.content.some(({ type }) => type === "toolCall") && !ENDED_ON_PURPOSE.test(text);
}

function madeProgress(entry: SessionEntry): boolean {
  if (entry.type !== "message") {
    return false;
  }
  const { message } = entry;
  return (
    message.role === "user" ||
    (message.role === "assistant" && message.content.some(({ type }) => type === "toolCall"))
  );
}

function remindersInARow(branch: ReadonlyArray<SessionEntry>): number {
  return branch
    .slice(branch.findLastIndex((entry) => madeProgress(entry)) + 1)
    .filter((entry) => entry.type === "custom_message" && entry.customType === REMINDER).length;
}

export default function unattended(pi: UnattendedRegistration): void {
  let enabled = false;

  pi.on("session_start", (_event, ctx) => {
    enabled = readSessionSetting(ctx.sessionManager, SETTING) ?? false;
  });

  pi.registerCommand(
    "unattended",
    onOffCommand<OnOffContext & { readonly sessionManager: SettingSession }>({
      name: "unattended",
      label: "Unattended mode",
      description: "Send the agent back to work when it stops without saying it's done or waiting",
      enabled: () => enabled,
      apply: (next, ctx) => {
        enabled = next;
        pi.appendEntry(SETTING, {
          version: 1,
          enabled: next,
          sessionId: ctx.sessionManager.getSessionId(),
        });
      },
    }),
  );

  pi.on("agent_before_settle", (event, ctx) => {
    const free =
      enabled &&
      event.outcome === "completed" &&
      !event.continue &&
      event.context.pendingMessages.length === 0 &&
      ctx.signal?.aborted !== true;
    if (
      !free ||
      !stoppedWithoutSayingWhy(event.context) ||
      remindersInARow(ctx.sessionManager.getBranch()) >= MAX_REMINDERS_IN_A_ROW
    ) {
      return undefined;
    }
    return {
      entries: [
        ...event.entries,
        { type: "custom_message", customType: REMINDER, content: REMINDER_TEXT, display: true },
      ],
      continue: true,
    };
  });
}
