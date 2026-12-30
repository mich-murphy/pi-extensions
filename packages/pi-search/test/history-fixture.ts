import { SessionManager } from "@earendil-works/pi-coding-agent";

export function session(...texts: Array<string>) {
  const manager = SessionManager.inMemory("/repo", { id: "history-session" });
  const ids = texts.map((text) => user(manager, text));
  return { manager, ids };
}

export function user(manager: SessionManager, content: string) {
  return manager.appendMessage({ role: "user", content, timestamp: 0 });
}

export function toolResult(
  manager: SessionManager,
  toolCallId: string,
  toolName: string,
  text: string,
  isError = false,
) {
  return manager.appendMessage({
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError,
    timestamp: 0,
  });
}

export function heading(id: string, timestamp: string, label = "user", beforeCompaction = false) {
  return `[${id}] ${label} ${timestamp.slice(0, 16).replace("T", " ")}${beforeCompaction ? " · before compaction" : ""}`;
}

export function defined<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error("Missing fixture value");
  }
  return value;
}
