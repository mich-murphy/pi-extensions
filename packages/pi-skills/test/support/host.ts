import type {
  BeforeAgentStartEvent,
  BuildSystemPromptOptions,
  CustomToolCallEvent,
  ExtensionAPI,
  ExtensionUIContext,
  InputEvent,
  InputSource,
  MessageEndEvent,
  NewSessionOptions,
  ResourcesDiscoverEvent,
  SessionEntry,
  SessionStartEvent,
  SlashCommandInfo,
} from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import {
  buildSystemPrompt,
  normalizeBuildSystemPromptOptions,
} from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js";
import piSkills from "../../index.ts";
import type { ToggleCommandContext, ToggleHandlers, ToggleRegistration } from "../../index.ts";
import type { ModelRef } from "../../prompt-epoch.ts";
import type { ToggleStateStore } from "../../state.ts";
import { sessionManager } from "./inputs.ts";
import { driveMenu } from "./menu-driver.ts";
import type { MenuConfig, MenuView } from "./menu-driver.ts";
import { cleanEmptyRegistry } from "./registry.ts";

type Registration = {
  [K in keyof ToggleHandlers]: [name: K, handler: ToggleHandlers[K]];
}[keyof ToggleHandlers];
export type HostCommand = Parameters<ToggleRegistration["registerCommand"]>[1];
export type Notice = Parameters<ExtensionUIContext["notify"]>;
export type ExecCall = Parameters<ExtensionAPI["exec"]>;
export type HostOptions = {
  store?: ToggleStateStore;
  exec?: ExtensionAPI["exec"];
};
export type HostSessionOptions = NewSessionOptions & {
  reason?: SessionStartEvent["reason"];
  manager?: ReturnType<typeof sessionManager>;
  entries?: ReadonlyArray<SessionEntry>;
  previousSessionFile?: string;
};
export type CommandOptions = MenuConfig & { mode?: ToggleCommandContext["mode"] };
export type CommandRun = { menu: MenuView | undefined; finished: Promise<void> };

function required<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new Error(`pi-skills did not register ${label}`);
  }
  return value;
}

const state = await import("../../state.ts");

function replaceStateFile(store: ToggleStateStore) {
  const StateFile = state.ToggleStateFile;
  function createStateFile() {
    return Object.assign(new StateFile(), {
      load: () => store.load(),
      set: (...args: Parameters<ToggleStateStore["set"]>) => store.set(...args),
    });
  }
  return vi.spyOn(state, "ToggleStateFile").mockImplementation(createStateFile);
}

export class FakeHost implements Disposable {
  readonly handlers: Partial<ToggleHandlers> = {};
  readonly commands = new Map<string, HostCommand>();
  readonly notices: Array<Notice> = [];
  readonly execCalls: Array<ExecCall> = [];
  loadedCommands: Array<SlashCommandInfo> = [];
  trusted = true;
  model: ModelRef | undefined;
  options: BuildSystemPromptOptions;
  manager: ReturnType<typeof sessionManager>;
  private closeDialog: (() => void) | undefined;

  constructor(
    readonly cwd: string,
    config: HostOptions = {},
  ) {
    this.options = { cwd };
    this.manager = sessionManager(cwd);
    const capture: ToggleRegistration = {
      on: (...[name, handler]: Registration) => Object.assign(this.handlers, { [name]: handler }),
      registerCommand: (name, command) => {
        this.commands.set(name, command);
      },
      getCommands: () => this.loadedCommands,
      exec: async (...call) => {
        this.execCalls.push(call);
        return config.exec
          ? config.exec(...call)
          : { stdout: "", stderr: "", code: 0, killed: false, truncated: false };
      },
    };
    if (config.store === undefined) {
      piSkills(capture);
    } else {
      const stateFile = replaceStateFile(config.store);
      try {
        piSkills(capture);
      } finally {
        stateFile.mockRestore();
      }
    }
  }

  private get ui(): Pick<ExtensionUIContext, "notify"> {
    return {
      notify: (...notice) => {
        this.notices.push(notice);
      },
    };
  }

  get entries(): Array<SessionEntry> {
    return this.manager.getEntries();
  }

  start({
    reason = "startup",
    entries,
    manager,
    previousSessionFile,
    ...identity
  }: HostSessionOptions = {}): string {
    this.manager = manager ?? sessionManager(this.cwd, identity, entries);
    required(this.handlers.session_start, "session_start")(
      {
        type: "session_start",
        reason,
        ...(previousSessionFile === undefined ? null : { previousSessionFile }),
      },
      { sessionManager: this.manager },
    );
    return this.manager.getSessionId();
  }

  async boot(identity: HostSessionOptions = {}) {
    this.start(identity);
    return this.discover(identity.reason === "reload" ? "reload" : "startup");
  }

  async discover(reason: ResourcesDiscoverEvent["reason"] = "startup") {
    return required(this.handlers.resources_discover, "resources_discover")(
      { type: "resources_discover", cwd: this.cwd, reason },
      { cwd: this.cwd, isProjectTrusted: () => this.trusted },
    );
  }

  input(text: string, source: InputSource = "interactive"): void {
    const event: InputEvent = { type: "input", text, source };
    required(this.handlers.input, "input")(event, {
      cwd: this.cwd,
      sessionManager: this.manager,
      ui: this.ui,
    });
  }

  prompt(
    prompt = "Fixture prompt.",
    systemPromptOptions = normalizeBuildSystemPromptOptions(this.options),
  ) {
    const event: BeforeAgentStartEvent = {
      type: "before_agent_start",
      messageType: "user",
      prompt,
      get systemPrompt() {
        return buildSystemPrompt(systemPromptOptions);
      },
      systemPromptOptions,
    };
    const result = required(this.handlers.before_agent_start, "before_agent_start")(event, {
      sessionManager: this.manager,
      model: this.model,
      ui: this.ui,
    });
    return { options: systemPromptOptions, result };
  }

  record(message: Parameters<typeof this.manager.appendMessage>[0]): string {
    const id = this.manager.appendMessage(message);
    const event: MessageEndEvent = { type: "message_end", message };
    this.handlers.message_end?.(event, { sessionManager: this.manager });
    return id;
  }

  async call(toolName: string, input: CustomToolCallEvent["input"], parentToolCallId?: string) {
    const event: CustomToolCallEvent = {
      type: "tool_call",
      toolName,
      input,
      toolCallId: "fixture-call",
      ...(parentToolCallId === undefined ? null : { parentToolCallId }),
    };
    return required(this.handlers.tool_call, "tool_call")(event, {
      cwd: this.cwd,
      sessionManager: this.manager,
      ui: this.ui,
    });
  }

  async read(path: string) {
    return this.call("read", { path });
  }

  async command(args = "", { mode = "tui", ...config }: CommandOptions = {}): Promise<CommandRun> {
    if (this.closeDialog) {
      throw new Error("A pi-skills menu is already open");
    }
    const opened = Promise.withResolvers<MenuView>();
    const finished = required(this.commands.get("skills"), "/skills").handler(args, {
      cwd: this.cwd,
      mode,
      getSystemPromptOptions: () => this.options,
      ui: {
        ...this.ui,
        custom: async (factory) => {
          const complete = Promise.withResolvers<undefined>();
          this.closeDialog = () => {
            this.closeDialog = undefined;
            complete.resolve(undefined);
          };
          try {
            opened.resolve(await driveMenu(factory, config, this.closeDialog));
          } catch (error) {
            this.closeDialog?.();
            throw error;
          }
          return complete.promise;
        },
      },
    });
    const menu = await Promise.race([opened.promise, finished.then(() => undefined)]);
    return { menu, finished };
  }

  shutdown(): void {
    this.closeDialog?.();
    required(this.handlers.session_shutdown, "session_shutdown")();
  }

  [Symbol.dispose](): void {
    this.shutdown();
  }
}

export type FakeHosts = Disposable & { create: (cwd: string, config?: HostOptions) => FakeHost };

export function fakeHosts(): FakeHosts {
  const cleanupRegistry = cleanEmptyRegistry();
  const hosts: Array<FakeHost> = [];
  return {
    create: (cwd, config) => {
      const host = new FakeHost(cwd, config);
      hosts.push(host);
      return host;
    },
    [Symbol.dispose]: () => {
      for (const host of hosts.toReversed()) {
        host.shutdown();
      }
      cleanupRegistry();
    },
  };
}
