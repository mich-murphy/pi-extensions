import { Schema } from "effect";
import { isOneOf } from "../../shared/is-one-of.ts";
import { decodeJson, MAX_BODY_BYTES, ProtocolError, scanJson } from "./json.ts";
import type { ObjectBytesVisitor, ScannedJson } from "./json.ts";
import { Frame, MAX_AUTHORED_BYTES, retiredOps } from "./schema.ts";

const MAX_DESCRIPTOR_BYTES = 512;

export type BoundaryRole = "local-client" | "gateway-forward" | "adapter-delivery" | "remote-link";

const routed = new Set(["send", ...retiredOps] as const);

type Descriptor = Extract<Frame, { op: "roster.event" }>["event"] & { tag: "upsert" };

const decode = Schema.decodeUnknownSync(Frame, { onExcessProperty: "error" });

export function frameBodyLength(prefix: Uint8Array): number {
  if (prefix.length !== 4) {
    throw new ProtocolError();
  }

  const length = new DataView(prefix.buffer, prefix.byteOffset, 4).getUint32(0, false);

  if (length < 1 || length > MAX_BODY_BYTES) {
    throw new ProtocolError();
  }

  return length;
}

const roleOperations = {
  "local-client": new Set([
    "register",
    "close",
    "gateway.restart",
    "discover",
    "unwatch",
    ...routed,
  ] as const),
  "gateway-forward": routed,
  "adapter-delivery": new Set(["deliver", ...retiredOps] as const),
  "remote-link": new Set(["ping", "discover", "unwatch", ...routed] as const),
} satisfies Record<BoundaryRole, ReadonlySet<Frame["op"]>>;

function allowsResult(frame: Extract<Frame, { op: "result" }>, role: BoundaryRole): boolean {
  if (frame.forOp === "gateway.restart" && role !== "local-client") {
    return false;
  }

  const code = "code" in frame.outcome ? frame.outcome.code : undefined;

  return (
    (code !== "config_mismatch" && code !== "link_down") ||
    role === "local-client" ||
    role === "adapter-delivery"
  );
}

function checkRole(frame: Frame, role: BoundaryRole): void {
  if (
    (frame.op === "link.state" && role !== "adapter-delivery") ||
    (frame.op === "result" && !allowsResult(frame, role))
  ) {
    throw new ProtocolError();
  }

  if (frame.op === "result" || frame.op === "roster.event" || frame.op === "link.state") {
    return;
  }

  if (!isOneOf(roleOperations[role], frame.op)) {
    throw new ProtocolError();
  }

  if (isOneOf(routed, frame.op)) {
    const from = "from" in frame ? frame.from : undefined;

    if ((role === "local-client") !== (from === undefined)) {
      throw new ProtocolError();
    }
  }
}

const authoredFields = new Set(["content", "label", "locator"]);

function authoredBytes(value: Schema.Json): number {
  if (typeof value !== "object" || value === null) {
    return 0;
  }

  let total = 0;

  for (const [name, child] of Object.entries(value)) {
    total +=
      authoredFields.has(name) && typeof child === "string"
        ? Buffer.byteLength(child, "utf8")
        : authoredBytes(child);
  }

  return total;
}

function checkDescriptorBounds(frame: Frame): void {
  if (frame.op === "roster.event" && frame.event.tag === "upsert") {
    checkDescriptor(frame.event.peer);
  }

  if (frame.op === "result" && frame.forOp === "discover" && frame.outcome.tag === "ok") {
    for (const descriptor of frame.outcome.value.peers) {
      checkDescriptor(descriptor);
    }
  }
}

function checkDescriptor(value: Descriptor["peer"]): void {
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_DESCRIPTOR_BYTES) {
    throw new ProtocolError();
  }
}

function checkedFrame(value: Schema.Json, role: BoundaryRole): Frame {
  try {
    const frame = decode(value);
    checkRole(frame, role);
    checkDescriptorBounds(frame);

    if (authoredBytes(frame) > MAX_AUTHORED_BYTES) {
      throw new ProtocolError();
    }

    return frame;
  } catch {
    throw new ProtocolError();
  }
}

export class FrameTooLargeError extends ProtocolError {}

function encodedBody(frame: Frame): Buffer {
  const text = JSON.stringify(frame);
  const body = Buffer.from(text, "utf8");
  if (body.length > MAX_BODY_BYTES) {
    throw new FrameTooLargeError();
  }

  scanJson(text);

  return body;
}

function scannedFrame(value: ScannedJson, role: BoundaryRole): Frame {
  return checkedFrame(value, role);
}

export function validateFrame(value: Schema.Json, role: BoundaryRole): Frame {
  const frame = checkedFrame(value, role);
  encodedBody(frame);

  return frame;
}

function decodeBody(bytes: Uint8Array, role: BoundaryRole): Frame {
  let eventBytes = 0;
  let snapshotOverflow = false;

  const inspect: ObjectBytesVisitor = (path, byteLength) => {
    if (path.length === 2 && path[0] === "event" && path[1] === "peer") {
      eventBytes = byteLength;
    }

    if (
      path.length === 4 &&
      path[0] === "outcome" &&
      path[1] === "value" &&
      path[2] === "peers" &&
      typeof path[3] === "number" &&
      byteLength > MAX_DESCRIPTOR_BYTES
    ) {
      snapshotOverflow = true;
    }
  };

  const frame = scannedFrame(decodeJson(bytes, inspect), role);

  if (
    snapshotOverflow ||
    (frame.op === "roster.event" &&
      frame.event.tag === "upsert" &&
      eventBytes > MAX_DESCRIPTOR_BYTES)
  ) {
    throw new ProtocolError();
  }

  return frame;
}

export function decodeFrame(bytes: Uint8Array, role: BoundaryRole): Frame {
  const length = frameBodyLength(bytes.subarray(0, 4));

  if (bytes.length !== length + 4) {
    throw new ProtocolError();
  }

  return decodeBody(bytes.subarray(4), role);
}

export function encodeFrame(value: Schema.Json, role: BoundaryRole): Uint8Array {
  const body = encodedBody(checkedFrame(value, role));
  const bytes = new Uint8Array(body.length + 4);
  new DataView(bytes.buffer).setUint32(0, body.length, false);
  bytes.set(body, 4);

  return bytes;
}
