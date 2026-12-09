import { samePeer } from "../protocol/identity.js";
import type { PeerRef } from "../protocol/schema.js";
import type { Taken } from "./handles.js";

export type TakenReplyRefusal =
  | { kind: "not_taken" | "wrong_peer" | "restarted" }
  | { kind: "scope"; expectedScope: string };

function wrongPeer(original: PeerRef, to: PeerRef): TakenReplyRefusal {
  const restarted = original.machineId === to.machineId && original.sessionId === to.sessionId;

  return { kind: restarted ? "restarted" : "wrong_peer" };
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
