import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BridgeEvent, TokenUsage } from "./bridge";

const CHECK_TEXT =
  "Did your last message say you were doing, or about to do, something that you haven't started? If so, do it now. Otherwise reply with only: Done.";

const ENDING_LENGTH = 900;

const ANNOUNCEMENTS = [
  /\bI(?:['’]m| am) (?:now |currently |also )?(?!waiting|not|holding|stopping|happy|unsure|confident|asking|leaving|recommending|assuming|treating|keeping|dropping)\w+ing\b/iu,
  /\b(?:next|now|first),? I(?:['’]ll|['’]m| will)\b/iu,
  /\bI(?:['’]ll| will) (?:now|next|start|continue|go back)\b/iu,
];

function announcesWork(text: string): boolean {
  const prose = text
    .replaceAll(/```.*?```/gsu, "")
    .replaceAll(/`[^`\n]*`/gu, "CODE")
    .replaceAll(/https?:\/\/\S+/gu, "URL");

  const ending = prose.slice(-ENDING_LENGTH);

  return !prose.includes("?") && ANNOUNCEMENTS.some((pattern) => pattern.test(ending));
}

export type AnnouncedWorkCheck = {
  readonly started: (
    ctx: Pick<ExtensionContext, "hasUI"> &
      Partial<Pick<ExtensionContext, "hasPendingMessages">> & {
        readonly sessionManager?: Pick<ExtensionContext["sessionManager"], "getSessionId">;
      },
  ) => void;
  readonly settled: () => void;
  readonly question: (reply: string, sessionId: string | undefined) => string | undefined;
};

export function createAnnouncedWorkCheck(): AnnouncedWorkCheck {
  let interactive:
    | { readonly id: string; readonly ctx: Parameters<AnnouncedWorkCheck["started"]>[0] }
    | undefined;
  let checked = false;

  return {
    started: (ctx) => {
      const id = ctx.hasUI ? ctx.sessionManager?.getSessionId() : undefined;
      interactive = id === undefined ? undefined : { id, ctx };
      checked = false;
    },
    settled: () => {
      checked = false;
    },
    question: (reply, sessionId) => {
      if (
        checked ||
        interactive === undefined ||
        sessionId !== interactive.id ||
        !announcesWork(reply) ||
        interactive.ctx.hasPendingMessages?.() === true
      ) {
        return undefined;
      }

      checked = true;

      return CHECK_TEXT;
    },
  };
}

async function* answerToCheck(events: AsyncIterable<BridgeEvent>): AsyncGenerator<BridgeEvent> {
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

  const finished = end?.type === "done" && end.reason === "stop";
  const answer = text.trim();

  if (finished && answer !== "" && !/^done\.?$/iu.test(answer)) {
    yield { type: "text_delta", text: `\n\n${answer}` };
  }

  if (end?.type === "tool_calls") {
    yield end;
  }
}

export async function* finishAnnouncedWork(
  events: AsyncIterable<BridgeEvent>,
  ask: (reply: string) => AsyncIterable<BridgeEvent> | undefined,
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
    yield* answerToCheck(answer);
    yield { type: "done", reason: "stop" };
  }
}
