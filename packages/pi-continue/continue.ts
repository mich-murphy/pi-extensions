import type {
  AgentBeforeSettleEvent,
  BoundaryResult,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { sessionToggle } from "../shared/session-toggle";
import { hasGate, judge } from "./gate";
import type { Verdict } from "./gate";
import { buildPacket } from "./packet";
import type { Packet } from "./packet";

const MESSAGE_TYPE = "pi-continue";
const DECISION_TYPE = "pi-continue-decision";
const CANCELLED_TYPE = "pi-continue-cancelled";
const MAX_PUSHES_PER_PROMPT = 3;
const FAILING = "Automatic continue: last check failed";

const PUSH =
  "Automated check from the harness, not a message from the user. It gives you no new permission. The user wants you to continue as far as you can, and to raise all outstanding questions together only when nothing else can move without an answer. Something they ordered looks unfinished and able to start now. Carry on with it, and stay within what they asked for and the limits they set. Don't push, merge, deploy, delete, spend, message anyone or change live systems unless they have already approved that step. If everything left needs the user or is waiting on something already running, start nothing new: list the open questions together and end your turn.";

function isPush(entry: SessionEntry): boolean {
  return entry.type === "custom_message" && entry.customType === MESSAGE_TYPE;
}

function isCancellation(entry: SessionEntry): boolean {
  return entry.type === "custom" && entry.customType === CANCELLED_TYPE;
}

function hasRole(entry: SessionEntry, role: "user" | "assistant" | "toolResult"): boolean {
  return entry.type === "message" && entry.message.role === role;
}

function pushesIfAnotherIsAllowed(branch: ReadonlyArray<SessionEntry>): number | undefined {
  const prompt = branch.findLastIndex((entry) => hasRole(entry, "user"));

  if (prompt === -1) {
    return undefined;
  }

  const sincePrompt = branch.slice(prompt + 1);

  if (sincePrompt.some((entry) => isCancellation(entry))) {
    return undefined;
  }

  const pushes = sincePrompt.filter((entry) => isPush(entry)).length;
  const latestPush = sincePrompt.findLastIndex((entry) => isPush(entry));
  const ledToWork =
    latestPush === -1 ||
    sincePrompt.slice(latestPush).some((entry) => hasRole(entry, "toolResult"));

  return pushes < MAX_PUSHES_PER_PROMPT && ledToWork ? pushes : undefined;
}

function cancelledPushTimes(branch: ReadonlyArray<SessionEntry>): ReadonlySet<number> {
  const cancelled = new Set<number>();
  let unanswered: number | undefined;

  for (const entry of branch) {
    if (isPush(entry)) {
      unanswered = Date.parse(entry.timestamp);
    } else if (hasRole(entry, "assistant")) {
      unanswered = undefined;
    } else if (isCancellation(entry) && unanswered !== undefined) {
      cancelled.add(unanswered);
    }
  }

  return cancelled;
}

function endedBy({ context, outcome }: AgentBeforeSettleEvent): string | undefined {
  const reply = context.contextMessages.at(-1);

  return outcome === "completed" && reply?.role === "assistant" && reply.stopReason === "stop"
    ? reply.model
    : undefined;
}

type Decision = Verdict | { readonly push: false; readonly error: string };

async function decide(
  packet: Packet,
  modelId: string,
  pushes: number,
  registry: ExtensionContext["modelRegistry"],
): Promise<Decision> {
  try {
    const verdict = await judge(packet, modelId, registry);
    const waitedAlready = pushes !== 0 && verdict.reason.startsWith("waiting");

    return { ...verdict, push: verdict.push && !waitedAlready };
  } catch (error) {
    return { push: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function resultOf(decision: Decision, entries: BoundaryResult["entries"] = []): BoundaryResult {
  const decided: BoundaryResult["entries"] = [
    ...entries,
    { type: "custom", customType: DECISION_TYPE, data: decision },
  ];

  return decision.push
    ? {
        entries: [
          ...decided,
          { type: "custom_message", customType: MESSAGE_TYPE, content: PUSH, display: true },
        ],
        continue: true,
      }
    : { entries: decided };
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

  const applies = (modelId: string, ctx: ExtensionContext): boolean =>
    toggle.enabled(ctx.sessionManager) && !ctx.hasPendingMessages() && ctx.model?.id === modelId;

  const showOutcome = (decision: Decision, ctx: ExtensionContext): void => {
    const failed = "error" in decision;

    if (failed && !failing) {
      ctx.ui.notify(`Automatic continue couldn't check this turn: ${decision.error}`, "warning");
    }

    showFailing(failed, ctx);
  };

  pi.on("agent_before_settle", async (event, ctx): Promise<BoundaryResult | undefined> => {
    const modelId = endedBy(event);

    if (
      modelId === undefined ||
      !hasGate(modelId) ||
      event.context.pendingMessages.length > 0 ||
      !ctx.hasUI ||
      !applies(modelId, ctx)
    ) {
      return undefined;
    }

    const branch = ctx.sessionManager.getBranch();
    const pushes = pushesIfAnotherIsAllowed(branch);
    const packet = buildPacket(branch);

    if (pushes === undefined || packet === undefined) {
      return undefined;
    }

    const decision = await decide(packet, modelId, pushes, ctx.modelRegistry);

    if (!applies(modelId, ctx)) {
      return undefined;
    }

    showOutcome(decision, ctx);

    return resultOf(decision, event.entries);
  });

  pi.on("agent_settled", ({ aborted }, ctx) => {
    if (aborted && ctx.hasUI) {
      pi.appendEntry(CANCELLED_TYPE);
    }
  });

  pi.on("context", ({ messages }, ctx) => {
    const cancelled = cancelledPushTimes(ctx.sessionManager.getBranch());

    return cancelled.size === 0
      ? undefined
      : {
          messages: messages.filter(
            (message) =>
              message.role !== "custom" ||
              message.customType !== MESSAGE_TYPE ||
              !cancelled.has(message.timestamp),
          ),
        };
  });

  pi.registerCommand("continue", toggle.command);
}
