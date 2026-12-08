import { agent, methods, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import type {
  AgentApp,
  AgentContext,
  PermissionOption,
  SessionUpdate,
} from "@agentclientprotocol/sdk";

export type Scenario = "reply" | "permission" | "unsigned" | "hang" | "refuse";

const SESSION_ID = "fake-session";

const PERMISSION_OPTIONS: Array<PermissionOption> = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
];

async function send(client: AgentContext, update: SessionUpdate): Promise<void> {
  await client.notify(methods.client.session.update, { sessionId: SESSION_ID, update });
}

async function reply(client: AgentContext, text: string): Promise<void> {
  await send(client, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}

async function askPermission(client: AgentContext): Promise<string> {
  await send(client, {
    sessionUpdate: "tool_call",
    toolCallId: "edit-1",
    title: "Edit README.md",
    kind: "edit",
    status: "pending",
  });
  const answer = await client.request(methods.client.session.requestPermission, {
    sessionId: SESSION_ID,
    toolCall: { toolCallId: "edit-1", title: "Edit README.md" },
    options: PERMISSION_OPTIONS,
  });
  const choice = answer.outcome.outcome === "selected" ? answer.outcome.optionId : "cancelled";

  await send(client, {
    sessionUpdate: "tool_call_update",
    toolCallId: "edit-1",
    status: choice === "allow" ? "completed" : "failed",
  });

  return choice;
}

export function fakeAgent(scenario: Scenario): AgentApp {
  let cancelled: (() => void) | undefined;

  return agent({ name: "fake-agy" })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "Antigravity ACP Server", version: "0.0.0" },
    }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      if (scenario === "unsigned") {
        throw new RequestError(-32_000, "Authentication required");
      }

      return { sessionId: SESSION_ID, _meta: { cwd: params.cwd } };
    })
    .onNotification(methods.agent.session.cancel, () => {
      cancelled?.();
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const task = params.prompt.map((block) => (block.type === "text" ? block.text : "")).join("");

      if (scenario === "hang") {
        await new Promise<void>((resolve) => {
          cancelled = resolve;
        });
        return { stopReason: "cancelled" };
      }

      if (scenario === "refuse") {
        await reply(client, "I can't help with that.");
        return { stopReason: "refusal" };
      }

      if (scenario === "permission") {
        const choice = await askPermission(client);
        await reply(client, `permission: ${choice}`);
        return { stopReason: "end_turn" };
      }

      await reply(client, "Done: ");
      await send(client, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "thinking" },
      });
      await reply(client, task);
      return { stopReason: "end_turn" };
    });
}
