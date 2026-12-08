import { samePeer } from "../protocol/identity.js";
import type { PeerRef } from "../protocol/schema.js";
import type { Taken, TakenIndex } from "./handles.js";

export type TakenReplyRefusal =
  | { kind: "not_taken" | "wrong_peer" | "restarted" }
  | { kind: "scope"; expectedScope: string };

const collision = { kind: "collision" } as const;
export type ReplyRefusal = TakenReplyRefusal | typeof collision;

function rawTarget(
  index: TakenIndex,
  to: PeerRef,
  messageId: string,
  requestedScope: string,
): Taken | typeof collision | undefined {
  const { entries, ambiguous } = index.byMessageId(messageId);

  if (!ambiguous) {
    return entries[0];
  }

  const [match, second] = entries.filter(
    (entry) => entry.scopeId === requestedScope && samePeer(entry.peer, to),
  );

  return match !== undefined && second === undefined ? match : collision;
}

function wrongPeer(original: PeerRef, to: PeerRef): TakenReplyRefusal {
  const restarted = original.machineId === to.machineId && original.sessionId === to.sessionId;

  return { kind: restarted ? "restarted" : "wrong_peer" };
}

export function resolveRawReply(
  index: TakenIndex,
  to: PeerRef,
  messageId: string,
  requestedScope: string,
): Taken | ReplyRefusal {
  const original = rawTarget(index, to, messageId, requestedScope);
  return original !== undefined && "kind" in original
    ? original
    : checkTakenReply(original, to, requestedScope);
}

export function checkTakenReply(
  original: Taken | undefined,
  to: PeerRef,
  requestedScope: string | undefined,
): Taken | TakenReplyRefusal {
  if (original === undefined) {
    return { kind: "not_taken" };
  }

  if (!samePeer(original.peer, to)) {
    return wrongPeer(original.peer, to);
  }

  if (requestedScope !== undefined && requestedScope !== original.scopeId) {
    return {
      kind: "scope",
      expectedScope: original.scopeId,
    };
  }

  return original;
}
