import { describe, expect, test } from "vitest";
import { MessageAliases } from "../adapter/aliases.js";
import { Handles, sessionHandle } from "../adapter/handles.js";
import { LinkTable } from "../adapter/links.js";
import { hexId, message, remotePeer } from "./support/frames.js";

const one = remotePeer({ sessionId: "same", runtimeNonce: "1".repeat(32) });
const two = remotePeer({ sessionId: "same", runtimeNonce: "2".repeat(32) });
const three = remotePeer({ sessionId: "same", runtimeNonce: "3".repeat(32) });
const four = remotePeer({ sessionId: "same", runtimeNonce: "4".repeat(32) });
const five = remotePeer({ sessionId: "same", runtimeNonce: "5".repeat(32) });

describe("Routing addresses", () => {
  test.each([
    ["59226", "72697", "82180", "s-ea721c9e"],
    ["72697", "82180", "59226", "s-ea721c3a"],
    ["82180", "59226", "72697", "s-ea721c16"],
  ])(
    "colliding base owners survive absence and replacement with %s listed first",
    (first, second, third, extended) => {
      const handles = new Handles();
      const a = remotePeer({ sessionId: `collision-${first}` });
      const b = remotePeer({ sessionId: `collision-${second}` });
      const c = remotePeer({ sessionId: `collision-${third}` });
      const gamma = remotePeer({ machineId: "gamma", sessionId: "collision-59226" });
      const restarted = { ...a, runtimeNonce: "e".repeat(32) };
      expect(sessionHandle("beta", "collision-59226")).toBe("s-ea72");
      expect(sessionHandle("beta", "界😀")).toBe("s-85e0");
      expect(handles.sender(a, "team")).toBe("s-ea72");
      expect(handles.list([])).toStrictEqual([]);
      expect(handles.sender(b, "team")).toBe("s-ea721c");
      expect(handles.sender(c, "team")).toBe(extended);
      expect(handles.sender(gamma, "team")).toBe("s-1269");
      expect(
        handles.list([c, b, restarted].map((peer) => ({ peer, scopeId: "other" }))),
      ).toStrictEqual([
        { peer: c, scopeId: "other", handle: extended, restarted: false },
        { peer: b, scopeId: "other", handle: "s-ea721c", restarted: false },
        { peer: restarted, scopeId: "other", handle: "s-ea72", restarted: true },
      ]);
      expect(
        ["s-ea72", "s-ea721c", extended, "s-1269"].map((handle) => handles.resolve(handle)),
      ).toStrictEqual([
        { peer: restarted, scopeId: "other" },
        { peer: b, scopeId: "other" },
        { peer: c, scopeId: "other" },
        { peer: gamma, scopeId: "team" },
      ]);
    },
  );

  test("listing keeps live slots, replaces an absent runtime once and never evicts a sender to make room", () => {
    const handles = new Handles();
    const slots = ["s-c54c", "s-c54c/2", "s-c54c/3", "s-c54c/4", "s-c54c/5"];
    expect(
      handles.list([one, two, three].map((peer) => ({ peer, scopeId: "team" }))),
    ).toStrictEqual([
      { peer: one, scopeId: "team", handle: "s-c54c", restarted: false },
      { peer: two, scopeId: "team", handle: "s-c54c/2", restarted: false },
      { peer: three, scopeId: "team", handle: "s-c54c/3", restarted: false },
    ]);
    expect(handles.resolve("s-c54c")).toStrictEqual({ peer: one, scopeId: "team" });
    const relist = [four, three, one].map((peer) => ({ peer, scopeId: "other" }));
    expect(handles.list(relist)).toStrictEqual([
      { peer: four, scopeId: "other", handle: "s-c54c/2", restarted: true },
      { peer: three, scopeId: "other", handle: "s-c54c/3", restarted: false },
      { peer: one, scopeId: "other", handle: "s-c54c", restarted: false },
    ]);
    expect(handles.list(relist).map(({ restarted }) => restarted)).toStrictEqual([
      false,
      false,
      false,
    ]);
    expect(handles.sender(five, "team")).toBe("s-c54c/4");
    expect(handles.sender(five, "other")).toBe("s-c54c/4");
    expect(handles.list([])).toStrictEqual([]);
    expect(handles.sender(two, "team")).toBe("s-c54c/5");
    expect(slots.map((handle) => handles.resolve(handle))).toStrictEqual([
      { peer: one, scopeId: "other" },
      { peer: four, scopeId: "other" },
      { peer: three, scopeId: "other" },
      { peer: five, scopeId: "team" },
      { peer: two, scopeId: "team" },
    ]);
  });

  test("display aliases are stable while active and expire in insertion order without reuse", () => {
    const common = new MessageAliases(3);
    const first = `abcd${"1".repeat(28)}`;
    const second = `abcd${"2".repeat(28)}`;
    const third = `abcd2233${"0".repeat(24)}`;
    const exact = `3f2a${"0".repeat(28)}`;
    const trace = [
      [exact, "m-3f2a", ["m-3f2a"]],
      [first, "m-abcd", ["m-3f2a", "m-abcd"]],
      [exact, "m-3f2a", ["m-3f2a", "m-abcd"]],
      [second, "m-abcd22", ["m-3f2a", "m-abcd", "m-abcd22"]],
      [third, "m-abcd2233", ["m-abcd", "m-abcd22", "m-abcd2233"]],
      [exact, "m-3f2a00", ["m-abcd22", "m-abcd2233", "m-3f2a00"]],
    ] as const;
    const all = new Set(trace.map(([, alias]) => alias));
    for (const [id, alias, active] of trace) {
      expect(common.aliasMessage(id)).toBe(alias);
      expect([...all].filter((known) => common.resolve(known) !== undefined)).toStrictEqual(active);
      expect(common.resolve(alias)).toStrictEqual({ kind: "message" });
      expect(common.resolve(id)).toBeUndefined();
    }
    const single = new MessageAliases(1);
    expect(single.aliasMessage(`1234${"a".repeat(28)}`)).toBe("m-1234");
    expect(single.aliasMessage("9".repeat(32))).toBe("m-9999");
    expect(single.resolve("m-1234")).toBeUndefined();
    expect(single.aliasMessage(`1234${"b".repeat(28)}`)).toBe("m-1234bb");
    expect(single.aliasMessage(`1234${"a".repeat(28)}`)).toBe("m-1234aa");
    expect(["m-1234", "m-9999", "m-1234bb"].map((alias) => single.resolve(alias))).toStrictEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  test("taken aliases preserve exact delivery identity past the full wire ID width", () => {
    const aliases = new MessageAliases(1);
    const messageId = "a".repeat(32);
    const prior: Array<string> = [];
    const expected = [
      ...Array.from({ length: 15 }, (_, n) => `m-${"a".repeat(4 + n * 2)}`),
      `m-${messageId}/2`,
      `m-${messageId}/3`,
    ];
    for (const [index, alias] of expected.entries()) {
      const scopeId = `scope-${index}`;
      const input = { key: scopeId, from: one, scopeId, message: message({ id: messageId }) };
      expect(aliases.aliasTaken(input)).toBe(alias);
      expect(aliases.aliasTaken(input)).toBe(alias);
      expect(aliases.resolve(alias)).toStrictEqual({
        kind: "taken",
        peer: one,
        scopeId,
        messageId,
      });
      expect(aliases.resolve(messageId)).toBeUndefined();
      expect(prior.filter((retired) => aliases.resolve(retired) !== undefined)).toStrictEqual([]);
      prior.push(alias);
    }
  });

  test("only a nonblank label write refreshes its exact runtime in the cache", () => {
    const handles = new Handles(2);
    const b = remotePeer({ sessionId: "second" });
    const c = remotePeer({ sessionId: "third" });
    const values = () => [one, b, c, two].map((peer) => handles.labelFor(peer));
    expect(handles.sender(one, "team")).toBe("s-c54c");
    handles.rememberLabel(one, "  fix-peers\u001b[31m  ");
    handles.rememberLabel(b, "  \u009b  ");
    expect(values()).toStrictEqual(["fix-peers [31m", undefined, undefined, undefined]);
    expect(handles.labelFor({ ...one, machineId: "gamma" })).toBeUndefined();
    expect(handles.labelFor({ ...one, sessionId: "another" })).toBeUndefined();
    handles.rememberLabel(b, "worktree-b");
    expect(values()).toStrictEqual(["fix-peers [31m", "worktree-b", undefined, undefined]);
    handles.rememberLabel(one, "updated");
    expect(handles.labelFor(b)).toBe("worktree-b");
    handles.list([{ peer: b, scopeId: "team" }]);
    handles.rememberLabel(b, " \t ");
    expect(handles.labelFor(b)).toBe("worktree-b");
    handles.rememberLabel(c, "worktree-c");
    expect(values()).toStrictEqual(["updated", undefined, "worktree-c", undefined]);
    expect(handles.labelOf("s-c54c")).toBe("updated");
    expect(handles.list([{ peer: two, scopeId: "other" }])).toStrictEqual([
      { peer: two, scopeId: "other", handle: "s-c54c", restarted: true },
    ]);
    expect(handles.labelOf("s-c54c")).toBeUndefined();
    expect(handles.labelFor(one)).toBe("updated");
  });

  test("keeps 512 labels by default and drops only the oldest at 513", () => {
    const handles = new Handles();
    const oldest = remotePeer({ runtimeNonce: "a".repeat(32) });
    const next = remotePeer({ runtimeNonce: "b".repeat(32) });
    const newestAtCapacity = remotePeer({ runtimeNonce: "c".repeat(32) });
    const overflow = remotePeer({ runtimeNonce: "d".repeat(32) });
    const middle = Array.from({ length: 509 }, (_, index) =>
      remotePeer({ runtimeNonce: hexId(index) }),
    );

    handles.rememberLabel(oldest, "oldest");
    handles.rememberLabel(next, "next oldest");
    for (const runtime of middle) {
      handles.rememberLabel(runtime, "middle worktree");
    }
    handles.rememberLabel(newestAtCapacity, "at capacity");

    const labels = () =>
      [oldest, next, ...middle, newestAtCapacity, overflow].map((peer) => handles.labelFor(peer));
    const retained = [
      "next oldest",
      ...Array.from({ length: 509 }, () => "middle worktree"),
      "at capacity",
    ];
    expect(labels()).toStrictEqual(["oldest", ...retained, undefined]);
    handles.rememberLabel(overflow, "new arrival");
    expect(labels()).toStrictEqual([undefined, ...retained, "new arrival"]);
  });

  test("links track state, timestamps and probe removal per machine and clear only once", () => {
    const links = new LinkTable();
    const down = { machineId: "beta", state: "down", since: 1, nextProbe: 2 } as const;
    const laptop = { machineId: "laptop", state: "up", since: 1 } as const;
    expect(links.down("beta")).toBe(false);
    expect(links.clear()).toBe(false);
    expect(links.apply(down)).toBe(true);
    expect(links.apply(laptop)).toBe(true);
    expect(links.apply(down)).toBe(false);
    expect(links.list()).toStrictEqual([down, laptop]);
    expect([links.down("beta"), links.down("laptop"), links.down("dev-01")]).toStrictEqual([
      true,
      false,
      false,
    ]);
    expect(links.apply({ ...down, since: 2 })).toBe(true);
    expect(links.apply({ ...down, since: 2, nextProbe: 3 })).toBe(true);
    expect(links.apply({ ...down, state: "probing", since: 2, nextProbe: 3 })).toBe(true);
    expect(links.down("beta")).toBe(true);
    const withoutProbe = { machineId: "beta", state: "probing", since: 2 } as const;
    expect(links.apply(withoutProbe)).toBe(true);
    expect(links.apply(withoutProbe)).toBe(false);
    expect(links.list()).toStrictEqual([withoutProbe, laptop]);
    expect(links.apply({ ...withoutProbe, state: "up" })).toBe(true);
    expect(links.down("beta")).toBe(false);
    expect(links.clear()).toBe(true);
    expect(links.list()).toStrictEqual([]);
    expect(links.clear()).toBe(false);
  });
});
