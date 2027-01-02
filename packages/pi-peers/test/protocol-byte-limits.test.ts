import { describe, expect, test } from "vitest";
import { ProtocolError } from "../protocol/json.js";
import { decodeFrame, encodeFrame, validateFrame } from "../protocol/wire.js";
import { frameBytes, message, remotePeer, sendFrame } from "./support/frames.js";

const rid = "1".repeat(32);
const role = "local-client";
const scopes = ["a", "b", "c", "d"].map((character) => character.repeat(64));
const compact = {
  peer: remotePeer({ sessionId: "s", runtimeNonce: "a".repeat(32) }),
  label: "l",
  scopeIds: scopes,
};
const tiny = { peer: remotePeer({ sessionId: "é" }), label: "l", scopeIds: ["team"] };
const tinyWire = String.raw`{"peer":{"machineId":"beta","sessionId":"\u00e9","runtimeNonce":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"},"label":"l","scopeIds":["team"]`;

const envelopes = [
  {
    title: "roster upsert",
    before: `{"v":2,"op":"roster.event","rid":"${rid}","event":{"tag":"upsert","peer":`,
    after: "}}",
    value: (peer: typeof compact) =>
      ({ v: 2, op: "roster.event", rid, event: { tag: "upsert", peer } }) as const,
  },
  {
    title: "discovery snapshot",
    before: `{"v":2,"op":"result","rid":"${rid}","forOp":"discover","outcome":{"tag":"ok","value":{"watching":false,"peers":[`,
    after: "]}}}",
    value: (descriptor: typeof compact) =>
      ({
        v: 2,
        op: "result",
        rid,
        forOp: "discover",
        outcome: { tag: "ok", value: { watching: false, peers: [descriptor] } },
      }) as const,
  },
];

function compactDescriptor(size: number) {
  const overhead = Buffer.byteLength(JSON.stringify(compact)) - 1;
  return { ...compact, peer: { ...compact.peer, sessionId: "s".repeat(size - overhead) } };
}

function paddedDescriptor(size: number, raw = tinyWire) {
  return `${raw}${" ".repeat(size - 1 - Buffer.byteLength(raw))}}`;
}

function authored(bytes: number, width: number) {
  return width === 1
    ? "x".repeat(bytes)
    : "€".repeat(Math.floor(bytes / 3)) + "x".repeat(bytes % 3);
}

function byField(field: string, total: number, width: number) {
  const label = authored(field === "label" ? total - 24_449 : 21, width);
  const locator = authored(field === "locator" ? total - 23_553 : 31, width);
  const content = authored(total - Buffer.byteLength(label) - Buffer.byteLength(locator), width);
  return sendFrame({
    message: message({ content, refs: [{ kind: "resource", machineId: "beta", label, locator }] }),
  });
}

function expectAccepted(frame: ReturnType<typeof sendFrame>) {
  const raw = frameBytes(frame);
  expect(validateFrame(frame, role)).toStrictEqual(frame);
  expect(decodeFrame(raw, role)).toStrictEqual(frame);
  expect(Buffer.from(encodeFrame(frame, role)).subarray(0, 4)).toStrictEqual(raw.subarray(0, 4));
  expect(decodeFrame(encodeFrame(frame, role), role)).toStrictEqual(frame);
}

function expectRejected(frame: ReturnType<typeof sendFrame>) {
  expect(() => validateFrame(frame, role)).toThrow(ProtocolError);
  expect(() => encodeFrame(frame, role)).toThrow(ProtocolError);
  expect(() => decodeFrame(frameBytes(frame), role)).toThrow(ProtocolError);
}

const sums = [1, 3].flatMap((width) =>
  ["content", "label", "locator"].map((field) => ({ width, field })),
);

describe("independent decoded and serialized byte limits", () => {
  describe.each(envelopes)("$title descriptor", ({ before, after, value }) => {
    test.each([511, 512])(
      "accepts %i raw bytes even when the compact descriptor is much smaller",
      (size) => {
        expect(
          decodeFrame(frameBytes(`${before}${paddedDescriptor(size)}${after}`), role),
        ).toStrictEqual(value(tiny));
      },
    );

    test("rejects 513 raw descriptor bytes without rejecting the compact value", () => {
      expect(validateFrame(value(tiny), role)).toStrictEqual(value(tiny));
      expect(() =>
        decodeFrame(frameBytes(`${before}${paddedDescriptor(513)}${after}`), role),
      ).toThrow(ProtocolError);
    });

    test("counts literal multibyte text in the raw descriptor", () => {
      const literal = tinyWire.replace(String.raw`\u00e9`, "é");
      expect(
        decodeFrame(frameBytes(`${before}${paddedDescriptor(512, literal)}${after}`), role),
      ).toStrictEqual(value(tiny));
      expect(() =>
        decodeFrame(frameBytes(`${before}${paddedDescriptor(513, literal)}${after}`), role),
      ).toThrow(ProtocolError);
    });

    test.each([511, 512])(
      "accepts a %i-byte compact descriptor across all entry points",
      (size) => {
        const frame = value(compactDescriptor(size));
        expect(validateFrame(frame, role)).toStrictEqual(frame);
        expect(decodeFrame(frameBytes(frame), role)).toStrictEqual(frame);
        expect(decodeFrame(encodeFrame(frame, role), role)).toStrictEqual(frame);
      },
    );

    test("rejects a 513-byte compact descriptor across all entry points", () => {
      const frame = value(compactDescriptor(513));
      expect(() => validateFrame(frame, role)).toThrow(ProtocolError);
      expect(() => encodeFrame(frame, role)).toThrow(ProtocolError);
      expect(() => decodeFrame(frameBytes(frame), role)).toThrow(ProtocolError);
    });
  });

  test.each([
    { position: "middle", index: 1 },
    { position: "last", index: 2 },
  ])("checks the raw bytes of the $position discovery descriptor", ({ index }) => {
    const rawPeers = ["first", "second", "third"].map(
      (sessionId) => `${tinyWire.replace(String.raw`\u00e9`, sessionId)}}`,
    );
    const rawReply = (length: number) => {
      const peers = rawPeers.with(index, paddedDescriptor(length)).join(",");
      return frameBytes(
        `{"v":2,"op":"result","rid":"${rid}","forOp":"discover","outcome":{"tag":"ok","value":{"watching":false,"peers":[${peers}]}}}`,
      );
    };
    const expected = {
      v: 2,
      op: "result",
      rid,
      forOp: "discover",
      outcome: {
        tag: "ok",
        value: {
          watching: false,
          peers: ["first", "second", "third"].with(index, "é").map((sessionId) => ({
            peer: { machineId: "beta", sessionId, runtimeNonce: "b".repeat(32) },
            label: "l",
            scopeIds: ["team"],
          })),
        },
      },
    };
    expect(validateFrame(expected, role)).toStrictEqual(expected);
    expect(decodeFrame(rawReply(512), role)).toStrictEqual(expected);
    expect(() => decodeFrame(rawReply(513), role)).toThrow(ProtocolError);
  });

  test.each(envelopes)(
    "does not charge surrounding JSON to the $title descriptor",
    ({ before, after, value }) => {
      const padding = " ".repeat(513);
      const outside = before.replaceAll("{", `{${padding}`);
      expect(
        decodeFrame(frameBytes(`${outside}${paddedDescriptor(512)}${after}`), role),
      ).toStrictEqual(value(tiny));
    },
  );

  test("does not apply the raw descriptor budget to a delivery peer or message", () => {
    const frame = sendFrame({ message: message({ content: "work".repeat(150) }) });
    const paddedPeer = JSON.stringify(frame.to).replace("{", `{${" ".repeat(513)}`);
    const raw = JSON.stringify(frame).replace(JSON.stringify(frame.to), paddedPeer);
    expect(decodeFrame(frameBytes(raw), role)).toStrictEqual(frame);
  });

  test.each([1, 3])("counts individual content in UTF-8 bytes for width %i", (width) => {
    expectAccepted(sendFrame({ message: message({ content: authored(24_576, width) }) }));
    expectRejected(sendFrame({ message: message({ content: authored(24_577, width) }) }));
  });

  test.each(sums)(
    "enforces the recursive authored sum at the $field edge with width $width",
    ({ width, field }) => {
      expectAccepted(byField(field, 24_576, width));
      expectRejected(byField(field, 24_577, width));
    },
  );

  test("accepts escaped authored controls only when the serialized body also fits", () => {
    const base = { rid, to: remotePeer({ sessionId: "b" }) };
    const escaped = (count: number) =>
      sendFrame({
        ...base,
        message: message({ id: "2".repeat(32), kind: "request", content: "\u0001".repeat(count) }),
      });
    expectAccepted(escaped(5000));
    expectRejected(escaped(6000));
  });
});
