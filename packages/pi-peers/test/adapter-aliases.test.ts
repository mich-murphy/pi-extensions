import { describe, expect, test } from "vitest";
import { MessageAliases } from "../adapter/aliases.js";
import { scopedMessageKey } from "../protocol/identity.js";
import { wireDelivery } from "./inbox-session-fixture.js";

describe("MessageAliases", () => {
  test("an alias is a stable 4-hex prefix that resolves back to the id", () => {
    const aliases = new MessageAliases();
    const id = "3f2a".padEnd(32, "0");
    expect(aliases.aliasMessage(id)).toBe("m-3f2a");
    expect(aliases.aliasMessage(id)).toBe("m-3f2a");
    expect(aliases.resolve("m-3f2a")).toStrictEqual({ kind: "message", messageId: id });
  });
  test("a colliding prefix grows, and both ids keep resolving", () => {
    const aliases = new MessageAliases();
    const first = "abcd".padEnd(32, "1");
    const second = "abcd".padEnd(32, "2");
    expect(aliases.aliasMessage(first)).toBe("m-abcd");
    expect(aliases.aliasMessage(second)).toBe("m-abcd22");
    expect(aliases.resolve("m-abcd")).toStrictEqual({ kind: "message", messageId: first });
    expect(aliases.resolve("m-abcd22")).toStrictEqual({ kind: "message", messageId: second });
  });
  test("one wire id has distinct aliases for scoped keys even after exhausting its prefixes", () => {
    const aliases = new MessageAliases(1);
    const id = "a".repeat(32);
    const issued = new Set<string>();
    for (let scope = 0; scope < 17; scope++) {
      const { from, to, message } = wireDelivery(0, { id });
      const scopeId = `scope-${scope}`;
      const key = scopedMessageKey(from, to, scopeId, id);
      const alias = aliases.aliasTaken({ key, from, scopeId, message });
      expect(issued.has(alias)).toBe(false);
      issued.add(alias);
      expect(aliases.resolve(alias)).toStrictEqual({
        kind: "taken",
        peer: from,
        scopeId,
        messageId: id,
      });
    }
    expect(aliases.resolve(id)).toStrictEqual({ kind: "message", messageId: id });
  });
  test("an evicted alias is retired: never reassigned to another id", () => {
    const aliases = new MessageAliases(1);
    const old = "1234".padEnd(32, "a");
    const next = "1234".padEnd(32, "b");
    expect(aliases.aliasMessage(old)).toBe("m-1234");
    aliases.aliasMessage("9".repeat(32));
    expect(aliases.resolve("m-1234")).toBeUndefined();
    expect(aliases.aliasMessage(next)).toBe("m-1234bb");
    expect(aliases.resolve("m-1234")).toBeUndefined();
  });
});
