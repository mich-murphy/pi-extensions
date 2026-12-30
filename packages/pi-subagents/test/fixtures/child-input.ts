import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { resolveAllowlist } from "../../allowlist.ts";
import { childSessions } from "../../child-session.ts";
import { CODEMODE_TOOL, messageText } from "../../contract.ts";
import type { ReplySchema, SavedAgent, StartChildInput, ToolInventory } from "../../contract.ts";

export const inventory: ToolInventory = {
  direct: [
    { name: "read", about: "Read a file" },
    { name: "step", about: "Finish a recorded step" },
  ],
  codemode: { name: CODEMODE_TOOL, about: "Run TypeScript" },
  namespaces: [
    {
      name: "mcp__desk",
      about: "A local server",
      callable: ["mcp__desk__ping", "mcp__desk__pong"],
    },
    {
      name: "mcp__other",
      about: "Another local server",
      callable: ["mcp__other__ping", "mcp__other__pong"],
    },
  ],
};

export async function childInput(
  cwd: string,
  task: string,
  selectors: ReadonlyArray<string> | null,
  replySchema?: ReplySchema,
): Promise<StartChildInput> {
  const parentSession = "bare-parent";
  const prepared = await childSessions.create({
    parentSession,
    parentSessionFile: join(cwd, "parent.jsonl"),
    cwd,
    context: "fresh",
  });
  const run = randomUUID();
  const agent: SavedAgent = {
    ...prepared,
    name: "worker",
    tools: selectors,
    location: null,
    archived: false,
    run: { id: run, first: "first", stop: null },
    latestOutcome: null,
    model: { provider: "fixture", model: "one", thinking: "off" },
  };
  const tools = resolveAllowlist(inventory, selectors, replySchema !== undefined);
  return {
    agent,
    bootstrap: {
      version: 1,
      parentSession,
      conversation: prepared.conversation,
      run,
      askReply: false,
      allowedCallableTools: tools.allowedCallableTools,
      ...(replySchema && { replySchema }),
    },
    cwd,
    projectApproval: "no-approve",
    tools,
    first: messageText({ kind: "main", conversation: parentSession }, task),
    error: () => undefined,
    onRequest: async () => ({ error: "unexpected child request" }),
  };
}
