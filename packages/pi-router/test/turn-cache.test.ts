import type { Message } from "@earendil-works/pi-ai";
import { convertToLlm, SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import type { Candidate } from "../contract.ts";
import { reusableDecision, storeChoice, turnKey } from "../turn-cache.ts";
import { messagesNotFromUser } from "../user-messages.ts";

const HOUR = 3_600_000;
const DECISION = { candidateId: "p/m", reason: "because" };

const CANDIDATE: Candidate = {
  id: "p/m",
  routeId: "p/m",
  providerId: "p",
  upstreamModel: "m",
  billing: "byok",
  api: "x",
  name: "M",
  reasoning: false,
  input: ["text"],
  supportsImages: false,
  supportsReasoning: false,
  contextWindow: 1,
  maxTokens: 1,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function user(text: string): Message {
  return { role: "user", content: text, timestamp: 1 };
}

function key(
  messages: ReadonlyArray<Message>,
  sessionId: string | undefined = "s",
  notFromUser: ReadonlySet<Message> = new Set(),
): string | undefined {
  return turnKey({ sessionId, virtualModelId: "auto", messages, notFromUser });
}

function sessionKey(session: SessionManager): string | undefined {
  const projection = session.buildSessionProjection();
  const messages = convertToLlm(projection.messages);

  return key(messages, "s", messagesNotFromUser(messages, projection, "user"));
}

function startedSession(): { session: SessionManager; first: string; second: string } {
  const session = SessionManager.inMemory("/repo", { id: "s" });
  const first = session.appendMessage({ role: "user", content: "one", timestamp: 1 });
  const second = session.appendMessage({ role: "user", content: "two", timestamp: 2 });

  return { session, first, second };
}

function reuse(overrides: Partial<Parameters<typeof reusableDecision>[0]>) {
  return reusableDecision({
    state: storeChoice("turn", DECISION, 1000),
    turn: "turn",
    candidates: [CANDIDATE],
    now: 1000,
    ...overrides,
  });
}

describe("turnKey", () => {
  test("starts a turn for each user message, including image-only ones", () => {
    const image: Message = {
      role: "user",
      content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
      timestamp: 2,
    };

    const otherImage: Message = {
      role: "user",
      content: [{ type: "image", data: "BBBB", mimeType: "image/png" }],
      timestamp: 2,
    };

    const keys = [[user("a")], [user("a"), user("a")], [user("a"), image], [user("a"), otherImage]];

    expect(new Set(keys.map((messages) => key(messages))).size).toBe(4);
  });

  test("keeps sessions and virtual models apart", () => {
    const messages = [user("a")];
    const notFromUser = new Set<Message>();

    const keys = [
      turnKey({ sessionId: "s", virtualModelId: "auto", messages, notFromUser }),
      turnKey({ sessionId: "t", virtualModelId: "auto", messages, notFromUser }),
      turnKey({ sessionId: "s", virtualModelId: "other", messages, notFromUser }),
    ];

    expect(new Set(keys).size).toBe(3);
  });

  test("ignores system messages and message timestamps", () => {
    const system: Message = { role: "system", content: "changed prompt", timestamp: 5 };

    expect(key([system, { ...user("a"), timestamp: 9 }, system])).toBe(key([user("a")]));
  });

  test("sees a difference beyond the 64,000-unit cut", () => {
    const long = "x".repeat(70_000);

    expect(key([user(`${long}a`)])).not.toBe(key([user(`${long}b`)]));
  });

  test("gives no key without a session ID or a user message", () => {
    const messages = [user("a")];

    expect(
      turnKey({
        sessionId: undefined,
        virtualModelId: "auto",
        messages,
        notFromUser: new Set(),
      }),
    ).toBeUndefined();
    expect(key([user("a")], "")).toBeUndefined();
    expect(key([{ role: "system", content: "a", timestamp: 0 }])).toBeUndefined();
  });

  test("starts a new turn after Pi compacts earlier messages", () => {
    const { session, second } = startedSession();
    const before = sessionKey(session);
    session.appendCompaction("summary", second, 10);

    expect(sessionKey(session)).not.toBe(before);
  });

  test("starts a new turn after a context edit changes an earlier message", () => {
    const { session, first } = startedSession();
    const before = sessionKey(session);
    session.appendContextEdit(first, null);

    expect(sessionKey(session)).not.toBe(before);
  });

  test("keeps the turn when an extension adds a message", () => {
    const { session } = startedSession();
    const before = sessionKey(session);
    session.appendCustomMessageEntry("note", "two", false);

    expect(sessionKey(session)).toBe(before);
  });

  test("keeps the turn when the user runs a command with !", () => {
    const { session } = startedSession();
    const before = sessionKey(session);
    session.appendMessage({
      role: "bashExecution",
      command: "echo hello",
      output: "hello",
      exitCode: 0,
      cancelled: false,
      truncated: false,
      timestamp: 3,
    });

    expect(sessionKey(session)).toBe(before);
  });

  test("still tells turns apart by an extension's message before the user's", () => {
    const { session } = startedSession();
    const { session: noted } = startedSession();
    noted.appendCustomMessageEntry("note", "context", false);

    for (const each of [session, noted]) {
      each.appendMessage({ role: "user", content: "three", timestamp: 3 });
    }

    expect(sessionKey(noted)).not.toBe(sessionKey(session));
  });

  test("uses an extension's message when the user has written none", () => {
    const session = SessionManager.inMemory("/repo", { id: "s" });
    session.appendCustomMessageEntry("note", "start", true);

    expect(sessionKey(session)).toBeDefined();
  });

  test("stays the same when Pi stores router state on the branch", () => {
    const { session } = startedSession();
    const before = sessionKey(session);
    session.appendCustomEntry("pi.virtual-model-state", { state: 1 });

    expect(sessionKey(session)).toBe(before);
  });
});

describe("reusableDecision", () => {
  test("reuses a choice after a JSON round trip", () => {
    const saved = JSON.stringify(storeChoice("turn", DECISION, 1000));
    const state: unknown = JSON.parse(saved);

    expect(reuse({ state })).toStrictEqual(DECISION);
  });

  test("expires one hour after the choice, however often it was used", () => {
    const state = storeChoice("turn", DECISION, 1000);

    expect(reuse({ state, now: 1000 + HOUR / 2 })).toStrictEqual(DECISION);
    expect(reuse({ state, now: 1000 + HOUR - 1 })).toStrictEqual(DECISION);
    expect(reuse({ state, now: 1000 + HOUR })).toBeUndefined();
  });

  test("runs the rule again for another turn, or when there is no turn", () => {
    expect(reuse({ turn: "other" })).toBeUndefined();
    expect(reuse({ turn: undefined })).toBeUndefined();
  });

  test("runs the rule again when the chosen model is no longer available", () => {
    expect(reuse({ candidates: [{ ...CANDIDATE, id: "p/other" }] })).toBeUndefined();
  });

  test("runs the rule again when the clock moved backwards", () => {
    expect(reuse({ now: 999 })).toBeUndefined();
  });

  test.each([[undefined], [null], ["text"], [{ turn: "turn" }]])(
    "ignores stored state it cannot read: %j",
    (state) => {
      expect(reuse({ state })).toBeUndefined();
    },
  );
});
