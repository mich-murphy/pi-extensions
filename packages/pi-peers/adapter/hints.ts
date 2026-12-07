const STATUS = "Ask the user to run `/peers status`.";

const busy = new Map([
  [
    "inbox",
    "Their inbox is full. Do not retry in a loop; wait for them to reply or catch up, then send once.",
  ],
  ["receipts", "The receiver is tracking too many messages; try again later."],
  ["relations", "The receiver is tracking too many messages; try again later."],
  ["operations", "This session is busy with other peer requests; retry once."],
]);

const reasons = new Map(
  Object.entries({
    forbidden: "The peers configuration does not allow this. Do not retry.",
    no_route:
      "That session runtime is not reachable now: it may have restarted or closed. Call peers_list; if the session is listed again, use its entry.",
    link_down:
      "The link to that machine is down; the session may still exist. Try later, or wait for replies with peers_take and waitSeconds.",
    unavailable: `Peers is not connected, or that scope is not available to this session. ${STATUS}`,
    protocol_error: `The peers gateway sent an invalid reply. ${STATUS}`,
    cancelled: "The request was cancelled.",
    invalid_input:
      "The arguments were rejected before anything was sent. Check them and the configured scopes.",
    delivery_too_large: "The message is too large. Shorten it and send again.",
    expired:
      "It ran out of time on the way and was dropped before reaching their inbox. Try again once.",
    invalid_correlation: "replyTo does not match a message from that session runtime.",
    id_conflict: "Internal error: message id conflict. Report this to the user.",
  }),
);

export function failureHint(code: string, resource?: string): string {
  if (code === "overloaded") {
    return busy.get(resource ?? "operations") ?? "The receiver is overloaded; try again later.";
  }

  return reasons.get(code) ?? `The request failed (${code}).`;
}

export type HintOutcome = {
  tag: string;
  code?: string;
  resource?: string;
};

export type SendTarget = {
  machine: string;
  scopeId: string;
  local: boolean;
  joined: boolean;
  answer: boolean;
};

function refusalHint(to: SendTarget): string {
  if (!to.joined) {
    return `This session has not joined scope ${to.scopeId}. Do not retry; tell the user, who can use \`/peers status\` to choose a joined scope.`;
  }

  if (to.local) {
    return `This machine's peers configuration does not grant \`push\` in scope ${to.scopeId}. Do not retry; tell the user, who can turn it on under Permissions in \`/peers setup\`.`;
  }

  if (to.answer) {
    return `${to.machine} refused it: the tailnet policy does not grant this machine \`push\` on ${to.machine} in scope ${to.scopeId}, and either does not grant \`reply\` or the message it answers has no open reply window (one reply and at most 8 updates, within 600 seconds of being sent). Do not retry; tell the user.`;
  }

  return `${to.machine} refused it: the tailnet policy does not grant this machine \`push\` on ${to.machine} in scope ${to.scopeId}, so at most a reply to a message that session sent you can go through. Do not retry; tell the user, who can add \`push\` to the grant or pass the message on.`;
}

const SAFE = new Set(["no_route", "link_down", "expired"]);

export function sendHint(outcome: HintOutcome, to: SendTarget): string {
  if (outcome.tag === "admitted") {
    return "Delivered to their inbox; not yet read, accepted or done.";
  }

  if (outcome.tag === "unknown") {
    return "It may have arrived. Do not send it as a new message. To retry within 8 minutes, repeat the call unchanged with retryOf set to this id.";
  }

  if (outcome.code === "link_down") {
    return `Not delivered. The link to ${to.machine} is down; the session may still exist. Sending again cannot duplicate it; try later, or wait for replies with peers_take and waitSeconds.`;
  }

  if (outcome.code === "forbidden") {
    return `Not delivered. ${refusalHint(to)}`;
  }

  const hint = failureHint(outcome.code ?? "unavailable", outcome.resource);

  return SAFE.has(outcome.code ?? "")
    ? `Not delivered. ${hint} Sending again cannot duplicate it.`
    : `Not delivered. ${hint}`;
}
