import type {
  AgentBeforeSettleEvent,
  BoundaryResult,
  ContextEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { sessionToggle } from "../shared/session-toggle";
import { hasGate, judge } from "./gate";
import { buildPacket } from "./packet";

const MESSAGE_TYPE = "pi-continue";
const DECISION_TYPE = "pi-continue-decision";
const MAX_PUSHES_PER_PROMPT = 3;
const FAILING = "Automatic continue: last check failed";

const PUSH =
  "Automated check from the harness, not a message from the user. It gives you no new permission. The user wants you to continue as far as you can, and to raise all outstanding questions together only when nothing else can move without an answer. Something they ordered looks unfinished and able to start now. Carry on with it, and stay within what they asked for and the limits they set. Don't push, merge, deploy, delete, spend, message anyone or change live systems unless they have already approved that step. If everything left needs the user or is waiting on something already running, start nothing new: list the open questions together and end your turn.";

function isPush(entry: SessionEntry): boolean {
  return entry.type === "custom_message" && entry.customType === MESSAGE_TYPE;
}

function hasRole(entry: SessionEntry, role: "user" | "toolResult"): boolean {
  return entry.type === "message" && entry.message.role === role;
}

function pushesIfAnotherIsAllowed(branch: ReadonlyArray<SessionEntry>): number | undefined {
  const prompt = branch.findLastIndex((entry) => hasRole(entry, "user"));

  if (prompt === -1) {
    return undefined;
  }

  const sincePrompt = branch.slice(prompt + 1);
  const pushes = sincePrompt.filter((entry) => isPush(entry)).length;
  const latestPush = sincePrompt.findLastIndex((entry) => isPush(entry));
  const ledToWork =
    latestPush === -1 ||
    sincePrompt.slice(latestPush).some((entry) => hasRole(entry, "toolResult"));

  return pushes < MAX_PUSHES_PER_PROMPT && ledToWork ? pushes : undefined;
}

function isUnansweredPush(messages: ContextEvent["messages"], index: number): boolean {
  const message = messages[index];

  return (
    message?.role === "custom" &&
    message.customType === MESSAGE_TYPE &&
    messages.slice(index + 1).find(({ role }) => role !== "custom")?.role === "user"
  );
}

function endedBy({ context, outcome }: AgentBeforeSettleEvent): string | undefined {
  const reply = context.contextMessages.at(-1);

  return outcome === "completed" && reply?.role === "assistant" && reply.stopReason === "stop"
    ? reply.model
    : undefined;
}

export function registerContinue(
  pi: Pick<ExtensionAPI, "on" | "registerCommand" | "appendEntry">,
): void {
  let failing = false;

  const showFailing = (next: boolean, ctx: ExtensionContext): void => {
    if (next !== failing) {
      failing = next;
      ctx.ui.setStatus("continue", next ? FAILING : undefined);
    }
  };

  const toggle = sessionToggle<ExtensionContext>(pi, {
    name: "continue",
    label: "Automatic continue",
    description: "Continue when the turn ends with ordered work that can still go ahead [on|off]",
    changed: (_enabled, ctx) => {
      showFailing(false, ctx);
    },
  });

  pi.on("agent_before_settle", async (event, ctx): Promise<BoundaryResult | undefined> => {
    const modelId = endedBy(event);

    if (
      modelId === undefined ||
      !hasGate(modelId) ||
      event.context.pendingMessages.length > 0 ||
      !ctx.hasUI ||
      !toggle.enabled(ctx.sessionManager)
    ) {
      return undefined;
    }

    const branch = ctx.sessionManager.getBranch();
    const pushes = pushesIfAnotherIsAllowed(branch);
    const packet = pushes === undefined ? undefined : buildPacket(branch);

    if (packet === undefined) {
      return undefined;
    }

    const decided = (data: object): NonNullable<BoundaryResult["entries"]> => [
      ...event.entries,
      { type: "custom", customType: DECISION_TYPE, data },
    ];

    try {
      const verdict = await judge(packet, modelId, ctx.modelRegistry);
      showFailing(false, ctx);
      const waitedAlready = pushes !== 0 && verdict.reason.startsWith("waiting");
      const push = verdict.push && !waitedAlready;
      const entries = decided({ ...verdict, push });

      return push
        ? {
            entries: [
              ...entries,
              { type: "custom_message", customType: MESSAGE_TYPE, content: PUSH, display: true },
            ],
            continue: true,
          }
        : { entries };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);

      if (!failing) {
        ctx.ui.notify(`Automatic continue couldn't check this turn: ${reason}`, "warning");
      }

      showFailing(true, ctx);

      return { entries: decided({ push: false, error: reason }) };
    }
  });

  pi.on("context", ({ messages }) => {
    const kept = messages.filter((_message, index) => !isUnansweredPush(messages, index));

    return kept.length === messages.length ? undefined : { messages: kept };
  });

  pi.registerCommand("continue", toggle.command);
}
