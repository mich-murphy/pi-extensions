import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { join } from "node:path";
import { mkdtempSocket } from "../../../test-support/socket-temp-dir.js";
import type { Configuration } from "../adapter/config.js";
import type { Reply, Request } from "../adapter/transport.js";
import type { Frame, Message } from "../protocol/schema.js";
import { decodeFrame, encodeFrame, frameBodyLength } from "../protocol/wire.js";

export const peer = {
  machineId: "alpha",
  sessionId: "unit",
  runtimeNonce: "1".repeat(32),
};

export const other = {
  machineId: "beta",
  sessionId: "sender",
  runtimeNonce: "2".repeat(32),
};

export const cleanups: Array<() => Promise<void>> = [];

export async function gateway(
  handler: (request: Request, socket: Socket) => Reply | undefined,
  holdRegistration = false,
) {
  const directory = await mkdtempSocket("psc-", { suffixBytes: "gateway.sock".length });
  const sockets = new Set<Socket>();
  let connections = 0;
  const requests: Array<Request> = [];
  const replies: Array<Reply> = [];

  const server = createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
    });
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);

      while (buffer.length >= 4 && buffer.length >= frameBodyLength(buffer.subarray(0, 4)) + 4) {
        const total = frameBodyLength(buffer.subarray(0, 4)) + 4;
        const request = decodeFrame(buffer.subarray(0, total), "local-client");
        buffer = Buffer.from(buffer.subarray(total));

        if (request.op === "result") {
          replies.push(request);
          continue;
        }

        if (request.op === "roster.event" || request.op === "link.state") {
          continue;
        }

        requests.push(request);
        let reply: Reply | undefined;

        if (request.op === "register" && !holdRegistration) {
          reply = {
            v: 2,
            op: "result",
            rid: request.rid,
            forOp: "register",
            outcome: {
              tag: "ok",
              value: {
                peer: {
                  ...peer,
                  sessionId: request.sessionId,
                  runtimeNonce: request.runtimeNonce,
                },
                scopeIds: request.scopeIds,
              },
            },
          };
        } else {
          reply = handler(request, socket);
        }

        if (reply !== undefined) {
          socket.write(encodeFrame(reply, "adapter-delivery"));
        }
      }
    });
  });

  const socketPath = join(directory, "gateway.sock");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  cleanups.push(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }

    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    await rm(directory, { recursive: true, force: true });
  });

  const config: Configuration = {
    machineId: "alpha",
    socketPath,
    scopeIds: ["team"],
    label: "test",
    policies: [
      {
        machineId: "beta",
        scopeId: "team",
        permissions: ["discover", "push"],
      },
    ],
  };

  return {
    config,
    connections: () => connections,
    requests,
    replies,
    raw: (bytes: Buffer) => {
      const socket = [...sockets][0];
      assert(socket);
      socket.write(bytes);
    },
    sendFrame: (frame: Frame) => {
      const socket = [...sockets][0];
      assert(socket);
      socket.write(encodeFrame(frame, "adapter-delivery"));
    },
    drop: () => {
      for (const socket of sockets) {
        socket.destroy();
      }
    },
  };
}

export function authored(id = "3".repeat(32)): Message {
  return {
    id,
    kind: "update",
    content: "bounded authored content",
    format: "text",
  };
}

export function discoveryReply(request: Request): Reply | undefined {
  if (request.op !== "discover") {
    return undefined;
  }

  return {
    v: 2,
    op: "result",
    rid: request.rid,
    forOp: "discover",
    outcome: {
      tag: "ok",
      value: {
        peers: [{ peer: other, label: "other", scopeIds: request.scopeIds }],
        watching: request.watch,
      },
    },
  };
}

export async function runCleanups(): Promise<void> {
  for (const close of cleanups.splice(0).toReversed()) {
    await close();
  }
}
