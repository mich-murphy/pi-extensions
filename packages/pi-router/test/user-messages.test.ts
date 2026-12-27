import type { Message } from "@earendil-works/pi-ai";
import { convertToLlm, SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { messagesNotFromUser } from "../user-messages.ts";

function sessionWithNote() {
  const session = SessionManager.inMemory("/repo", { id: "s" });
  session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "my question" }],
    timestamp: 1,
  });
  session.appendCustomMessageEntry("note", "a note", false);
  const projection = session.buildSessionProjection();
  const messages = convertToLlm(projection.messages);
  const later: ReadonlyArray<Message> = messages.map((message) => ({
    ...message,
    timestamp: message.timestamp + 1,
  }));

  return { projection, messages, later };
}

describe("messagesNotFromUser", () => {
  test("finds a note that an extension added", () => {
    const { projection, messages } = sessionWithNote();

    expect([...messagesNotFromUser(messages, projection, "user")]).toStrictEqual([messages.at(-1)]);
  });

  test("finds it in a direct request, where saved times can differ", () => {
    const { projection, later } = sessionWithNote();

    expect([...messagesNotFromUser(later, projection, "direct")]).toStrictEqual([later.at(-1)]);
  });

  test("keeps a user message that repeats a note's text", () => {
    const { projection, later } = sessionWithNote();

    expect(messagesNotFromUser(later, projection, "user").size).toBe(0);
  });

  test("finds a compaction summary", () => {
    const session = SessionManager.inMemory("/repo", { id: "s" });
    session.appendMessage({ role: "user", content: "one", timestamp: 1 });
    const second = session.appendMessage({ role: "user", content: "two", timestamp: 2 });
    session.appendCompaction("what happened before", second, 10);
    const projection = session.buildSessionProjection();
    const messages = convertToLlm(projection.messages);

    expect(messages).toHaveLength(2);
    expect([...messagesNotFromUser(messages, projection, "user")]).toStrictEqual([messages[0]]);
  });

  test("finds a branch summary", () => {
    const session = SessionManager.inMemory("/repo", { id: "s" });
    const first = session.appendMessage({ role: "user", content: "one", timestamp: 1 });
    session.appendMessage({ role: "user", content: "two", timestamp: 2 });
    session.branchWithSummary(first, "what happened there");
    const projection = session.buildSessionProjection();
    const messages = convertToLlm(projection.messages);

    expect([...messagesNotFromUser(messages, projection, "user")]).toStrictEqual([messages.at(-1)]);
  });
});
