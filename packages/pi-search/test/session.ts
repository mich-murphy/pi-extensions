import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export function newSession(): SessionManager {
  return SessionManager.inMemory("/repo", { id: "session-a" });
}

export function idAt(session: SessionManager, position: number): string {
  const entry = session.getBranch()[position];

  if (entry === undefined) {
    throw new Error(`no entry at ${position}`);
  }

  return entry.id;
}

export function user(session: SessionManager, text: string): string {
  return session.appendMessage({ role: "user", content: text, timestamp: 0 });
}

export function assistant(
  session: SessionManager,
  text: string,
  calls: ReadonlyArray<Omit<ToolCall, "type">> = [],
): string {
  const message: AssistantMessage = {
    role: "assistant",
    content: [
      ...(text === "" ? [] : [{ type: "text" as const, text }]),
      ...calls.map((call) => ({ type: "toolCall" as const, ...call })),
    ],
    api: "anthropic-messages",
    provider: "test",
    model: "test",
    usage: ZERO_USAGE,
    stopReason: calls.length > 0 ? "toolUse" : "stop",
    timestamp: 0,
  };

  return session.appendMessage(message);
}

export function toolResult(
  session: SessionManager,
  callId: string,
  toolName: string,
  text: string,
  isError = false,
): string {
  return session.appendMessage({
    role: "toolResult",
    toolCallId: callId,
    toolName,
    content: [{ type: "text", text }],
    isError,
    timestamp: 0,
  });
}
