import { isDeepStrictEqual } from "node:util";
import type { Message } from "@earendil-works/pi-ai";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext, ModelRouteReason } from "@earendil-works/pi-coding-agent";

export type SessionMessages = Pick<
  ReturnType<ExtensionContext["sessionManager"]["buildSessionProjection"]>,
  "messages"
>;

const ROLES_PI_SENDS_AS_USER = new Set<string>([
  "bashExecution",
  "branchSummary",
  "compactionSummary",
  "custom",
]);

export function messagesNotFromUser(
  messages: ReadonlyArray<Message>,
  session: SessionMessages,
  reason: ModelRouteReason,
): ReadonlySet<Message> {
  const added = convertToLlm(
    session.messages.filter(({ role }) => ROLES_PI_SENDS_AS_USER.has(role)),
  );
  const savedTimesCanDiffer = reason === "direct";

  const notFromUser = new Set(
    messages.filter((message) =>
      added.some(
        (entry) =>
          (savedTimesCanDiffer || entry.timestamp === message.timestamp) &&
          isDeepStrictEqual({ ...entry, timestamp: message.timestamp }, message),
      ),
    ),
  );

  const hasUserMessage = messages.some(
    (message) => message.role === "user" && !notFromUser.has(message),
  );

  return hasUserMessage ? notFromUser : new Set();
}
