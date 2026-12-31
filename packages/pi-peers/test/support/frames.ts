import type { Configuration } from "../../adapter/config.js";
import type { Reply, Request } from "../../adapter/transport.js";
import type { Frame, Message, PeerRef } from "../../protocol/schema.js";

export function hexId(serial: number): string {
  return serial.toString(16).padStart(32, "0");
}

export function peer(overrides: Partial<PeerRef> = {}): PeerRef {
  return { machineId: "alpha", sessionId: "me", runtimeNonce: "a".repeat(32), ...overrides };
}

export function remotePeer(overrides: Partial<PeerRef> = {}): PeerRef {
  return {
    machineId: "beta",
    sessionId: "them",
    runtimeNonce: "b".repeat(32),
    ...overrides,
  };
}

export function config(overrides: Partial<Configuration> = {}): Configuration {
  return {
    machineId: "alpha",
    socketPath: "/dev/null/pi-peers.sock",
    scopeIds: ["team"],
    label: "Pi",
    policies: [],
    ...overrides,
  };
}

export function message(overrides: Partial<Message> = {}): Message {
  return { id: hexId(1), kind: "update", format: "text", content: "work", ...overrides };
}

export type Deliver = Extract<Request, { op: "deliver" }>;

export function wireDelivery(serial = 1, overrides: Partial<Deliver> = {}): Deliver {
  return {
    v: 2,
    op: "deliver",
    rid: hexId(serial),
    from: remotePeer(),
    to: peer(),
    scopeId: "team",
    budgetMs: 10_000,
    message: message({ id: hexId(serial), content: "bounded authored content" }),
    ...overrides,
  };
}

export function sendFrame(overrides: Partial<Extract<Request, { op: "send" }>> = {}) {
  return {
    v: 2,
    op: "send",
    rid: hexId(2),
    to: remotePeer(),
    scopeId: "team",
    budgetMs: 15_000,
    message: message(),
    ...overrides,
  } as const;
}

export function result<R extends Reply["forOp"]>(
  forOp: R,
  rid: string,
  outcome: (Reply & { forOp: NoInfer<R> })["outcome"],
) {
  return { v: 2, op: "result", forOp, rid, outcome } as const;
}

export function admitted(
  messageId: string,
): Extract<Extract<Reply, { forOp: "deliver" }>["outcome"], { tag: "admitted" }> {
  return { tag: "admitted", messageId, correlation: "none", durable: false };
}

export function frameBytes(value: Frame | string): Buffer {
  const body = Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(body.length);
  return Buffer.concat([prefix, body]);
}
