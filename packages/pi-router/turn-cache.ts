import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import { VIRTUAL_MODEL_STATE_ENTRY } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Option, Schema } from "effect";
import { CHOICE_LIFETIME_MS, Decision, PROVIDER } from "./contract.ts";
import type { Candidate } from "./contract.ts";

const StoredChoice = Schema.Struct({
  turn: Schema.NonEmptyString,
  decision: Decision,
  chosenAt: Schema.Number,
});

export type StoredChoice = typeof StoredChoice.Type;

const decodeStoredChoice = Schema.decodeUnknownOption(StoredChoice);

const decodeSavedState = Schema.decodeUnknownOption(
  Schema.Struct({
    provider: Schema.Literal(PROVIDER),
    modelId: Schema.String,
    state: StoredChoice,
  }),
);

export function lastDecision(
  branch: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>,
  virtualModelId: string,
): Decision | undefined {
  return branch
    .flatMap((entry) =>
      entry.type === "custom" && entry.customType === VIRTUAL_MODEL_STATE_ENTRY
        ? Option.toArray(decodeSavedState(entry.data))
        : [],
    )
    .findLast(({ modelId }) => modelId === virtualModelId)?.state.decision;
}

function hashedParts(message: Message): ReadonlyArray<unknown> {
  return message.role === "toolResult"
    ? [message.role, message.content, message.toolCallId, message.toolName, message.isError]
    : [message.role, message.content];
}

export function turnKey(options: {
  readonly sessionId: string | undefined;
  readonly virtualModelId: string;
  readonly messages: ReadonlyArray<Message>;
  readonly fromExtensions: ReadonlySet<Message>;
}): string | undefined {
  const { sessionId, virtualModelId, messages, fromExtensions } = options;
  const latestUser = messages.findLastIndex(
    (message) => message.role === "user" && !fromExtensions.has(message),
  );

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
