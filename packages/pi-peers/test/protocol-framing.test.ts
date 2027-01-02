import { describe, expect, test } from "vitest";
import { decodeJson, ProtocolError } from "../protocol/json.js";
import { decodeFrame, frameBodyLength } from "../protocol/wire.js";
import { frameBytes } from "./support/frames.js";

const register = {
  v: 2,
  op: "register",
  rid: "1".repeat(32),
  sessionId: "a",
  runtimeNonce: "a".repeat(32),
  label: "Alpha",
  scopeIds: ["team"],
} as const;
const registerText = JSON.stringify(register);

function prefix(length: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(length);
  return bytes;
}

function nested(depth: number) {
  const pairs = Array.from({ length: depth - 1 }, (_, index) =>
    index % 2 === 0 ? ["[", "]"] : ['{"x":', "}"],
  );
  return `{"x":${pairs.map(([open]) => open).join("")}1${pairs
    .toReversed()
    .map(([, close]) => close)
    .join("")}}`;
}

describe("framing and strict JSON", () => {
  test.each([1, 2, 3, 4, 32_761, 32_763, 32_764])(
    "reads unsigned big-endian declaration %i",
    (size) => {
      const bytes = Buffer.concat([Buffer.from([255]), prefix(size), Buffer.from([255])]);
      expect(frameBodyLength(bytes.subarray(1, 5))).toBe(size);
    },
  );

  test.each([0, 32_765, 32_767, 0xff_ff_ff_ff])(
    "rejects declaration %i from the prefix alone",
    (size) => {
      expect(() => frameBodyLength(prefix(size))).toThrow(ProtocolError);
    },
  );

  test.each([0, 1, 2, 3, 5])("rejects a %i-byte prefix", (size) => {
    const bytes = Buffer.concat([prefix(2), Buffer.from([0])]);
    expect(() => frameBodyLength(bytes.subarray(0, size))).toThrow(ProtocolError);
  });

  test.each([32_763, 32_764])("decodes a register with a %i-byte padded body", (size) => {
    const raw = registerText.padEnd(size, " ");
    expect(decodeJson(Buffer.from(raw))).toStrictEqual(register);
    expect(decodeFrame(frameBytes(raw), "local-client")).toStrictEqual(register);
  });

  test("rejects an oversized body, short body and trailing byte", () => {
    const oversized = registerText.padEnd(32_765, " ");
    expect(() => decodeJson(Buffer.from(oversized))).toThrow(ProtocolError);
    expect(() => decodeFrame(frameBytes(oversized), "local-client")).toThrow(ProtocolError);
    const framed = frameBytes(registerText);
    expect(() => decodeFrame(framed.subarray(0, -1), "local-client")).toThrow(ProtocolError);
    expect(() => decodeFrame(Buffer.concat([framed, Buffer.from(" ")]), "local-client")).toThrow(
      ProtocolError,
    );
    expect(decodeJson(Buffer.from("{}"))).toStrictEqual({});
    expect(() => decodeJson(Buffer.from("{"))).toThrow(ProtocolError);
  });

  test("decodes legal whitespace, booleans, canonical numbers and escaped quotes and slashes", () => {
    const raw = `\t\r\n ${String.raw`{"x":[{"item":"a\/b"},{"item":"a\"b\\"}],"numbers":[0,1000000,9007199254740991],"booleans":[true,false]}`} \n`;
    expect(decodeJson(Buffer.from(raw))).toStrictEqual({
      x: [{ item: "a/b" }, { item: 'a"b\\' }],
      numbers: [0, 1_000_000, Number.MAX_SAFE_INTEGER],
      booleans: [true, false],
    });
    expect(() => decodeJson(Buffer.from("\u00a0{}"))).toThrow(ProtocolError);
    expect(() => decodeJson(Buffer.from('{"x":[1,]}'))).toThrow(ProtocolError);
    expect(() => decodeJson(Buffer.from(String.raw`{"x":{"a":1,"\u0061":2}}`))).toThrow(
      ProtocolError,
    );
    expect(() =>
      decodeFrame(frameBytes(`${registerText.slice(0, -1)},"\\u0076":2}`), "local-client"),
    ).toThrow(ProtocolError);
  });

  test("reports zero-based paths and exact raw object bytes despite separators with whitespace", () => {
    const first = '{ "é" \t: [ \r ] }';
    const second = "{ \n }";
    const body = `{ "rows" \t: [ ${first} \n, ${second} \r ] \t, "ok" : true }`;
    const visited: Array<{ path: ReadonlyArray<string | number>; bytes: number }> = [];
    expect(
      decodeJson(Buffer.from(body), (path, bytes) => visited.push({ path, bytes })),
    ).toStrictEqual({
      rows: [{ é: [] }, {}],
      ok: true,
    });
    expect(visited).toStrictEqual([
      { path: ["rows", 0], bytes: Buffer.byteLength(first) },
      { path: ["rows", 1], bytes: Buffer.byteLength(second) },
      { path: [], bytes: Buffer.byteLength(body) },
    ]);
  });

  test("reports an oversized body as a protocol error without visiting it", () => {
    const bodies: Array<number> = [];
    expect(() =>
      decodeJson(Buffer.from("{}".padEnd(32_765)), (_path, bytes) => bodies.push(bytes)),
    ).toThrow(expect.objectContaining({ name: "ProtocolError" }));
    expect(bodies).toStrictEqual([]);
  });

  test("does not visit a root array or an object with a noncanonical scalar", () => {
    const paths: Array<ReadonlyArray<string | number>> = [];
    for (const raw of ["[{}]", '{"n":-1,"tail":{}}']) {
      expect(() => decodeJson(Buffer.from(raw), (path) => paths.push(path))).toThrow(ProtocolError);
    }
    expect(paths).toStrictEqual([]);
  });

  test.each([
    ["a key", "high", String.raw`{"\ud800":1}`],
    ["a key", "low", String.raw`{"\udc00":1}`],
    ["a value", "high", String.raw`{"x":"\ud800"}`],
    ["a value", "low", String.raw`{"x":"\udc00"}`],
    ["a nested key", "high", String.raw`{"x":{"\ud800":1}}`],
    ["a nested key", "low", String.raw`{"x":{"\udc00":1}}`],
    ["a nested value", "high", String.raw`{"x":{"y":"\ud800"}}`],
    ["a nested value", "low", String.raw`{"x":{"y":"\udc00"}}`],
    ["an array element", "high", String.raw`{"x":["\ud800"]}`],
    ["an array element", "low", String.raw`{"x":["\udc00"]}`],
  ])("decoding %s with a lone %s surrogate throws a protocol error", (_place, _half, raw) => {
    expect(() => decodeJson(Buffer.from(raw))).toThrow(ProtocolError);
  });

  test("decoding valid surrogate pairs preserves the key and array value", () => {
    const raw = String.raw`{"\ud83d\ude00":["before \ud83d\ude00 after"]}`;
    expect(decodeJson(Buffer.from(raw))).toStrictEqual({ "😀": ["before 😀 after"] });
  });

  test("accepts empty arrays and counts array items and mixed containers independently", () => {
    const items = Array.from({ length: 64 }, () => 1);
    expect(decodeJson(Buffer.from('{"x":[]}'))).toStrictEqual({ x: [] });
    expect(decodeJson(Buffer.from(`{"x":[${items.join(",")}]}`))).toStrictEqual({ x: items });
    expect(() => decodeJson(Buffer.from(`{"x":[${items.join(",")},1]}`))).toThrow(ProtocolError);
    expect(decodeJson(Buffer.from(nested(16)))).toStrictEqual({
      x: [{ x: [{ x: [{ x: [{ x: [{ x: [{ x: [{ x: [1] }] }] }] }] }] }] }],
    });
    expect(() => decodeJson(Buffer.from(nested(17)))).toThrow(ProtocolError);
  });
});
