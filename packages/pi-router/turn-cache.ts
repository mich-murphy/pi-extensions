import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import { Option, Schema } from "effect";
import { CHOICE_LIFETIME_MS, Decision } from "./contract.ts";
import type { Candidate } from "./contract.ts";

const StoredChoice = Schema.Struct({
  turn: Schema.NonEmptyString,
  decision: Decision,
  chosenAt: Schema.Number,
});

export type StoredChoice = typeof StoredChoice.Type;

const decodeStoredChoice = Schema.decodeUnknownOption(StoredChoice);

function hashedParts(message: Message): ReadonlyArray<unknown> {
  return message.role === "toolResult"
    ? [message.role, message.content, message.toolCallId, message.toolName, message.isError]
    : [message.role, message.content];
}

export function turnKey(options: {
  readonly sessionId: string | undefined;
  readonly virtualModelId: string;
  readonly messages: ReadonlyArray<Message>;
}): string | undefined {
  const { sessionId, virtualModelId, messages } = options;
  const latestUser = messages.findLastIndex((message) => message.role === "user");

  if (sessionId === undefined || sessionId === "" || latestUser === -1) {
    return undefined;
  }

  const hash = createHash("sha256").update(JSON.stringify([sessionId, virtualModelId]));

  for (const message of messages.slice(0, latestUser + 1)) {
    if (message.role !== "system") {
      hash.update("\n").update(JSON.stringify(hashedParts(message)));
    }
  }

  return hash.digest("hex");
}

export function storeChoice(turn: string, decision: Decision, now: number): StoredChoice {
  return { turn, decision, chosenAt: now };
}

export function reusableDecision(options: {
  readonly state: unknown;
  readonly turn: string | undefined;
  readonly candidates: ReadonlyArray<Candidate>;
  readonly now: number;
}): Decision | undefined {
  const stored = Option.getOrUndefined(decodeStoredChoice(options.state));

  if (stored === undefined || stored.turn !== options.turn) {
    return undefined;
  }

  const age = options.now - stored.chosenAt;
  const isFresh = age >= 0 && age < CHOICE_LIFETIME_MS;
  const isAvailable = options.candidates.some(({ id }) => id === stored.decision.candidateId);

  return isFresh && isAvailable ? stored.decision : undefined;
}
