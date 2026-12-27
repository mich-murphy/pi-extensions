import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";
import unattended from "../index";
import type { UnattendedHandlers, UnattendedRegistration } from "../index";

type Command = Parameters<UnattendedRegistration["registerCommand"]>[1];
const COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const ANNOUNCED = "I'm checking the logs now.";

function reply(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
  return {
    role: "assistant",
    api: "offline",
    provider: "offline",
    model: "scripted",
    content,
    stopReason,
    timestamp: 0,
    usage: { ...COST, totalTokens: 0, cost: { ...COST, total: 0 } },
  };
}

const say = (text: string) => reply([{ type: "text", text }]);
const callTool = () =>
  reply([{ type: "toolCall", id: "call", name: "read", arguments: {} }], "toolUse");

function setup(session = SessionManager.inMemory()) {
  const commands = new Map<string, Command>();
  const handlers: Partial<UnattendedHandlers> = {};
  const notify = vi.fn<(message: string, type: "info" | "warning") => void>();
  unattended({
    on: (name: keyof UnattendedHandlers, handler: UnattendedHandlers[keyof UnattendedHandlers]) => {
      Object.assign(handlers, { [name]: handler });
    },
    appendEntry: (customType, data) => {
      session.appendCustomEntry(customType, data);
    },
    registerCommand: (name, options) => {
      commands.set(name, options);
    },
  });
  handlers.session_start?.({ type: "session_start" }, { sessionManager: session });

  return {
    session,
    notify,
    run: async (args: string) =>
      commands.get("unattended")?.handler(args, { sessionManager: session, ui: { notify } }),
    stop: (
      message: AssistantMessage,
      change: { outcome?: "aborted" | "error"; continue?: boolean; signal?: AbortSignal } = {},
    ) => {
      session.appendMessage(message);
      const result = handlers.agent_before_settle?.(
        {
          outcome: change.outcome ?? "completed",
          entries: [],
          continue: change.continue ?? false,
          context: { contextMessages: [message], pendingMessages: [] },
        },
        { signal: change.signal, sessionManager: session },
      );
      for (const entry of result?.entries ?? []) {
        if (entry.type === "custom_message") {
          session.appendCustomMessageEntry(entry.customType, entry.content, entry.display);
        }
      }
      return result?.continue === true;
    },
  };
}

describe("unattended mode", () => {
  test("is off until the user turns it on", async () => {
    const pi = setup();
    expect(pi.stop(say(ANNOUNCED))).toBe(false);
    await pi.run("on");
    expect(pi.notify).toHaveBeenLastCalledWith("Unattended mode is on for this session.", "info");
    expect(pi.stop(say(ANNOUNCED))).toBe(true);
    await pi.run("off");
    expect(pi.stop(say(ANNOUNCED))).toBe(false);
  });

  test.each([
    ["All finished.\n\n[[done]]", false],
    ["Needs your approval.\n[[waiting]]\n", false],
    ["[[done]]", false],
    ["I'll end with [[done]] later.", true],
    ["[[done]]\nOne more check to run.", true],
  ])("after %j, continuing is %s", async (text, continues) => {
    const pi = setup();
    await pi.run("on");
    expect(pi.stop(say(text))).toBe(continues);
  });

  test("gives up after three reminders until there is a tool call or a user message", async () => {
    const pi = setup();
    await pi.run("on");
    const streak = () => [1, 2, 3, 4].map(() => pi.stop(say(ANNOUNCED)));
    expect(streak()).toStrictEqual([true, true, true, false]);
    pi.session.appendMessage(callTool());
    expect(streak()).toStrictEqual([true, true, true, false]);
    pi.session.appendMessage({ role: "user", content: "keep going", timestamp: 0 });
    expect(streak()).toStrictEqual([true, true, true, false]);
  });

  test("leaves failed, aborted, truncated and already continuing runs alone", async () => {
    const pi = setup();
    await pi.run("on");
    expect(pi.stop(say(ANNOUNCED), { outcome: "error" })).toBe(false);
    expect(pi.stop(say(ANNOUNCED), { outcome: "aborted" })).toBe(false);
    expect(pi.stop(say(ANNOUNCED), { signal: AbortSignal.abort() })).toBe(false);
    expect(pi.stop(say(ANNOUNCED), { continue: true })).toBe(false);
    expect(pi.stop(reply([{ type: "text", text: ANNOUNCED }], "length"))).toBe(false);
  });

  test("survives a reload of the same session, but not a new session", async () => {
    const pi = setup();
    await pi.run("on");
    expect(setup(pi.session).stop(say(ANNOUNCED))).toBe(true);
    expect(setup().stop(say(ANNOUNCED))).toBe(false);
  });
});
