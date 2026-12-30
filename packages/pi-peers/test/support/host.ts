import assert from "node:assert/strict";
import type { PeerTool, ToolArguments, ToolHost } from "../../adapter/tools.js";
import type {
  PeersCommand,
  PeersContext,
  PeersEvents,
  PeersEventPayloads,
  PeersHost,
} from "../../index.js";

export function toolRecorder() {
  const tools = new Map<
    string,
    Omit<PeerTool<never>, "parameters" | "prepareArguments"> & Pick<PeerTool, "parameters">
  >();
  const registerTool: ToolHost["registerTool"] = (tool) => {
    assert(!tools.has(tool.name), `Tool already registered: ${tool.name}`);
    tools.set(tool.name, tool);
  };
  const run = async (name: string, args: ToolArguments = {}, signal?: AbortSignal) => {
    const tool = tools.get(name);
    assert(tool, `Tool not registered: ${name}`);
    return tool.execute("test-call", args, signal);
  };
  return { tools: Object.assign(tools, { run }), registerTool, run };
}

export type HostEffects = Partial<
  Pick<PeersHost, "appendEntry" | "sendMessage" | "getActiveTools">
>;

export function extensionFixture(effects: HostEffects = {}) {
  const recorder = toolRecorder();
  const commands = new Map<string, PeersCommand>();
  const handlers: Partial<PeersEvents> = {};
  const on = <N extends keyof PeersEvents>(name: N, handler: PeersEvents[N]): void => {
    assert(handlers[name] === undefined, `Event already registered: ${name}`);
    handlers[name] = handler;
  };
  const api: PeersHost = {
    ...recorder,
    registerCommand: (name, options) => {
      assert(!commands.has(name), `Command already registered: ${name}`);
      commands.set(name, options);
    },
    on,
    registerEntryRenderer: () => undefined,
    getActiveTools: () => [...recorder.tools.keys()],
    sendMessage: () => undefined,
    ...effects,
  };
  const event = async <N extends keyof PeersEventPayloads>(
    name: N,
    payload: PeersEventPayloads[N],
    context: PeersContext,
  ) => {
    const handler = handlers[name];
    assert(handler, `Event not registered: ${name}`);
    return handler(payload, context);
  };
  const command = async (name: string, args: string, context: PeersContext): Promise<void> => {
    const registered = commands.get(name);
    assert(registered, `Command not registered: ${name}`);
    await registered.handler(args, context);
  };
  return { ...recorder, api, commands, command, event };
}
