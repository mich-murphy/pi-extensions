import { rmSync } from "node:fs";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { join } from "node:path";
import { Schema } from "effect";
import { mkdtempSocketSync } from "../../../test-support/socket-temp-dir.ts";

export type WireRequest = {
  readonly id: string;
  readonly method: string;
  readonly params?: unknown;
};

const WireRequestSchema = Schema.Struct({
  id: Schema.String,
  method: Schema.String,
  params: Schema.optionalKey(Schema.Unknown),
});

const decodeWireRequest = Schema.decodeUnknownSync(Schema.fromJsonString(WireRequestSchema));

export type RawConnectionContext = {
  readonly socket: Socket;
  readonly rawLine: string;
  readonly request: WireRequest;
};

export type RawFaultHandler = (ctx: RawConnectionContext) => void | Promise<void>;

export type FaultSocketServer = {
  readonly socketPath: string;
  readonly setHandler: (handler: RawFaultHandler) => void;
  readonly openConnections: () => number;
  readonly waitUntilIdle: (timeoutMs?: number) => Promise<boolean>;
  readonly close: () => Promise<void>;
};

export async function startFaultSocketServer(
  initialHandler: RawFaultHandler = ({ socket, request }) => {
    socket.end(
      `${JSON.stringify({ id: request.id, result: { type: "pong", version: "0.9.5", protocol: 22 } })}\n`,
    );
  },
): Promise<FaultSocketServer> {
  const dir = mkdtempSocketSync("herdr-fault-");
  const socketPath = join(dir, "h.sock");
  let activeHandler = initialHandler;
  const open = new Set<Socket>();
  const idleWaiters: Array<() => void> = [];

  const notifyIdle = () => {
    if (open.size > 0) {
      return;
    }

    const waiters = idleWaiters.splice(0);

    for (const wake of waiters) {
      wake();
    }
  };

  const server: Server = createServer((socket) => {
    open.add(socket);
    let buffer = "";
    let dispatched = false;

    socket.on("close", () => {
      open.delete(socket);
      notifyIdle();
    });

    socket.on("error", () => {
      socket.destroy();
    });

    socket.on("data", (chunk: Buffer) => {
      if (dispatched) {
        return;
      }

      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");

      if (newline === -1) {
        return;
      }

      dispatched = true;
      const rawLine = buffer.slice(0, newline);
      const request = decodeWireRequest(rawLine);

      void Promise.resolve(activeHandler({ socket, rawLine, request })).catch(() => {
        socket.destroy();
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });

  return {
    socketPath,
    setHandler: (handler) => {
      activeHandler = handler;
    },
    openConnections: () => open.size,
    waitUntilIdle: async (timeoutMs = 1000) => {
      if (open.size === 0) {
        return true;
      }

      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          const index = idleWaiters.indexOf(onIdle);

          if (index >= 0) {
            idleWaiters.splice(index, 1);
          }

          resolve(open.size === 0);
        }, timeoutMs);

        const onIdle = () => {
          clearTimeout(timer);
          resolve(true);
        };

        idleWaiters.push(onIdle);
      });
    },
    close: async () => {
      for (const socket of open) {
        socket.destroy();
      }

      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });

      rmSync(dir, { recursive: true, force: true });
    },
  };
}
