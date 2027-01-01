import assert from "node:assert/strict";
import { Value } from "typebox/value";
import type { readHistoryOutput, searchHistoryOutput } from "../history.ts";
import { registerSearch } from "../search.ts";
import type { Handler, SearchRegistration, SessionContext, ToolResult } from "../search.ts";
import { defined, session } from "./history-fixture.ts";

export const toolNames = ["search_history", "read_history"];
export const builtin = ["edit", "read", "bash"];

export function host(manager = session().manager, saveFails = false) {
  const handlers = new Map<string, Handler>();
  const tools = new Map<
    string,
    { definition: object; execute: (params: unknown, callId: string) => Promise<ToolResult> }
  >();
  const notices: Array<[string, string]> = [];
  const changes: Array<Array<string>> = [];
  const queue: Array<() => void> = [];
  let time = 0;
  let tick = 1;
  let branchReads = 0;
  let names = [...builtin];
  let command: Parameters<SearchRegistration["registerCommand"]>[1] | undefined;
  let commandName: string | undefined;
  const ctx = {
    sessionManager: {
      getBranch: () => {
        branchReads++;
        return manager.getBranch();
      },
      getEntries: () => manager.getEntries(),
      getSessionId: () => manager.getSessionId(),
    } satisfies SessionContext["sessionManager"],
    ui: {
      notify: (message: string, level?: string) => {
        notices.push([message, level ?? "unspecified"]);
      },
    },
  };
  const pi: SearchRegistration = {
    registerTool: (definition) => {
      tools.set(definition.name, {
        definition,
        execute: async (params, callId) => {
          assert.ok(
            Value.Check(definition.parameters, params),
            `Invalid ${definition.name} parameters`,
          );
          return definition.execute(callId, params, undefined, undefined, ctx);
        },
      });
    },
    registerCommand: (name, options) => {
      commandName = name;
      command = options;
    },
    on: (name, handler) => {
      handlers.set(name, handler);
    },
    appendEntry: (kind, data) => {
      if (saveFails) {
        throw new Error("disk full");
      }
      manager.appendCustomEntry(kind, data);
    },
    getActiveTools: () => names,
    setActiveTools: (next) => {
      changes.push(next);
      names = next;
    },
  };
  return {
    pi,
    tools,
    notices,
    changes,
    queue,
    scheduler: {
      now: () => {
        const now = time;
        time += tick;
        return now;
      },
      defer: (task: () => void) => {
        queue.push(task);
      },
    },
    tickBy: (ms: number) => {
      tick = ms;
    },
    step: () => {
      const task = queue.shift();
      assert.ok(task);
      task();
    },
    emit: (name: string) => {
      const handler = handlers.get(name);
      assert.ok(handler, name);
      handler(undefined, ctx);
    },
    command: async (args: string) => {
      assert.equal(commandName, "search");
      assert.ok(command);
      return command.handler(args, ctx);
    },
    run: async (name: string, args: unknown, callId = "executing") => {
      const tool = tools.get(name);
      assert.ok(tool, name);
      return tool.execute(args, callId);
    },
    reads: () => branchReads,
    commandDescription: () => defined(command).description,
  };
}

export function load(manager: ReturnType<typeof session>["manager"], saveFails = false) {
  const driver = host(manager, saveFails);
  registerSearch(driver.pi, driver.scheduler);
  return driver;
}

export function historyTools(manager: ReturnType<typeof session>["manager"]) {
  const { run } = load(manager);
  return {
    search: async (params: Parameters<typeof searchHistoryOutput>[1], callId?: string) => {
      const { content, structuredContent } = await run("search_history", params, callId);
      assert.ok("hits" in structuredContent);
      return { text: defined(content[0]).text, data: structuredContent };
    },
    read: async (params: Parameters<typeof readHistoryOutput>[1]) => {
      const { content, structuredContent } = await run("read_history", params);
      assert.ok("parts" in structuredContent);
      return { text: defined(content[0]).text, data: structuredContent };
    },
  };
}
