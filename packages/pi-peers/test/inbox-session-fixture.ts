import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Configuration } from "../adapter/config.js";
import { AdapterSession } from "../adapter/session.js";
import { registerTools } from "../adapter/tools.js";
import type { Connection, Reply, Request } from "../adapter/transport.js";
import { MAX_BUDGET_MS } from "../protocol/schema.js";
import type { Message } from "../protocol/schema.js";
import { toolRecorder } from "./adapter-tool-fixture.js";

export type WireDelivery = Extract<Request, { op: "deliver" }>;
type Send = Extract<Request, { op: "send" }>;

const inboxSelf = { machineId: "local", sessionId: "receiver", runtimeNonce: "b".repeat(32) };
const inboxSender = { machineId: "remote", sessionId: "sender", runtimeNonce: "a".repeat(32) };

export function wireDelivery(index: number, message?: Partial<Message>): WireDelivery {
  return {
    v: 2,
    op: "deliver",
    rid: "0".repeat(32),
    budgetMs: MAX_BUDGET_MS,
    scopeId: "team",
    from: inboxSender,
    to: inboxSelf,
    message: {
      id: index.toString(16).padStart(32, "0"),
      kind: "update",
      format: "text",
      content: `[[PRIVATE BODY ${index}]]`,
      ...message,
    },
  };
}

function wireConnection(sends: Array<Send>, firstSendUnknown: boolean): Connection {
  return {
    request: async (request): Promise<Reply> => {
      assert.ok(request.op === "send");
      sends.push(request);
      return {
        v: 2,
        op: "result",
        rid: request.rid,
        forOp: "send",
        outcome:
          firstSendUnknown && sends.length === 1
            ? { tag: "unknown", messageId: request.message.id, code: "unavailable" }
            : {
                tag: "admitted",
                messageId: request.message.id,
                correlation: "none",
                durable: false,
              },
      };
    },
    close: () => undefined,
    pendingCount: () => 0,
  };
}

const acceptRegistration = "registered";
const dropConnection = "disconnected";
const receiveDelivery = "incoming";

export function inboxFixture(
  policies: Configuration["policies"] = [],
  { firstSendUnknown = false } = {},
) {
  const config: Configuration = {
    machineId: inboxSelf.machineId,
    socketPath: "/unused-inbox-fixture.sock",
    label: "Receiver",
    scopeIds: ["team", "other"],
    policies,
  };
  const sends: Array<Send> = [];
  const notices: Array<Parameters<ExtensionAPI["sendMessage"]>[0]> = [];
  const host = { idle: true, active: true, pumps: 0 };
  const tool = toolRecorder();
  const session = new AdapterSession(
    config,
    inboxSelf,
    {
      getActiveTools: () => (host.active ? ["peers_take"] : []),
      sendMessage: (message) => {
        notices.push(message);
      },
    },
    () => ({ isIdle: () => host.idle, ui: { setStatus: () => undefined } }),
    () => {
      host.pumps++;
    },
  );
  registerTools(tool, () => session);
  return {
    session,
    tool,
    sends,
    notices,
    host,
    register: (scopes = config.scopeIds, connection = wireConnection(sends, firstSendUnknown)) => {
      session.client[acceptRegistration](connection, {
        v: 2,
        op: "result",
        rid: "0".repeat(32),
        forOp: "register",
        outcome: { tag: "ok", value: { peer: inboxSelf, scopeIds: scopes } },
      });
    },
    disconnect: () => {
      session.client[dropConnection]("unavailable");
    },
    deliver: (request: WireDelivery) => {
      const reply = session[receiveDelivery](request);
      assert.ok(reply.forOp === "deliver");
      return reply.outcome;
    },
  };
}
