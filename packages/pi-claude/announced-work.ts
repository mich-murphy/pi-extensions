import type {
  AgentBeforeSettleEvent,
  BoundaryResult,
  ExtensionContext,
  ProjectedSessionEntry,
} from "@earendil-works/pi-coding-agent";
import { isClaudeProvider } from "./provider-id";

const CHECK_TYPE = "claude-announced-work";

const CHECK_TEXT =
  "Did your last message say you were doing, or about to do, something that you haven't started? If so, do it now. Otherwise reply with only: Done.";

const ENDING_LENGTH = 900;

const ANNOUNCEMENTS = [
  /\bI(?:['’]m| am) (?:now |currently |also )?(?!waiting|not|holding|stopping|happy|unsure|confident|asking|leaving|recommending|assuming|treating|keeping|dropping)\w+ing\b/iu,
  /\b(?:next|now|first),? I(?:['’]ll|['’]m| will)\b/iu,
  /\bI(?:['’]ll| will) (?:now|next|start|continue|go back)\b/iu,
];

export type SettlingRun = Pick<
  AgentBeforeSettleEvent,
  "entries" | "context" | "outcome" | "continue"
>;

function announcesWork(text: string): boolean {
  const prose = text
    .replaceAll(/```.*?```/gsu, "")
    .replaceAll(/`[^`\n]*`/gu, "CODE")
    .replaceAll(/https?:\/\/\S+/gu, "URL");

  const ending = prose.slice(-ENDING_LENGTH);

  return !prose.includes("?") && ANNOUNCEMENTS.some((pattern) => pattern.test(ending));
}

function claudeReply(entry: ProjectedSessionEntry | undefined): string | undefined {
  const message = entry?.messages.at(-1);

  if (
    message?.role !== "assistant" ||
    message.stopReason !== "stop" ||
    !isClaudeProvider(message.provider)
  ) {
    return undefined;
  }

  return message.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim();
}

function isCheck(entry: ProjectedSessionEntry | undefined): entry is ProjectedSessionEntry {
  return (
    entry?.sourceEntry.type === "custom_message" && entry.sourceEntry.customType === CHECK_TYPE
  );
}

export function createAnnouncedWorkCheck() {
  let checked = false;

  return {
    settled(): void {
      checked = false;
    },
    beforeSettle(
      event: SettlingRun,
      ctx: Pick<ExtensionContext, "hasUI">,
    ): BoundaryResult | undefined {
      const visible = event.context.contextEntries.filter(({ messages }) => messages.length > 0);
      const [previous, last] = [visible.at(-2), visible.at(-1)];
      const reply = claudeReply(last);

      if (event.outcome !== "completed" || last === undefined || reply === undefined) {
        return undefined;
      }

      if (isCheck(previous) && /^done\.?$/iu.test(reply)) {
        return {
          entries: [
            ...event.entries,
            { type: "context_edit", targetId: previous.sourceEntry.id, replacement: null },
            { type: "context_edit", targetId: last.sourceEntry.id, replacement: null },
          ],
        };
      }

      if (checked || !ctx.hasUI || event.continue || !announcesWork(reply)) {
        return undefined;
      }

      checked = true;

      return {
        entries: [
          ...event.entries,
          { type: "custom_message", customType: CHECK_TYPE, content: CHECK_TEXT, display: true },
        ],
        continue: true,
      };
    },
  };
}
