import type {
  AgentBeforeSettleEvent,
  BoundaryResult,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { RUNNING_SUBAGENTS_CHANNEL, RUNNING_SUBAGENTS_NOTICE } from "../shared/running-subagents";
import { sessionToggle } from "../shared/session-toggle";
import { buildClassifierInput, openSubagents } from "./classifier-input";
import type { ClassifierInput } from "./classifier-input";
import { classifyContinuation, supportsModel } from "./decision";
import type { Verdict } from "./decision";

const isRunningNotice = Schema.is(RUNNING_SUBAGENTS_NOTICE);
const MESSAGE_TYPE = "pi-continue";
const DECISION_TYPE = "pi-continue-decision";
const CANCELLED_TYPE = "pi-continue-cancelled";
const MAX_CONTINUATIONS_PER_PROMPT = 3;
const CHECK_FAILED_STATUS = "Automatic continue: last check failed";

const WAITING_REASONS: ReadonlySet<string> = new Set(["waiting", "waiting_other_work"]);

const CONTINUATION_MESSAGE =
  "Automated check from the harness, not a message from the user. It gives you no new permission. The user wants you to continue as far as you can, and to raise all outstanding questions together only when nothing else can move without an answer. Something they ordered looks unfinished and able to start now. Carry on with it, and stay within what they asked for and the limits they set. Don't push, merge, deploy, delete, spend, message anyone or change live systems unless they have already approved that step. If everything left needs the user or is waiting on something already running, start nothing new: list the open questions together and end your turn.";

function isContinuation(entry: SessionEntry): boolean {
  return entry.type === "custom_message" && entry.customType === MESSAGE_TYPE;
}

function isCancellation(entry: SessionEntry): boolean {
  return entry.type === "custom" && entry.customType === CANCELLED_TYPE;
}

function hasRole(entry: SessionEntry, role: "user" | "assistant" | "toolResult"): boolean {
  return entry.type === "message" && entry.message.role === role;
}

function priorContinuationsIfEligible(branch: ReadonlyArray<SessionEntry>): number | undefined {
  const prompt = branch.findLastIndex((entry) => hasRole(entry, "user"));

  if (prompt === -1) {
    return undefined;
  }

  const sincePrompt = branch.slice(prompt + 1);

  if (sincePrompt.some((entry) => isCancellation(entry)) || openSubagents(branch) > 0) {
    return undefined;
  }

  const continuations = sincePrompt.filter((entry) => isContinuation(entry)).length;
  const latestContinuation = sincePrompt.findLastIndex((entry) => isContinuation(entry));
  const ledToWork =
    latestContinuation === -1 ||
    sincePrompt.slice(latestContinuation).some((entry) => hasRole(entry, "toolResult"));

  return continuations < MAX_CONTINUATIONS_PER_PROMPT && ledToWork ? continuations : undefined;
}

function cancelledContinuationTimes(branch: ReadonlyArray<SessionEntry>): ReadonlySet<number> {
  const cancelled = new Set<number>();
  let unanswered: number | undefined;

  for (const entry of branch) {
    if (isContinuation(entry)) {
      unanswered = Date.parse(entry.timestamp);
    } else if (hasRole(entry, "assistant")) {
      unanswered = undefined;
    } else if (isCancellation(entry) && unanswered !== undefined) {
      cancelled.add(unanswered);
    }
  }

  return cancelled;
}

function completedModelId({ context, outcome }: AgentBeforeSettleEvent): string | undefined {
  const reply = context.contextMessages.at(-1);

  return outcome === "completed" && reply?.role === "assistant" && reply.stopReason === "stop"
    ? reply.model
    : undefined;
}

type Decision = Verdict | { readonly push: false; readonly error: string };

async function decide(
  input: ClassifierInput,
  modelId: string,
  continuations: number,
  registry: ExtensionContext["modelRegistry"],
): Promise<Decision> {
  try {
    const verdict = await classifyContinuation(input, modelId, registry);
    const waitingAfterContinuation = continuations !== 0 && WAITING_REASONS.has(verdict.reason);

    return { ...verdict, push: verdict.push && !waitingAfterContinuation };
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
          {
            type: "custom_message",
            customType: MESSAGE_TYPE,
            content: CONTINUATION_MESSAGE,
            display: true,
          },
        ],
        continue: true,
      }
    : { entries: decided };
}

export default function registerContinue(
  pi: Pick<ExtensionAPI, "on" | "registerCommand" | "appendEntry" | "events">,
): void {
  let checkFailed = false;
  let runningSubagents = 0;

  pi.events.on(RUNNING_SUBAGENTS_CHANNEL, (notice) => {
    if (isRunningNotice(notice)) {
      runningSubagents = notice.running;
    }
  });

  const setCheckFailed = (next: boolean, ctx: ExtensionContext): void => {
    if (next !== checkFailed) {
      checkFailed = next;
      ctx.ui.setStatus("continue", next ? CHECK_FAILED_STATUS : undefined);
    }
  };

  const toggle = sessionToggle<ExtensionContext>(pi, {
    name: "continue",
    label: "Automatic continue",
    description: "Turn automatic continue on or off for this session",
    startsOn: false,
    changed: (_enabled, ctx) => {
      setCheckFailed(false, ctx);
    },
  });

  const applies = (modelId: string, ctx: ExtensionContext): boolean =>
    toggle.enabled(ctx.sessionManager) && !ctx.hasPendingMessages() && ctx.model?.id === modelId;

  const showOutcome = (decision: Decision, ctx: ExtensionContext): void => {
    const failed = "error" in decision;

    if (failed && !checkFailed) {
      ctx.ui.notify(`Automatic continue couldn't check this turn: ${decision.error}`, "warning");
    }

    setCheckFailed(failed, ctx);
  };

  pi.on("agent_before_settle", async (event, ctx): Promise<BoundaryResult | undefined> => {
    const modelId = completedModelId(event);

    if (
      modelId === undefined ||
      !supportsModel(modelId) ||
      event.context.pendingMessages.length > 0 ||
      runningSubagents > 0 ||
      !ctx.hasUI ||
      !applies(modelId, ctx)
    ) {
      return undefined;
    }

    const branch = ctx.sessionManager.getBranch();
    const continuations = priorContinuationsIfEligible(branch);

    if (continuations === undefined) {
      return undefined;
    }

    const input = buildClassifierInput(branch, event.entries);

    if (input === undefined) {
      return undefined;
    }

    const decision = await decide(input, modelId, continuations, ctx.modelRegistry);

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
    const cancelled = cancelledContinuationTimes(ctx.sessionManager.getBranch());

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
