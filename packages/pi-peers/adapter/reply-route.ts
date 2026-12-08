import { samePeer } from "../protocol/identity.js";
import type { PeerRef } from "../protocol/schema.js";
import type { MessageReference } from "./aliases.js";
import type { Taken, TakenIndex } from "./handles.js";

export type ReplyRefusal =
  | { kind: "not_taken" | "collision" | "wrong_peer" | "restarted" }
  | { kind: "scope"; expectedScope: string };

const notTaken = { kind: "not_taken" } as const;
const collision = { kind: "collision" } as const;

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

  return { kind: restarted ? "restarted" : "wrong_peer" };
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

  if ("kind" in original) {
    return original;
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
