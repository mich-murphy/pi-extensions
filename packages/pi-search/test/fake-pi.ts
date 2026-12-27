import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { SearchRegistration, SessionContext } from "../search.ts";
import { assistant, newSession, user } from "./session.ts";

const HISTORY_SOURCE = Type.Union([
  Type.Literal("user"),
  Type.Literal("assistant"),
  Type.Literal("tool_call"),
  Type.Literal("tool_result"),
  Type.Literal("user_bash"),
  Type.Literal("custom"),
  Type.Literal("summary"),
]);

export const EXPECTED_SEARCH_OUTPUT = Type.Object({
  total: Type.Number(),
  hits: Type.Array(
    Type.Object({
      id: Type.String(),
      source: HISTORY_SOURCE,
      tool: Type.Optional(Type.String()),
      isError: Type.Optional(Type.Boolean()),
      timestamp: Type.String(),
      beforeCompaction: Type.Boolean(),
      score: Type.Number(),
      excerpt: Type.String(),
    }),
  ),
  error: Type.Optional(Type.String()),
});

export const EXPECTED_READ_OUTPUT = Type.Object({
  found: Type.Boolean(),
  parts: Type.Array(
    Type.Object({
      id: Type.String(),
      source: HISTORY_SOURCE,
      tool: Type.Optional(Type.String()),
      isError: Type.Optional(Type.Boolean()),
      timestamp: Type.String(),
      beforeCompaction: Type.Boolean(),
      text: Type.String(),
      truncated: Type.Boolean(),
    }),
  ),
  truncated: Type.Boolean(),
});

type Registered = Parameters<SearchRegistration["registerTool"]>[0];
type Command = Parameters<SearchRegistration["registerCommand"]>[1];
type AnyHandler = (event: unknown, ctx: SessionContext) => void;

export function fakePi(session: SessionManager, initial: ReadonlyArray<string> = ["read", "bash"]) {
  const tools = new Map<string, Registered>();
  const commands = new Map<string, Command>();
  const handlers = new Map<string, Array<AnyHandler>>();
  const notices: Array<{ readonly message: string; readonly level: string | undefined }> = [];
  let active = [...initial];
  let failSave = false;
  const on = (name: string, handler: AnyHandler): void => {
    handlers.set(name, [...(handlers.get(name) ?? []), handler]);
  };
  const pi: SearchRegistration = {
    registerTool: (tool) => {
      tools.set(tool.name, tool);
    },
    registerCommand: (name, options) => {
      commands.set(name, options);
    },
    appendEntry: (customType, data) => {
      if (failSave) {
        throw new Error("synthetic disk failure");
      }
      session.appendCustomEntry(customType, data);
    },
    on,
    getActiveTools: () => [...active],
    setActiveTools: (names) => {
      active = [...names];
    },
  };

  return {
    pi,
    tools,
    notices,
    active: () => active,
    failSaves: (fail: boolean) => {
      failSave = fail;
    },
    emit: (name: string, ctx?: SessionContext) => {
      for (const handler of handlers.get(name) ?? []) {
        handler({ type: name }, ctx ?? { sessionManager: session });
      }
    },
    command: async (args: string) => {
      await commands.get("search")?.handler(args, {
        sessionManager: session,
        ui: {
          notify: (message, level) => {
            notices.push({ message, level });
          },
        },
      });
    },
  };
}

export function manualScheduler() {
  const queue: Array<() => void> = [];
  let clock = 0;

  return {
    scheduler: {
      now: () => {
        clock += 3;
        return clock;
      },
      defer: (task: () => void) => {
        queue.push(task);
      },
    },
    runAll: () => {
      let ran = 0;
      for (let task = queue.shift(); task !== undefined; task = queue.shift()) {
        task();
        ran += 1;
      }
      return ran;
    },
  };
}

export function compacted() {
  const session = newSession();
  user(session, "The build cache lives at /nix/var/cache.");
  const kept = user(session, "Carry on.");
  assistant(session, "Carrying on.");
  session.appendCompaction("Summary.", kept, 100);

  return session;
}
