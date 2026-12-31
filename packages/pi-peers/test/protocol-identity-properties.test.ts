import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import {
  arrays,
  binary,
  booleans,
  integers,
  oneOf,
  permutations,
  sampledFrom,
  sets,
  text,
} from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings.js";
import { messageFingerprint, scopedMessageKey, stableValue } from "../protocol/identity.js";
import { decodeFrame } from "../protocol/wire.js";
import { frameBytes, message, remotePeer, sendFrame } from "./support/frames.js";

const candidates = [
  "é",
  "e\u0301",
  "Å",
  "Å",
  "B",
  "a",
  "-",
  "\0",
  "\uE000",
  "\uFFFF",
  "😀",
  "2",
  "10",
  "01",
  "4294967294",
  "4294967295",
];
const arbitraryKey = oneOf(sampledFrom(candidates), text({ maxSize: 8 }));

function arrayIndex(key: string) {
  return /^(?:0|[1-9][0-9]*)$/u.test(key) && Number(key) < 0xff_ff_ff_ff ? Number(key) : undefined;
}

function compareKeys(left: string, right: string) {
  const a = arrayIndex(left);
  const b = arrayIndex(right);
  if (a !== undefined || b !== undefined) {
    return (a ?? Infinity) - (b ?? Infinity);
  }
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const delta = (left[index]?.codePointAt(0) ?? 0) - (right[index]?.codePointAt(0) ?? 0);
    if (delta !== 0) {
      return delta;
    }
  }
  return left.length - right.length;
}

function decodeMessage(raw: string) {
  const decoded = decodeFrame(frameBytes(raw), "local-client");
  assert.equal(decoded.op, "send");
  return decoded.message;
}

function wire(content: string, reversed: boolean) {
  const { message: body, ...envelope } = sendFrame();
  const fields = `"id":"${body.id}","kind":"update","format":"text"`;
  const bodyText = reversed
    ? `"content":"${content}","format":"text","kind":"update","id":"${body.id}"`
    : `${fields},"content":${JSON.stringify(content)}`;
  return `${JSON.stringify(envelope).slice(0, -1)},"message":{${bodyText}}}`;
}

function escapedLatin1(content: string) {
  return content
    .split("")
    .map((char) => `\\u${(char.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`)
    .join("");
}

const keyPart = oneOf(
  sampledFrom(["", ",", "][", '"', "\\", "/", "a,b", "a][b", "é", "e\u0301"]),
  text({ maxSize: 10 }),
);
function drawAlternate(tc: TestCase, base: ReadonlyArray<string>) {
  return base.map((part) => (tc.draw(booleans()) ? part : tc.draw(keyPart)));
}

function keyFor(parts: ReadonlyArray<string>) {
  const [a = "", b = "", c = "", d = "", e = "", f = "", g = "", h = ""] = parts;
  return scopedMessageKey(
    { machineId: a, sessionId: b, runtimeNonce: c },
    { machineId: d, sessionId: e, runtimeNonce: f },
    g,
    h,
  );
}

describe("canonical message identity", () => {
  test("sorts composed, decomposed and case-variant keys without normalization or locale rules", () => {
    const first = { é: 1, "e\u0301": 2, a: 3, B: 4 };
    const second = { B: 4, a: 3, "e\u0301": 2, é: 1 };
    expect(JSON.stringify(stableValue(first))).toBe('{"B":4,"a":3,"e\u0301":2,"é":1}');
    expect(JSON.stringify(stableValue(second))).toBe('{"B":4,"a":3,"e\u0301":2,"é":1}');
  });

  test("uses numeric indices then UTF-16 units recursively while preserving array order", () => {
    assertHegel(propertySettings(100, 424_242n), (tc) => {
      const keys = [...tc.draw(sets(arbitraryKey, { maxSize: 6 }))];
      const shuffled = tc.draw(permutations(keys));
      const order = keys.toSorted(compareKeys);
      const expected = `{"B":false,"a":[{${order.map((key) => `${JSON.stringify(key)}:${keys.indexOf(key)}`).join(",")}},2,1]}`;
      const original = Object.fromEntries(keys.map((key, index) => [key, index]));
      const alternate = Object.fromEntries(shuffled.map((key) => [key, keys.indexOf(key)]));
      assert.equal(JSON.stringify(stableValue({ a: [original, 2, 1], B: false })), expected);
      assert.equal(JSON.stringify(stableValue({ B: false, a: [alternate, 2, 1] })), expected);
    });
  });

  test("identifies decoded authored content rather than its escape spelling or field order", () => {
    assertHegel(propertySettings(100), (tc) => {
      const content = `content:${String.fromCodePoint(...tc.draw(binary({ maxSize: 64 })))}`;
      const escaped = escapedLatin1(content);
      const literal = decodeMessage(wire(content, false));
      const alternate = decodeMessage(wire(escaped, true));
      assert.deepEqual(alternate, literal);
      assert.equal(messageFingerprint(literal), messageFingerprint(alternate));
      assert.notEqual(
        messageFingerprint(literal),
        messageFingerprint({ ...literal, content: `${content}!` }),
      );
    });
  });

  test("distinguishes exact Unicode, reference order and absent references but not nested key insertion order", () => {
    const original = message({ content: "é" });
    expect(messageFingerprint(original)).not.toBe(
      messageFingerprint({ ...original, content: "e\u0301" }),
    );
    expect(messageFingerprint(original)).not.toBe(messageFingerprint({ ...original, refs: [] }));
    const ref = { kind: "publication", publisher: remotePeer(), key: "k", revision: 1 } as const;
    const reordered = {
      revision: 1,
      key: "k",
      publisher: {
        runtimeNonce: ref.publisher.runtimeNonce,
        sessionId: ref.publisher.sessionId,
        machineId: ref.publisher.machineId,
      },
      kind: "publication",
    } as const;
    const resource = { kind: "resource", machineId: "beta", locator: "x" } as const;
    const withRefs = { ...original, refs: [ref, resource] };
    expect(messageFingerprint(withRefs)).toBe(
      messageFingerprint({ ...original, refs: [reordered, resource] }),
    );
    expect(messageFingerprint(withRefs)).not.toBe(
      messageFingerprint({ ...original, refs: [resource, ref] }),
    );
  });

  test("keys every scoped address field without aliasing shifted separators", () => {
    assertHegel(propertySettings(100), (tc) => {
      const base = tc.draw(arrays(keyPart, { minSize: 8, maxSize: 8 }));
      assert.deepEqual(JSON.parse(keyFor(base)), base);
      const alternative = drawAlternate(tc, base);
      assert.equal(
        keyFor(base) === keyFor(alternative),
        base.every((value, index) => value === alternative[index]),
      );
      const index = tc.draw(integers({ minValue: 0, maxValue: 6 }));
      const separator = tc.draw(sampledFrom([",", "][", '"', "\\", "/"]));
      const left = base.with(index, `a${separator}b`).with(index + 1, "c");
      const right = base.with(index, "a").with(index + 1, `b${separator}c`);
      assert.notEqual(keyFor(left), keyFor(right));
    });
  });
});
