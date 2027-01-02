import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import registerClaudeProvider from "../../index";
import type { ClaudeContext, ClaudeEvents, ClaudeHandlers, ClaudeRegistration } from "../../index";
import { assertInWorkspace } from "./workspace";
import type { Workspace } from "./workspace";

function claudeHost() {
  const providers = new Map<string, ProviderConfig>();
  const commands = new Map<string, Parameters<ClaudeRegistration["registerCommand"]>[1]>();
  const hooks: { [K in keyof ClaudeHandlers]?: Array<ClaudeHandlers[K]> } = {};
  const toolNames: Array<string> = [];
  const promptSections: Array<Readonly<Record<string, string>>> = [];
  const appended: Array<{ customType: string; data: unknown }> = [];
  const sessionManager = SessionManager.inMemory();
  const notices: Array<{ text: string; level: Parameters<ClaudeContext["ui"]["notify"]>[1] }> = [];
  const ctx: ClaudeContext = {
    hasUI: true,
    sessionManager,
    ui: { notify: (text, level) => notices.push({ text, level }) },
  };
  registerClaudeProvider({
    registerProvider: (name, config) => void providers.set(name, config),
    registerCommand: (name, command) => void commands.set(name, command),
    registerTool: (tool) => void toolNames.push(tool.name),
    appendEntry: (customType, data) => {
      sessionManager.appendCustomEntry(customType, data);
      appended.push({ customType, data });
    },
    sendMessage: () => undefined,
    registerMessageRenderer: () => undefined,
    on<K extends keyof ClaudeHandlers>(name: K, handler: ClaudeHandlers[K]) {
      Object.assign(hooks, { [name]: [...(hooks[name] ?? []), handler] });
    },
  });
  return {
    providers,
    commands,
    hooks,
    toolNames,
    promptSections,
    appended,
    notices,
    ctx,
    fire<K extends keyof ClaudeEvents>(
      name: K,
      event: ClaudeEvents[K],
      overrides?: Omit<
        Partial<Parameters<ClaudeHandlers[keyof ClaudeHandlers]>[1]>,
        "sessionManager"
      > & {
        readonly sessionManager?: Pick<SessionManager, "getBranch">;
      },
    ) {
      const list = hooks[name];
      if (list === undefined) {
        throw new Error(`test setup: no registered ${name} hook`);
      }
      const { sessionManager: manager = sessionManager, ...other } = overrides ?? {};
      const results = list.map((handler) =>
        handler(event, {
          ...ctx,
          mode: "tui",
          isIdle: () => true,
          hasPendingMessages: () => false,
          ui: { ...ctx.ui, setWidget: () => undefined },
          ...other,
          sessionManager: {
            getEntries: () => sessionManager.getEntries(),
            getSessionId: () => sessionManager.getSessionId(),
            getBranch: () => manager.getBranch(),
          },
        }),
      );
      if (name === "before_agent_start" && "systemPromptOptions" in event) {
        promptSections.push({ ...event.systemPromptOptions.sections });
      }
      return results.findLast((result) => result !== undefined);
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
