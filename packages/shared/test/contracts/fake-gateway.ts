import { rmSync } from "node:fs";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { join } from "node:path";
import { mkdtempSocket } from "../../../../test-support/socket-temp-dir.js";
import type { Frame, PeerRef } from "../../../pi-peers/protocol/schema.js";
import { decodeFrame, encodeFrame, frameBodyLength } from "../../../pi-peers/protocol/wire.js";

export async function fakeGateway(machineId: string) {
  const directory = await mkdtempSocket("contract-gw-");
  const sockets = new Set<Socket>();
  const registered: Array<PeerRef> = [];
  let admitted = 0;

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);

      while (buffer.length >= 4 && buffer.length >= frameBodyLength(buffer.subarray(0, 4)) + 4) {
        const total = frameBodyLength(buffer.subarray(0, 4)) + 4;
        const request = decodeFrame(buffer.subarray(0, total), "local-client");
        buffer = Buffer.from(buffer.subarray(total));

        if (request.op === "result" && request.forOp === "deliver") {
          admitted += 1;
        }

        if (request.op === "register") {
          const peer = {
            machineId,
            sessionId: request.sessionId,
            runtimeNonce: request.runtimeNonce,
          };

          registered.push(peer);
          socket.write(
            encodeFrame(
              {
                v: 2,
                op: "result",
                rid: request.rid,
                forOp: "register",
                outcome: { tag: "ok", value: { peer, scopeIds: request.scopeIds } },
              },
              "adapter-delivery",
            ),
          );
        }
      }
    });
  });

  const socketPath = join(directory, "g.sock");

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });

  return {
    socketPath,
    registered: () => registered.at(-1),
    admitted: () => admitted,
    send: (frame: Frame) => {
      for (const socket of sockets) {
        socket.write(encodeFrame(frame, "adapter-delivery"));
      }
    },
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }

      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
