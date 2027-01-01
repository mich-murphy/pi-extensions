import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import registerClaudeProvider from "../../index";
import type { ClaudeContext, ClaudeEvents, ClaudeHandlers, ClaudeRegistration } from "../../index";
import { assertInWorkspace } from "./workspace";
import type { Workspace } from "./workspace";

function claudeHost() {
  const providers = new Map<string, ProviderConfig>();
  const commands = new Map<string, Parameters<ClaudeRegistration["registerCommand"]>[1]>();
  const hooks: Partial<ClaudeHandlers> = {};
  const toolNames: Array<string> = [];
  const promptSections: Array<Readonly<Record<string, string>>> = [];
  const events: Array<{ channel: string; data: unknown }> = [];
  const notices: Array<{ text: string; level: Parameters<ClaudeContext["ui"]["notify"]>[1] }> = [];
  const ctx: ClaudeContext = {
    hasUI: true,
    ui: { notify: (text, level) => notices.push({ text, level }) },
  };
  registerClaudeProvider({
    registerProvider: (name, config) => void providers.set(name, config),
    registerCommand: (name, command) => void commands.set(name, command),
    registerTool: (tool) => void toolNames.push(tool.name),
    events: { emit: (channel, data) => events.push({ channel, data }) },
    on<K extends keyof ClaudeHandlers>(name: K, handler: ClaudeHandlers[K]) {
      hooks[name] = handler;
    },
  });
  return {
    providers,
    commands,
    hooks,
    toolNames,
    promptSections,
    events,
    notices,
    ctx,
    fire<K extends keyof ClaudeEvents>(
      name: K,
      event: ClaudeEvents[K],
      overrides?: Partial<Parameters<ClaudeHandlers[keyof ClaudeHandlers]>[1]>,
    ) {
      const handler = hooks[name];
      if (handler === undefined) {
        throw new Error(`test setup: no registered ${name} hook`);
      }
      const result = handler(event, {
        sessionManager: { getBranch: () => [] },
        ...ctx,
        ...overrides,
      });
      if (name === "before_agent_start" && "systemPromptOptions" in event) {
        promptSections.push({ ...event.systemPromptOptions.sections });
      }
      return result;
    },
  };
}

export async function withClaudeHost<T>(
  workspace: Workspace,
  run: (host: ReturnType<typeof claudeHost>) => Promise<T>,
) {
  assertInWorkspace(workspace);
  const host = claudeHost();
  try {
    return await run(host);
  } finally {
    await host.fire("session_shutdown", { type: "session_shutdown", reason: "quit" });
  }
}
