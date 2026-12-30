import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join, resolve as absolute, sep } from "node:path";
import type { Reply } from "../../adapter/transport.js";
import type { Frame } from "../../protocol/schema.js";
import { decodeFrame, frameBodyLength } from "../../protocol/wire.js";
import { frameBytes } from "./frames.js";
import { journal } from "./journal.js";

export type WireConnection = {
  readonly send: (frame: Frame) => void;
  readonly feed: (bytes: Uint8Array) => void;
  readonly close: () => Promise<void>;
  readonly closed: Promise<void>;
};
export type Received<F extends Frame = Frame> = {
  readonly frame: F;
  readonly bytes: Buffer;
  readonly connection: WireConnection;
};
type Register = Extract<Frame, { op: "register" }>;
type Admission = Extract<Reply, { forOp: "register" }>["outcome"];

export async function wirePeer(
  box: {
    readonly root: string;
    readonly signal?: AbortSignal;
    readonly cleanup: (run: () => Promise<void>) => void;
  },
  socketPath = join(box.root, "s"),
  onFrame?: (received: Received) => void,
) {
  assert(absolute(socketPath).startsWith(box.root + sep), "Listen inside the sandbox");
  const active = new Set<WireConnection>();
  const connections = journal<WireConnection>();
  const frames = journal<Received>();
  const registrations = journal<
    Received<Register> & { readonly reply: (outcome: Admission) => void }
  >();
  const errors = journal<Error>();
  const fail = (error: Error) => {
    connections.fail(error);
    frames.fail(error);
    registrations.fail(error);
  };
  const ended = () => {
    fail(new Error("Offline gateway sandbox ended"));
  };
  const server = createServer((socket) => {
    const closed = Promise.withResolvers<undefined>();
    const connection: WireConnection = {
      send: (frame) => {
        connection.feed(frameBytes(frame));
      },
      feed: (bytes) => {
        assert(!socket.destroyed && !socket.writableEnded, "Gateway connection is closed");
        socket.write(bytes);
      },
      close: async () => {
        socket.destroy();
        await closed.promise;
      },
      closed: closed.promise,
    };
    active.add(connection);
    connections.record(connection);
    socket.on("error", (error) => {
      errors.record(error);
    });
    socket.once("close", () => {
      active.delete(connection);
      closed.resolve(undefined);
    });
    let pending = Buffer.alloc(0);
    const receive = (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4) {
        const size = 4 + frameBodyLength(pending.subarray(0, 4));
        if (pending.length < size) {
          break;
        }
        const bytes = pending.subarray(0, size);
        pending = pending.subarray(size);
        const frame = decodeFrame(bytes, "local-client");
        const received = { frame, bytes, connection };
        frames.record(received);
        if (frame.op === "register") {
          registrations.record({
            frame,
            bytes,
            connection,
            reply: (outcome) => {
              connection.send({ v: 2, op: "result", rid: frame.rid, forOp: "register", outcome });
            },
          });
        }
        onFrame?.(received);
      }
    };
    socket.on("data", (chunk: Buffer) => {
      try {
        receive(chunk);
      } catch (error) {
        const failure = new Error("Offline gateway could not process a frame", { cause: error });
        errors.record(failure);
        fail(failure);
        socket.destroy();
      }
    });
  });
  await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.on("error", (error) => {
    errors.record(error);
    fail(error);
  });
  let closing: Promise<void> | undefined;
  const close = async (): Promise<void> => {
    closing ??= (async () => {
      fail(new Error("Offline gateway closed"));
      await Promise.all([
        new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error === undefined) {
              resolve();
            } else {
              reject(error);
            }
          });
        }),
        ...[...active].map(async (connection) => connection.close()),
      ]);
    })();
    await closing;
  };
  box.signal?.addEventListener("abort", ended, { once: true });
  box.cleanup(async () => {
    box.signal?.removeEventListener("abort", ended);
    await close();
  });

  return {
    socketPath,
    errors,
    connections: connections.items,
    connection: connections.at,
    frames: frames.items,
    frame: frames.at,
    matchingFrame: frames.matching,
    registration: registrations.at,
    close,
  };
}
