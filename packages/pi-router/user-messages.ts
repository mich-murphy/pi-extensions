import { isDeepStrictEqual } from "node:util";
import type { Message } from "@earendil-works/pi-ai";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type SessionMessages = Pick<
  ReturnType<ExtensionContext["sessionManager"]["buildSessionProjection"]>,
  "messages"
>;

export function messagesFromExtensions(
  messages: ReadonlyArray<Message>,
  session: SessionMessages,
): ReadonlySet<Message> {
  const added = convertToLlm(session.messages.filter(({ role }) => role === "custom"));

  const fromExtensions = new Set(
    messages.filter((message) =>
      added.some(
        (entry) => entry.timestamp === message.timestamp && isDeepStrictEqual(entry, message),
      ),
    ),
  );

  const hasOtherUserMessage = messages.some(
    (message) => message.role === "user" && !fromExtensions.has(message),
  );

  return hasOtherUserMessage ? fromExtensions : new Set();
}
