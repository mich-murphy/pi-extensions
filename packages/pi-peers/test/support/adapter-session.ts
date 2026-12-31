import { onTestFinished } from "vitest";
import type { ClientOptions } from "../../adapter/client.js";
import type { Configuration } from "../../adapter/config.js";
import { AdapterSession } from "../../adapter/session.js";
import { registerTools } from "../../adapter/tools.js";
import { ConnectionFailureError } from "../../adapter/transport.js";
import type { Connection, Reply, Request } from "../../adapter/transport.js";
import type { PeersHost } from "../../index.js";
import type { PeerRef } from "../../protocol/schema.js";
import { admitted, config, peer, result } from "./frames.js";
import { toolRecorder } from "./host.js";
import { journal } from "./journal.js";

export type AdapterOptions = {
  config?: Configuration;
  peer?: PeerRef;
  ensureGateway?: ClientOptions["ensureGateway"];
  delay?: ClientOptions["delay"];
};

export function adapterSession(options: AdapterOptions = {}) {
  const identity = options.peer ?? peer();
  const notices = journal<Parameters<PeersHost["sendMessage"]>>();
  const statuses = journal<string | undefined>();
  const pumps = journal<undefined>();
  const activity = { idle: true, tools: ["peers_take"] };
  const session = new AdapterSession(
    options.config ?? config({ machineId: identity.machineId }),
    identity,
    {
      getActiveTools: () => activity.tools,
      sendMessage: (...args) => {
        notices.record(args);
      },
    },
    () => ({
      isIdle: () => activity.idle,
      ui: {
        setStatus: (_key, text) => {
          statuses.record(text);
        },
      },
    }),
    () => {
      pumps.record(undefined);
    },
    options.ensureGateway,
    options.delay,
  );
  onTestFinished(() => {
    session.close();
  });
  const tools = toolRecorder();
  registerTools(tools, () => session);
  return { session, notices, statuses, pumps, activity, ...tools };
}

const disconnectClient = "disconnected";
const registerClient = "register";
const receiveRequest = "incoming";

export type Register = Extract<Reply, { forOp: "register" }>;

export function memoryAdapterSession(options: Pick<AdapterOptions, "peer" | "config"> = {}) {
  const host = adapterSession(options);
  const { session } = host;
  const requests = journal<Request>();
  const replies = journal<Reply>();
  const lifetime = new AbortController();
  onTestFinished(() => {
    lifetime.abort();
  });
  const responder = {
    request: async (request: Request): Promise<Reply> => {
      if (request.op === "send") {
        return result("send", request.rid, admitted(request.message.id));
      }
      if (request.op === "discover") {
        return result("discover", request.rid, {
          tag: "ok",
          value: { peers: [], watching: false },
        });
      }
      throw new Error(`Unexpected request ${request.op}`);
    },
  };
  let current: Connection | undefined;
  const disconnect = () => {
    current?.close();
    current = undefined;
    session.client[disconnectClient]("unavailable");
  };
  const register = async (scopeIds = session.config.scopeIds, outcome?: Register["outcome"]) => {
    if (current !== undefined) {
      disconnect();
    }
    let open = true;
    const connection: Connection = {
      isOpen: () => open,
      pendingCount: () => 0,
      close: () => {
        open = false;
      },
      request: async (request, _deadline, signal) => {
        if (!open || signal?.aborted === true) {
          throw new ConnectionFailureError(open ? "cancelled" : "unavailable", false);
        }
        requests.record(request);
        return request.op === "register"
          ? result(
              "register",
              request.rid,
              outcome ?? { tag: "ok", value: { peer: session.peer, scopeIds } },
            )
          : responder.request(request);
      },
    };
    await session.client[registerClient](connection, {
      expected: undefined,
      deadline: Number.POSITIVE_INFINITY,
      signal: lifetime.signal,
      current: () => connection.isOpen() && !session.client.isClosed(),
    });
    current = connection;
  };
  const deliver = (request: Request): Reply => {
    const reply = session[receiveRequest](request);
    replies.record(reply);
    return reply;
  };
  return { ...host, requests, replies, responder, register, disconnect, deliver };
}
