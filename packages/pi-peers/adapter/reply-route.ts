import { samePeer } from "../protocol/identity.js";
import type { PeerRef } from "../protocol/schema.js";
import type { MessageReference } from "./aliases.js";
import type { Taken, TakenIndex } from "./handles.js";

export type ReplyRefusal = { reason: string; expectedScope?: string };

const notTaken = { reason: "replyTo does not match a message you took; check its id." };
const collision = {
  reason: "replyTo matches multiple taken messages; use the alias shown by peers_take.",
};

function rawTarget(
  index: TakenIndex,
  to: PeerRef,
  messageId: string,
  requestedScope: string | undefined,
): Taken | ReplyRefusal {
  const { entries, ambiguous } = index.byMessageId(messageId);

  if (!ambiguous) {
    return entries[0] ?? notTaken;
  }

  if (requestedScope === undefined) {
    return collision;
  }

  const [match, second] = entries.filter(
    (entry) => entry.scopeId === requestedScope && samePeer(entry.peer, to),
  );

  return match !== undefined && second === undefined ? match : collision;
}

function wrongPeer(original: PeerRef, to: PeerRef): ReplyRefusal {
  const restarted = original.machineId === to.machineId && original.sessionId === to.sessionId;

  return {
    reason: restarted
      ? "The session that sent that message has restarted, so a reply cannot reach it. Send it a new update instead."
      : "replyTo is a message from a different session; set to to the handle it came from.",
  };
}

export function resolveReply(
  index: TakenIndex,
  to: PeerRef,
  reference: MessageReference | undefined,
  requestedScope: string | undefined,
): Taken | ReplyRefusal {
  if (reference === undefined) {
    return notTaken;
  }

  const original =
    reference.kind === "taken"
      ? (index.byKey(reference.key) ?? notTaken)
      : rawTarget(index, to, reference.messageId, requestedScope);

  if ("reason" in original) {
    return original;
  }

  if (!samePeer(original.peer, to)) {
    return wrongPeer(original.peer, to);
  }

  if (requestedScope !== undefined && requestedScope !== original.scopeId) {
    return {
      reason: "replyTo uses the scope of the message it answers; omit scope.",
      expectedScope: original.scopeId,
    };
  }

  return original;
}
