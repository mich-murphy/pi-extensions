import { vi } from "vitest";
import { MessageAliases } from "../../adapter/aliases.js";
import type { Configuration } from "../../adapter/config.js";
import { Handles } from "../../adapter/handles.js";
import { registerTools } from "../../adapter/tools.js";
import type { ToolSession } from "../../adapter/tools.js";
import type { PeerRef } from "../../protocol/schema.js";
import { admitted, config, hexId, peer, result } from "./frames.js";
import { toolRecorder } from "./host.js";

export function toolSession(options: { config?: Configuration; peer?: PeerRef } = {}) {
  const identity = options.peer ?? peer();
  const configuration = options.config ?? config({ machineId: identity.machineId });
  const scopes = new Set(configuration.scopeIds);
  const down = new Set<string>();
  const inbox: Array<ReturnType<ToolSession["take"]>["messages"][number]> = [];
  const client = {
    status: vi.fn<ToolSession["client"]["status"]>(() => ({ connected: true })),
    isClosed: vi.fn<ToolSession["client"]["isClosed"]>(() => false),
    recoverForTool: vi.fn<ToolSession["client"]["recoverForTool"]>(async () => undefined),
    effectiveScopes: vi.fn<ToolSession["client"]["effectiveScopes"]>(() => scopes),
    discover: vi.fn<ToolSession["client"]["discover"]>(async () =>
      result("discover", hexId(1), { tag: "ok", value: { peers: [], watching: false } }),
    ),
    linkDown: vi.fn<ToolSession["client"]["linkDown"]>((machine) => down.has(machine)),
  };
  const session = {
    config: configuration,
    peer: identity,
    handles: new Handles(),
    aliases: new MessageAliases(),
    client,
    send: vi.fn<ToolSession["send"]>(async (_to, _scope, authored) => admitted(authored.id)),
    take: vi.fn<ToolSession["take"]>((limit) => ({ messages: inbox.splice(0, limit) })),
    waitForMessage: vi.fn<ToolSession["waitForMessage"]>(async () => "timed_out"),
  } satisfies ToolSession;
  const recorder = toolRecorder();
  registerTools(recorder, () => session);
  return { ...recorder, session, client, inbox, scopes, down };
}
