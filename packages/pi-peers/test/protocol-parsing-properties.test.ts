import assert from "node:assert/strict";
import {
  arrays,
  binary,
  integers,
  oneOf,
  sampledFrom,
  text,
  tuples,
} from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings.js";
import { decodeJson, ProtocolError } from "../protocol/json.js";
import { decodeFrame, encodeFrame } from "../protocol/wire.js";
import type { BoundaryRole } from "../protocol/wire.js";
import { frameBytes, message, remotePeer, sendFrame } from "./support/frames.js";

const rid = "1".repeat(32);
const local = "local-client";
const frameRoles = [local, "adapter-delivery", "remote-link", "gateway-forward"] as const;
const originals = [
  { role: local, frame: sendFrame({ message: message({ content: "hi 😀" }) }) },
  { role: local, frame: { v: 2, op: "discover", rid, watch: false, scopeIds: ["team"] } },
  {
    role: local,
    frame: {
      v: 2,
      op: "register",
      rid,
      sessionId: "s",
      runtimeNonce: "a".repeat(32),
      scopeIds: ["team"],
      label: "L",
    },
  },
  { role: "remote-link", frame: { v: 2, op: "ping", rid } },
  {
    role: "adapter-delivery",
    frame: { v: 2, op: "roster.event", rid, event: { tag: "remove", peer: remotePeer() } },
  },
] as const;

function withPrefix(body: Uint8Array) {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

function protocolValue<T>(decode: () => T) {
  try {
    return decode();
  } catch (error) {
    assert.ok(error instanceof ProtocolError);
    assert.equal(error.message, "Invalid session communication frame");
    return undefined;
  }
}

function assertFrameRoundTrip(bytes: Uint8Array, role: BoundaryRole) {
  const value = protocolValue(() => decodeFrame(bytes, role));
  if (value !== undefined) {
    assert.deepEqual(decodeFrame(encodeFrame(value, role), role), value);
  }
}

function assertObjectRoundTrip(bytes: Uint8Array) {
  const value = protocolValue(() => decodeJson(bytes));
  if (value !== undefined) {
    assert.deepEqual(decodeJson(Buffer.from(JSON.stringify(value))), value);
  }
}

const utfPieces = [
  { name: "ascii", bytes: [0x61] },
  { name: "two bytes", bytes: [0xc3, 0xa9] },
  { name: "three bytes", bytes: [0xe7, 0x95, 0x8c] },
  { name: "four bytes", bytes: [0xf0, 0x9f, 0x98, 0x80] },
  { name: "scalar maximum", bytes: [0xf4, 0x8f, 0xbf, 0xbf] },
  { name: "BOM inside a string", bytes: [0xef, 0xbb, 0xbf] },
  { name: "overlong NUL", bytes: [0xc0, 0x80] },
  { name: "overlong three bytes", bytes: [0xe0, 0x80, 0xaf] },
  { name: "overlong four bytes", bytes: [0xf0, 0x80, 0x80, 0xaf] },
  { name: "encoded surrogate", bytes: [0xed, 0xa0, 0x80] },
  { name: "above scalar maximum", bytes: [0xf4, 0x90, 0x80, 0x80] },
  { name: "partial two bytes", bytes: [0xc3] },
  { name: "partial three bytes", bytes: [0xe7, 0x95] },
  { name: "partial four bytes", bytes: [0xf0, 0x9f, 0x98] },
  { name: "unexpected continuations", bytes: [0x80, 0xa9] },
  { name: "invalid lead", bytes: [0xff] },
];
const utfOracle = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function assertFatalUtf8(content: Buffer) {
  const json = Buffer.concat([Buffer.from('{"content":"'), content, Buffer.from('"}')]);
  let decoded: string;
  try {
    decoded = utfOracle.decode(content);
  } catch {
    assert.throws(() => decodeJson(json), ProtocolError);
    return;
  }
  assert.deepEqual(decodeJson(json), { content: decoded });
}

describe("wire decoder totality and Unicode", () => {
  test("round-trips accepted mutated frames and rejects arbitrary invalid bytes with a protocol error", () => {
    assertHegel(propertySettings(150), (tc) => {
      const role = tc.draw(sampledFrom(frameRoles));
      const bytes = tc.draw(binary({ maxSize: 200 }));
      assertFrameRoundTrip(bytes, role);
      assertFrameRoundTrip(withPrefix(bytes), role);
      const original = tc.draw(sampledFrom(originals));
      const edited = frameBytes(JSON.stringify(original.frame));
      const changes = tc.draw(
        arrays(
          tuples(
            integers({ minValue: 0, maxValue: 400 }),
            integers({ minValue: 0, maxValue: 255 }),
          ),
          { minSize: 1, maxSize: 3 },
        ),
      );
      for (const [position, byte] of changes) {
        edited[position % edited.length] = byte;
      }
      for (const probe of new Set([role, original.role])) {
        assertFrameRoundTrip(edited, probe);
        assertFrameRoundTrip(withPrefix(edited.subarray(4)), probe);
      }
      assertObjectRoundTrip(tc.draw(binary({ maxSize: 100 })));
      const raw = tc.draw(
        oneOf(
          text({ maxSize: 60 }),
          arrays(sampledFrom('{[,:]}"\\1230e-+.falstrun \r\n'.split("")), { maxSize: 60 }).map(
            (chars) => chars.join(""),
          ),
        ),
      );
      assertObjectRoundTrip(Buffer.from(raw));
    });
  });

  test.each(utfPieces)("decodes UTF-8 without repairing $name", ({ bytes }) => {
    assertFatalUtf8(Buffer.from(bytes));
  });

  test("agrees with fatal UTF-8 decoding across adjoining byte pieces", () => {
    assertHegel(propertySettings(100), (tc) => {
      const continuations = integers({ minValue: 0x80, maxValue: 0xbf }).map((value) => [value]);
      const pieces = tc.draw(
        arrays(oneOf(sampledFrom(utfPieces.map(({ bytes }) => bytes)), continuations), {
          minSize: 1,
          maxSize: 6,
        }),
      );
      assertFatalUtf8(Buffer.from(pieces.flat()));
    });
  });

  test("rejects every standalone UTF-8 continuation byte", () => {
    for (let byte = 0x80; byte <= 0xbf; byte++) {
      const raw = Buffer.concat([
        Buffer.from('{"content":"'),
        Buffer.from([byte]),
        Buffer.from('"}'),
      ]);
      assert.throws(() => decodeJson(raw), ProtocolError);
    }
  });

  test("rejects unpaired UTF-16 surrogates on both encode and escaped decode", () => {
    assertHegel(propertySettings(100), (tc) => {
      const chars = tc.draw(arrays(integers({ minValue: 0x41, maxValue: 0x7e }), { maxSize: 8 }));
      const start = String.fromCodePoint(...chars);
      const half = tc.draw(integers({ minValue: 0xd8_00, maxValue: 0xdf_ff }));
      const value = sendFrame({
        message: message({ content: start + String.fromCodePoint(half) }),
      });
      assert.throws(() => encodeFrame(value, local), ProtocolError);
      assert.throws(() => decodeFrame(frameBytes(value), local), ProtocolError);
      const pair = String.fromCodePoint(
        tc.draw(integers({ minValue: 0x1_00_00, maxValue: 0x10_ff_ff })),
      );
      const good = sendFrame({ message: message({ content: start + pair }) });
      assert.deepEqual(decodeFrame(encodeFrame(good, local), local), good);
    });
  });
});
