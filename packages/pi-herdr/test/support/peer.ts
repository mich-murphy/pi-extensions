import assert from "node:assert/strict";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { join } from "node:path";
import { Schema } from "effect";
import { mkdtempSocket } from "../../../../test-support/socket-temp-dir.ts";

const isRequest = Schema.is(
  Schema.Struct({ id: Schema.String, method: Schema.String, params: Schema.Unknown }),
);
export type WireRequest = { id: string; method: string; params: unknown };

function parseRequest(line: string): WireRequest {
  const request: unknown = JSON.parse(line);
  assert.ok(isRequest(request), "Invalid request received by private peer");
  return request;
}
export type Exchange = {
  request: WireRequest;
  line: string;
  socket: Socket;
  closed: Promise<void>;
};

export async function openPeer(respond?: (exchange: Exchange) => void) {
  const dir = await mkdtempSocket("ph-");
  const endpoint = join(dir, "peer.sock");
  const sockets = new Set<Socket>();
  const exchanges: Array<Exchange> = [];
  const queue: Array<Exchange> = [];
  const waiters: Array<(exchange: Exchange) => void> = [];
  const accepted: Array<Socket> = [];
  const server = createServer((socket) => {
    accepted.push(socket);
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    const closed = new Promise<void>((resolve) => {
      socket.once("close", () => {
        resolve();
      });
    });
    socket.once("close", () => sockets.delete(socket));
    let buffered = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffered += chunk;
      let newline = buffered.indexOf("\n");
      while (newline !== -1) {
        const line = buffered.slice(0, newline + 1);
        buffered = buffered.slice(newline + 1);
        const exchange = { line, request: parseRequest(line), socket, closed };
        exchanges.push(exchange);
        const waiter = waiters.shift();
        if (waiter === undefined) {
          queue.push(exchange);
        } else {
          waiter(exchange);
        }
        respond?.(exchange);
        newline = buffered.indexOf("\n");
      }
    });
  });
  try {
    await once(server.listen(endpoint), "listening");
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return {
    dir,
    endpoint,
    exchanges,
    accepted,
    next: async () =>
      new Promise<Exchange>((resolve) => {
        const exchange = queue.shift();
        if (exchange === undefined) {
          waiters.push(resolve);
        } else {
          resolve(exchange);
        }
      }),
    async [Symbol.asyncDispose]() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export function reply({ request, socket }: Exchange, result: unknown) {
  socket.write(`${JSON.stringify({ id: request.id, result })}\n`);
}
