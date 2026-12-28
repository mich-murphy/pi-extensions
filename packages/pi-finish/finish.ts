import type {
  AgentBeforeSettleEvent,
  BoundaryResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { sessionToggle } from "../shared/session-toggle";
import { announcesWork } from "./announced-work";

const MESSAGE_TYPE = "pi-finish";
const MAX_PUSHES_PER_PROMPT = 3;

const PUSH =
  "Automated check from the harness, not a message from the user. It gives you no new permission. Your last message said you were doing something, but it ended your turn without a tool call. Start that work now, and stay within what the user asked for and the limits they set. Don't push, merge, deploy, delete, or change accounts or live systems unless the user has already approved that step. If the work needs the user's decision, approval or sign-in, or is waiting on something already running, reply with only: Done.";

type Entry = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>[number];

function isPush(entry: Entry): boolean {
  return entry.type === "custom_message" && entry.customType === MESSAGE_TYPE;
}

function hasRole(entry: Entry, role: "user" | "toolResult"): boolean {
  return entry.type === "message" && entry.message.role === role;
}

function mayPush(branch: ReadonlyArray<Entry>): boolean {
  const prompt = branch.findLastIndex((entry) => hasRole(entry, "user"));

  if (prompt === -1) {
    return false;
  }

  const sincePrompt = branch.slice(prompt + 1);
  const latestPush = sincePrompt.findLastIndex((entry) => isPush(entry));

  return (
    sincePrompt.filter((entry) => isPush(entry)).length < MAX_PUSHES_PER_PROMPT &&
    (latestPush === -1 ||
      sincePrompt.slice(latestPush).some((entry) => hasRole(entry, "toolResult")))
  );
}

function endsOnAnnouncement({ context }: AgentBeforeSettleEvent): boolean {
  const reply = context.contextMessages.at(-1);

  if (reply?.role !== "assistant" || reply.stopReason !== "stop") {
    return false;
  }

  const text = reply.content.flatMap((block) => (block.type === "text" ? [block.text] : []));

  return announcesWork(text.join("\n\n"));
}

export type FinishDependencies = {
  readonly awaitingSubagents: () => boolean;
};

export function registerFinish(
  pi: Pick<ExtensionAPI, "on" | "registerCommand" | "appendEntry">,
  { awaitingSubagents }: FinishDependencies,
): void {
  const toggle = sessionToggle<ExtensionContext>(pi, {
    name: "finish",
    label: "Automatic continue",
    description: "Continue when the model says it is starting work but ends its turn [on|off]",
    changed: () => undefined,
  });

  let compactionCancelled = false;

  pi.on("input", (_event, ctx) => {
    if (ctx.isIdle()) {
      compactionCancelled = false;
    }
  });

  pi.on("agent_settled", () => {
    compactionCancelled = false;
  });

  pi.on("session_compact_failed", (event) => {
    compactionCancelled ||= event.aborted && event.reason !== "manual";
  });

  pi.on("agent_before_settle", (event, ctx): BoundaryResult | undefined => {
    if (
      compactionCancelled ||
      event.continue ||
      event.context.pendingMessages.length > 0 ||
      !ctx.hasUI ||
      !toggle.enabled(ctx.sessionManager) ||
      awaitingSubagents() ||
      !endsOnAnnouncement(event) ||
      !mayPush(ctx.sessionManager.getBranch())
    ) {
      return undefined;
    }

    return {
      entries: [
        ...event.entries,
        { type: "custom_message", customType: MESSAGE_TYPE, content: PUSH, display: true },
      ],
      continue: true,
    };
  });

  pi.registerCommand("finish", toggle.command);
}
