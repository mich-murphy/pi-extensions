import { describe, expect, onTestFinished, test, vi } from "vitest";
import { registerSession, sessionPolicy, unregisterSession } from "../session-registry.ts";
import type { SessionPolicy } from "../session-registry.ts";

const key = Symbol.for("pi-skills.sessions");
const resource = { id: "/known", kind: "skill", name: "Known" } as const;

function isolateRegistry(...initial: [] | [registry: unknown]): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  if (initial.length === 0) {
    Reflect.deleteProperty(globalThis, key);
  } else {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: initial[0],
    });
  }
  onTestFinished(() => {
    if (previous) {
      Object.defineProperty(globalThis, key, previous);
    } else {
      Reflect.deleteProperty(globalThis, key);
    }
  });
}

function owner(name: string): SessionPolicy {
  return { version: 1, match: () => name, desiredVisible: () => true };
}

function unavailable(): never {
  throw new Error("foreign registry failure");
}

class ThrowingMap extends Map<string, SessionPolicy> {
  override get(): never {
    return unavailable();
  }

  override set(): never {
    return unavailable();
  }
}

function owners() {
  return [sessionPolicy("left")?.match("/known"), sessionPolicy("right")?.match("/known")];
}

describe("Process-wide session policies", () => {
  test("leaves the registry absent on lookup and installs it on registration", () => {
    isolateRegistry();
    const policy = owner("owner-1");
    expect(sessionPolicy("parent")).toBeUndefined();
    expect(unregisterSession("parent", policy)).toBe(false);
    expect(Object.hasOwn(globalThis, key)).toBe(false);
    expect(registerSession("parent", policy)).toBe(true);
    expect(Object.getOwnPropertyDescriptor(globalThis, key)?.value).toStrictEqual(
      new Map([["parent", policy]]),
    );
    expect(sessionPolicy("parent")?.match("/known")).toBe("owner-1");
    expect(sessionPolicy("missing")).toBeUndefined();
  });

  test("only the current owner can unregister each interleaved session", () => {
    isolateRegistry(new Map());
    const first = owner("owner-1");
    const second = owner("owner-2");
    const third = owner("owner-3");
    expect(registerSession("left", first)).toBe(true);
    expect(owners()).toStrictEqual(["owner-1", undefined]);
    expect(registerSession("right", second)).toBe(true);
    expect(owners()).toStrictEqual(["owner-1", "owner-2"]);
    expect(registerSession("left", third)).toBe(true);
    expect(owners()).toStrictEqual(["owner-3", "owner-2"]);
    expect(unregisterSession("left", first)).toBe(false);
    expect(owners()).toStrictEqual(["owner-3", "owner-2"]);
    expect(unregisterSession("right", third)).toBe(false);
    expect(owners()).toStrictEqual(["owner-3", "owner-2"]);
    expect(unregisterSession("left", { ...third })).toBe(false);
    expect(owners()).toStrictEqual(["owner-3", "owner-2"]);
    expect(unregisterSession("right", second)).toBe(true);
    expect(owners()).toStrictEqual(["owner-3", undefined]);
    expect(registerSession("right", first)).toBe(true);
    expect(owners()).toStrictEqual(["owner-3", "owner-1"]);
    expect(unregisterSession("left", third)).toBe(true);
    expect(owners()).toStrictEqual([undefined, "owner-1"]);
    expect(unregisterSession("left", third)).toBe(false);
    expect(owners()).toStrictEqual([undefined, "owner-1"]);
  });

  test.each(["not a map", { blocked: true }])(
    "does not replace or use foreign registry %j",
    (foreign) => {
      isolateRegistry(foreign);
      const policy = owner("owner-1");
      expect(registerSession("parent", policy)).toBe(false);
      expect(unregisterSession("parent", policy)).toBe(false);
      expect(sessionPolicy("parent")).toBeUndefined();
      expect(Object.getOwnPropertyDescriptor(globalThis, key)?.value).toBe(foreign);
    },
  );

  test("contains errors from registry reads and writes", () => {
    const map = new ThrowingMap();
    isolateRegistry(map);
    const policy = owner("owner-1");
    expect(registerSession("parent", policy)).toBe(false);
    expect(unregisterSession("parent", policy)).toBe(false);
    expect(() => sessionPolicy("parent")).not.toThrow();
    expect(sessionPolicy("parent")).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(globalThis, key)?.value).toBe(map);
  });

  test.each([
    ["null entry", null],
    ["string entry", "owner"],
    ["version two", { ...owner("owner-2"), version: 2 }],
    ["missing matcher", { version: 1, desiredVisible: () => true }],
    ["missing visibility callback", { version: 1, match: () => "Known" }],
    ["noncallable callbacks", { version: 1, match: "Known", desiredVisible: false }],
  ])("rejects a foreign policy with %s", (_case, policy) => {
    isolateRegistry(new Map([["parent", policy]]));
    expect(sessionPolicy("parent")).toBeUndefined();
  });

  test("contains a read error from a replaced policy object", () => {
    const unavailablePolicy = Object.defineProperty(owner("owner"), "version", {
      get: unavailable,
    });
    isolateRegistry(new Map([["parent", unavailablePolicy]]));
    expect(sessionPolicy("parent")).toBeUndefined();
  });

  test("calls both version-one callbacks with live inputs, preserving false", () => {
    const match = vi
      .fn<SessionPolicy["match"]>()
      .mockReturnValueOnce("First match")
      .mockReturnValueOnce("Changed match");
    const desiredVisible = vi
      .fn<SessionPolicy["desiredVisible"]>()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    isolateRegistry(new Map([["parent", { version: 1, match, desiredVisible }]]));
    const policy = sessionPolicy("parent");
    expect(policy?.version).toBe(1);
    expect(match).not.toHaveBeenCalled();
    expect(desiredVisible).not.toHaveBeenCalled();
    expect(policy?.match("/known")).toBe("First match");
    expect(policy?.desiredVisible(resource)).toBe(false);
    expect(policy?.match("/other")).toBe("Changed match");
    expect(policy?.desiredVisible(resource)).toBe(true);
    expect(match.mock.calls).toStrictEqual([["/known"], ["/other"]]);
    expect(desiredVisible.mock.calls).toStrictEqual([[resource], [resource]]);
  });

  test.each([
    ["ignores wrong return types", () => 43, () => "yes", undefined],
    ["fails closed on a throwing matcher", unavailable, unavailable, "/known"],
  ])("%s and treats foreign visibility as unknown", (_case, match, desiredVisible, expected) => {
    isolateRegistry(new Map([["parent", { version: 1, match, desiredVisible }]]));
    const policy = sessionPolicy("parent");
    expect(policy?.version).toBe(1);
    expect(policy?.match("/known")).toBe(expected);
    expect(() => policy?.desiredVisible(resource)).not.toThrow();
    expect(policy?.desiredVisible(resource)).toBeUndefined();
  });
});
