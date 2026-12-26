import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BridgeEvent, TokenUsage } from "./bridge";
import type { SdkRunError } from "./sdk/errors";
import { isLimitStop } from "./sdk/plan-limits";

const CHECK_TEXT =
  "Did your last message say you were doing, or about to do, something that you haven't started? If so, do it now. Otherwise reply with only: Done.";

const ENDING_LENGTH = 900;

const ANNOUNCEMENTS = [
  /\bI(?:['’]m| am) (?:now |currently |also )?(?!waiting|not|holding|stopping|happy|unsure|confident|asking|leaving|recommending|assuming|treating|keeping|dropping)\w+ing\b/iu,
  /\b(?:next|now|first),? I(?:['’]ll| will)\b(?! (?:wait|not|leave|hold|stop)\b)/iu,
  /\bI(?:['’]ll| will) (?:now|next|start|continue|go back)\b(?! (?:wait|not|leave|hold|stop)\b)/iu,
];

function announcesWork(text: string): boolean {
  const prose = text
    .replaceAll(/```.*?```/gsu, "")
    .replaceAll(/`[^`\n]*`/gu, "CODE")
    .replaceAll(/https?:\/\/\S+/gu, "URL");

  const ending = prose.slice(-ENDING_LENGTH);

  return !prose.includes("?") && ANNOUNCEMENTS.some((pattern) => pattern.test(ending));
}

type Entry = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>[number];

function isUserMessage(entry: Entry): boolean {
  return entry.type === "message" && entry.message.role === "user";
}

function isReply(entry: Entry): boolean {
  return (
    entry.type === "message" &&
    (entry.message.role === "assistant" || entry.message.role === "toolResult")
  );
}

function latestPrompt(branch: ReadonlyArray<Entry>): string | undefined {
  const end =
    branch.findLastIndex((entry) => entry.type === "custom_message" || isUserMessage(entry)) + 1;
  const start = branch.slice(0, end).findLastIndex((entry) => isReply(entry)) + 1;

  return branch.slice(start, end).findLast((entry) => isUserMessage(entry))?.id;
}

export type AnnouncedWorkCheck = {
  readonly started: (
    ctx: Pick<ExtensionContext, "hasUI"> &
      Partial<Pick<ExtensionContext, "hasPendingMessages">> & {
        readonly ui: Pick<ExtensionContext["ui"], "notify">;
        readonly sessionManager?: Pick<
          ExtensionContext["sessionManager"],
          "getBranch" | "getSessionId"
        >;
      },
  ) => void;
  readonly question: (reply: string, sessionId: string | undefined) => string | undefined;
  readonly isOvertaken: () => boolean;
  readonly failed: (error: SdkRunError) => void;
};

export function createAnnouncedWorkCheck(): AnnouncedWorkCheck {
  let interactive:
    | { readonly id: string; readonly ctx: Parameters<AnnouncedWorkCheck["started"]>[0] }
    | undefined;
  let checkedPrompt: string | undefined;

  const isOvertaken = (): boolean => interactive?.ctx.hasPendingMessages?.() === true;

  return {
    started: (ctx) => {
      const id = ctx.hasUI ? ctx.sessionManager?.getSessionId() : undefined;
      interactive = id === undefined ? undefined : { id, ctx };
    },
    question: (reply, sessionId) => {
      if (
        interactive === undefined ||
        sessionId !== interactive.id ||
        !announcesWork(reply) ||
        isOvertaken()
      ) {
        return undefined;
      }

      const prompt = latestPrompt(interactive.ctx.sessionManager?.getBranch() ?? []);

      if (prompt === undefined || prompt === checkedPrompt) {
        return undefined;
      }

      checkedPrompt = prompt;

      return CHECK_TEXT;
    },
    isOvertaken,
    failed: (error) => {
      if (isLimitStop(error)) {
        interactive?.ctx.ui.notify(error.message, "warning");
      }
    },
  };
}

async function* answerToCheck(
  events: AsyncIterable<BridgeEvent>,
  { isWanted, failed }: Parameters<typeof finishAnnouncedWork>[2],
): AsyncGenerator<BridgeEvent> {
  let text = "";
  let usage: TokenUsage | undefined;
  let end: BridgeEvent | undefined;

  try {
    for await (const event of events) {
      if (event.type === "text_delta") {
        text += event.text;
      } else if (event.type === "usage") {
        ({ usage } = event);
      } else {
        end = event;
      }
    }
  } catch {
    end = undefined;
  }

  if (usage !== undefined) {
    yield { type: "check_usage", usage };
  }

  if (end?.type === "failed") {
    failed(end.error);
  }

  if (!isWanted()) {
    return;
  }

  const answer = text.trim();

  if (end?.type === "tool_calls") {
    yield end;
  } else if (
    end?.type === "done" &&
    end.reason === "stop" &&
    answer !== "" &&
    !/^done\.?$/iu.test(answer)
  ) {
    yield { type: "text_delta", text: `\n\n${answer}` };
  }
}

export async function* finishAnnouncedWork(
  events: AsyncIterable<BridgeEvent>,
  ask: (reply: string) => AsyncIterable<BridgeEvent> | undefined,
  outcome: {
    readonly isWanted: () => boolean;
    readonly failed: (error: SdkRunError) => void;
  },
): AsyncGenerator<BridgeEvent> {
  let reply = "";
  let answer: AsyncIterable<BridgeEvent> | undefined;

  for await (const event of events) {
    if (event.type === "text_delta") {
      reply += event.text;
    }

    answer = event.type === "done" && event.reason === "stop" ? ask(reply) : undefined;

    if (answer !== undefined) {
      break;
    }

    yield event;
  }

  if (answer !== undefined) {
    if (outcome.isWanted()) {
      yield* answerToCheck(answer, outcome);
    }

    yield { type: "done", reason: "stop" };
  }
}
