import assert from "node:assert/strict";
import { Socket } from "node:net";
import { onTestFinished } from "vitest";
import { connectTransport } from "../../adapter/transport.js";
import type { Frame } from "../../protocol/schema.js";
import { decodeFrame } from "../../protocol/wire.js";
import { frameBytes } from "./frames.js";
import { journal } from "./journal.js";

class MemorySocket extends Socket {
  private ended = false;
  blockWrites = false;
  readonly writes = journal<{ bytes: Buffer; frame: Frame }>();
  private readonly callbacks = new Map<number, (error?: Error) => void>();

  constructor() {
    super();
    Object.defineProperties(this, {
      readableEnded: { get: () => this.ended },
      writableLength: {
        get: () =>
          [...this.callbacks.keys()].reduce(
            (sum, index) => sum + (this.writes.items[index]?.bytes.length ?? 0),
            0,
          ),
      },
    });
  }

  override write(
    data: Uint8Array | string,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ): boolean {
    const complete = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    assert(complete, "Transport write omitted its callback");
    const bytes = Buffer.from(data);
    const frame = decodeFrame(bytes, "local-client");
    if (this.blockWrites) {
      this.callbacks.set(this.writes.items.length, complete);
    } else {
      complete();
    }
    this.writes.record({ bytes, frame });
    return !this.blockWrites;
  }

  complete(index: number, error?: Error): void {
    const callback = this.callbacks.get(index);
    assert(callback, `No blocked write at index ${index}`);
    this.callbacks.delete(index);
    callback(error);
  }

  accept(): void {
    assert(!this.destroyed);
    this.emit("connect");
  }

  feed(bytes: Uint8Array): void {
    assert(!this.destroyed, "Cannot feed a destroyed socket");
    this.emit("data", Buffer.from(bytes));
  }

  send(frame: Frame): void {
    this.feed(frameBytes(frame));
  }

  endReadable(): void {
    this.ended = true;
    this.emit("end");
  }
}

export type Options = Parameters<typeof connectTransport>[0];

export function memoryTransport(
  options: Partial<Omit<Options, "deadline" | "signal" | "socketPath">> = {},
) {
  const sockets = journal<MemorySocket>();
  const disconnected = journal<Parameters<Options["disconnected"]>[0]>();
  const events = journal<Parameters<Options["event"]>[0]>();
  const lifetime = new AbortController();
  onTestFinished(() => {
    lifetime.abort();
    for (const socket of sockets.items) {
      socket.destroy();
    }
  });
  const open = async (deadline: number, signal?: AbortSignal) =>
    connectTransport(
      {
        socketPath: "memory",
        incoming: (request) => {
          throw new Error(`Unexpected incoming ${request.op}`);
        },
        validateReply: () => undefined,
        ...options,
        event: (event) => {
          events.record(event);
          options.event?.(event);
        },
        disconnected: (code) => {
          disconnected.record(code);
          options.disconnected?.(code);
        },
        deadline,
        signal: AbortSignal.any([lifetime.signal, ...(signal === undefined ? [] : [signal])]),
      },
      () => {
        const socket = new MemorySocket();
        sockets.record(socket);
        return socket;
      },
    );
  return { open, sockets, disconnected, events };
}
