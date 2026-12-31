import assert from "node:assert/strict";
import { describe, expect, test } from "vitest";
import type { Frame, PeerRef } from "../protocol/schema.js";
import { memoryAdapterSession } from "./support/adapter-session.js";
import { testClock } from "./support/clock.js";
import {
  admitted,
  config,
  hexId,
  peer,
  remotePeer,
  result,
  wireDelivery,
} from "./support/frames.js";

const sender = remotePeer();
const another = remotePeer({ machineId: "another" });
const replacement = remotePeer({ runtimeNonce: "e".repeat(32) });
const local = peer({ sessionId: "local" });
const handle = "s-ed2e";
const id = "00000000000000000000000000000200";
const missing = "replyTo does not match a message you took; use the id shown by peers_take.";
const unavailable =
  "Peers is not connected, or that scope is not available to this session. Ask the user to run `/peers status`.";
const invalid = "The arguments were rejected before anything was sent. Check them.";
const localRefusal =
  "Not delivered. This machine's peers configuration does not grant `push` in scope team. Do not retry; tell the user, who can turn it on under Permissions in `/peers setup`.";
const remoteRefusal =
  "Not delivered. beta refused it: the tailnet policy does not grant this machine `push` on beta in scope other, so at most a reply to a message that session sent you can go through. Do not retry; tell the user, who can add `push` to the grant or pass the message on.";
const replyRefusal =
  "Not delivered. beta refused it: the tailnet policy does not grant this machine `push` on beta in scope team, and either does not grant `reply` or the message it answers has no open reply window. The destination's reply window starts at the original send (2 hours by default). It allows one reply and up to 8 updates. Restarting the destination's gateway forgets open windows. Do not retry; tell the user.";
const uncertain =
  "It may have arrived. Do not send it again; ask the recipient whether it arrived.";
const authored = { kind: "reply", to: handle, content: "answer", format: "text" } as const;
const idPattern = /^[0-9a-f]{32}$/u;
const aliasPattern = /^m-[0-9a-f]{4,32}(?:\/\d+)?$/u;

const wireId: unknown = expect.stringMatching(idPattern);
const visibleAlias: unknown = expect.stringMatching(aliasPattern);

type Host = ReturnType<typeof memoryAdapterSession>;
type Descriptor = Extract<
  Extract<Frame, { op: "result"; forOp: "discover" }>["outcome"],
  { tag: "ok" }
>["value"]["peers"][number];

function roster(host: Host, peers: ReadonlyArray<Descriptor>) {
  host.responder.request = async (request) => {
    assert(request.op === "discover" || request.op === "send");
    return request.op === "discover"
      ? result("discover", request.rid, {
          tag: "ok",
          value: { peers: [...peers], watching: false },
        })
      : result("send", request.rid, admitted(request.message.id));
  };
}

function sends(host: Host) {
  return host.requests.items.filter((request) => request.op === "send");
}

async function setup() {
  testClock();
  const host = memoryAdapterSession({
    config: config({
      scopeIds: ["team", "other"],
      policies: [{ machineId: "alpha", scopeId: "team", permissions: ["discover"] }],
    }),
  });
  await host.register();
  return host;
}

function descriptor(identity: PeerRef, scopeIds: Array<string>, label = "review"): Descriptor {
  return { peer: identity, scopeIds, label };
}

async function take(host: Host) {
  const taken = await host.run("peers_take");
  const { value } = taken.details;
  assert("messages" in value);
  expect(taken.isError).toBeUndefined();
  return value.messages;
}

function rejected(note: string, code = "invalid_input") {
  return {
    isError: true,
    content: [{ type: "text", text: note }],
    details: { value: { tag: "error", code, note } },
  };
}

function assertAnswer(host: Host, scopeId: string, kind: "reply" | "request" | "update" = "reply") {
  expect(sends(host).slice(-1)).toStrictEqual([
    {
      v: 2,
      op: "send",
      rid: wireId,
      budgetMs: 15_000,
      to: sender,
      scopeId,
      message: {
        id: wireId,
        kind,
        format: "text",
        content: "answer",
        replyTo: { sender, messageId: id },
      },
    },
  ]);
}

async function refuseReply(host: Host, replyTo: string, note = missing, to = handle) {
  const before = sends(host).length;
  await expect(host.run("peers_send", { ...authored, to, replyTo })).resolves.toStrictEqual(
    rejected(note),
  );
  expect(sends(host)).toHaveLength(before);
}

function outcomeShown(
  shown: Awaited<ReturnType<Host["run"]>>,
  note: string,
  outcome: "not_admitted" | "unknown",
  code: string,
  to: string,
) {
  const value = shown.details.value;
  assert("outcome" in value);
  expect(value).toStrictEqual({
    to,
    toLabel: "review",
    id: visibleAlias,
    messageId: wireId,
    outcome: { tag: outcome, messageId: value.messageId, code },
    note,
  });
  expect(shown.content).toStrictEqual([{ type: "text", text: `${note}\nid ${value.id}` }]);
  return value.messageId;
}

describe("Routing replies", () => {
  test("a taken alias answers the original route but a relisted restart or another machine cannot answer", async () => {
    const host = await setup();
    roster(host, [descriptor(sender, ["other"]), descriptor(another, ["team"])]);
    await host.run("peers_list");
    const original = wireDelivery(512);
    expect(host.deliver(original).outcome).toStrictEqual({
      tag: "admitted",
      messageId: id,
      correlation: "none",
      durable: false,
    });
    const [first] = await take(host);
    expect(first).toMatchObject({
      id: "m-0000",
      messageId: id,
      sender,
      scopeId: "team",
      from: handle,
    });
    expect(host.deliver({ ...original, rid: hexId(900) }).outcome).toStrictEqual({
      tag: "admitted",
      messageId: id,
      correlation: "none",
      durable: false,
    });
    await expect(take(host)).resolves.toStrictEqual([]);
    await refuseReply(host, id);
    await refuseReply(
      host,
      "m-0000",
      "replyTo is a message from a different session; set to to the handle it came from.",
      "s-0a84",
    );
    host.deliver(wireDelivery(513, { scopeId: "other" }));
    await expect(take(host)).resolves.toMatchObject([
      { id: "m-000000", messageId: "00000000000000000000000000000201", scopeId: "other", sender },
    ]);
    await expect(host.run("peers_send", { ...authored, replyTo: "m-0000" })).resolves.toMatchObject(
      {
        details: { value: { outcome: { tag: "admitted", correlation: "none", durable: false } } },
      },
    );
    expect(sends(host)).toHaveLength(1);
    assertAnswer(host, "team");
    roster(host, [descriptor(replacement, ["other"])]);
    await expect(host.run("peers_list")).resolves.toMatchObject({
      details: {
        value: { peers: [{ handle, peer: replacement, scopeId: "other", restarted: true }] },
      },
    });
    await refuseReply(
      host,
      "m-0000",
      "The session that sent that message has restarted, so a reply cannot reach it. Send it a new update instead.",
    );
  });

  test("a sent alias remains display-only after taking an incoming message with that wire ID", async () => {
    const host = await setup();
    roster(host, [descriptor(sender, ["team"])]);
    await host.run("peers_list");
    const sent = await host.run("peers_send", { ...authored, kind: "update" });
    const value = sent.details.value;
    assert("outcome" in value);
    expect(value).toMatchObject({
      id: visibleAlias,
      messageId: wireId,
      outcome: { tag: "admitted" },
    });
    await refuseReply(host, value.id);
    const original = wireDelivery(512);
    host.deliver({ ...original, message: { ...original.message, id: value.messageId } });
    const [taken] = await take(host);
    assert(taken);
    expect(taken.id).not.toBe(value.id);
    await refuseReply(host, value.id);
    await refuseReply(host, value.messageId);
    await host.run("peers_send", { ...authored, replyTo: taken.id });
    expect(sends(host)).toHaveLength(2);
    expect(sends(host)[1]?.message.replyTo).toStrictEqual({ sender, messageId: value.messageId });
  });

  test.each(["team", "other"])(
    "raw replies stay invalid after another sender uses the same ID in %s",
    async (scopeId) => {
      const host = await setup();
      roster(host, [descriptor(sender, ["team"])]);
      await host.run("peers_list");
      host.deliver(wireDelivery(512));
      await expect(take(host)).resolves.toMatchObject([{ id: "m-0000", sender, scopeId: "team" }]);
      await refuseReply(host, id);
      host.deliver(wireDelivery(512, { from: another, scopeId }));
      await expect(take(host)).resolves.toMatchObject([
        { id: "m-000000", sender: another, scopeId },
      ]);
      roster(host, [descriptor(sender, ["other"])]);
      await host.run("peers_list");
      await refuseReply(host, id);
      await refuseReply(
        host,
        "m-000000",
        "replyTo is a message from a different session; set to to the handle it came from.",
      );
      await host.run("peers_send", { ...authored, replyTo: "m-0000" });
      expect(sends(host)).toHaveLength(1);
      assertAnswer(host, "team");
    },
  );

  test.each([
    { mode: "together", scopes: ["team", "other"], kinds: ["reply", "update"] },
    { mode: "separately", scopes: ["other", "team"], kinds: ["request", "reply"] },
  ] as const)(
    "taking same-ID deliveries $mode keeps one usable reply alias per scope",
    async ({ mode, scopes, kinds }) => {
      const host = await setup();
      roster(host, [descriptor(sender, ["other"])]);
      await host.run("peers_list");
      const first = wireDelivery(512, { scopeId: scopes[0] });
      const second = wireDelivery(512, { scopeId: scopes[1] });
      const strategies = {
        together: async () => {
          host.deliver(first);
          host.deliver(second);
          return take(host);
        },
        separately: async () => {
          host.deliver(first);
          const firstRows = await take(host);
          host.deliver(second);
          return [...firstRows, ...(await take(host))];
        },
      };
      await expect(strategies[mode]()).resolves.toMatchObject([
        { id: "m-0000", messageId: id, sender, scopeId: scopes[0] },
        { id: "m-000000", messageId: id, sender, scopeId: scopes[1] },
      ]);
      await refuseReply(host, id);
      await host.run("peers_send", { ...authored, kind: kinds[1], replyTo: "m-000000" });
      expect(sends(host)).toHaveLength(1);
      assertAnswer(host, scopes[1], kinds[1]);
      await host.run("peers_send", { ...authored, kind: kinds[0], replyTo: "m-0000" });
      expect(sends(host)).toHaveLength(2);
      assertAnswer(host, scopes[0], kinds[0]);
    },
  );

  test("a taken route remains available after 257 later messages are taken", async () => {
    const host = await setup();
    roster(host, [descriptor(sender, ["team"])]);
    await host.run("peers_list");
    host.deliver(wireDelivery(512, { scopeId: "other" }));
    await expect(take(host)).resolves.toMatchObject([
      { id: "m-0000", messageId: id, scopeId: "other" },
    ]);
    for (let serial = 0; serial < 257; serial += 1) {
      host.deliver(wireDelivery(serial));
      await expect(take(host)).resolves.toMatchObject([
        { messageId: serial.toString(16).padStart(32, "0"), scopeId: "team" },
      ]);
    }
    await host.run("peers_send", { ...authored, replyTo: "m-0000" });
    expect(sends(host)).toHaveLength(1);
    assertAnswer(host, "other");
  });

  test("the default alias limit expires only the oldest taken route when one more alias is issued", async () => {
    const host = await setup();
    roster(host, [descriptor(sender, ["team"])]);
    await host.run("peers_list");
    host.deliver(wireDelivery(512));
    host.deliver(wireDelivery(512, { scopeId: "other" }));
    await expect(take(host)).resolves.toMatchObject([
      { id: "m-0000", scopeId: "team" },
      { id: "m-000000", scopeId: "other" },
    ]);
    for (let serial = 0; serial < 4094; serial += 1) {
      host.session.aliases.aliasMessage(hexId(serial));
    }
    expect(host.session.aliases.resolve("m-0000")).toStrictEqual({
      kind: "taken",
      peer: sender,
      scopeId: "team",
      messageId: id,
    });
    host.session.aliases.aliasMessage(hexId(4094));
    await refuseReply(host, "m-0000");
    await refuseReply(host, id);
    await host.run("peers_send", { ...authored, replyTo: "m-000000" });
    expect(sends(host)).toHaveLength(1);
    assertAnswer(host, "other");
  });

  test.each([
    ["other", "team"],
    ["team", "other"],
  ] as const)(
    "lists exact runtimes in allowed scopes with descriptor ordering %s then %s",
    async (first, second) => {
      const host = await setup();
      const advertised = [first, second];
      const own = peer();
      const sameSession = peer({ runtimeNonce: "c".repeat(32) });
      roster(host, [
        descriptor(local, advertised),
        descriptor(own, ["team"], "mine"),
        descriptor(sameSession, advertised, "not me"),
        descriptor(sender, advertised, "remote"),
      ]);
      const listed = await host.run("peers_list");
      const rows = [
        { handle: "s-aa35", machine: "alpha", label: "review", self: false, restarted: false },
        { handle: "s-818f", machine: "alpha", label: "mine", self: true, restarted: false },
        { handle: "s-818f/2", machine: "alpha", label: "not me", self: false, restarted: false },
        { handle, machine: "beta", label: "remote", self: false, restarted: false },
      ];
      expect(listed.structuredContent).toStrictEqual({ ok: true, peers: rows });
      expect(listed.details.value).toStrictEqual({
        peers: [
          { ...rows[0], peer: local, scopeId: "team" },
          { ...rows[1], peer: own, scopeId: "team" },
          { ...rows[2], peer: sameSession, scopeId: "team" },
          { ...rows[3], peer: sender, scopeId: first },
        ],
      });
      expect(host.session.handles.resolve("s-aa35")).toStrictEqual({
        peer: local,
        scopeId: "team",
      });
      expect(host.session.handles.resolve(handle)).toStrictEqual({ peer: sender, scopeId: first });
      const denied = await host.run("peers_send", { ...authored, kind: "update", to: "s-aa35" });
      expect(denied.isError).toBe(true);
      outcomeShown(denied, localRefusal, "not_admitted", "forbidden", "s-aa35");
      expect(sends(host)).toStrictEqual([]);
    },
  );

  test("a removed scope or malformed send is refused before writing to the gateway", async () => {
    const host = await setup();
    roster(host, [descriptor(sender, ["other"])]);
    await host.run("peers_list");
    await host.register(["team"]);
    const denied = await host.run("peers_send", { ...authored, kind: "update" });
    expect(denied.isError).toBe(true);
    outcomeShown(denied, `Not delivered. ${unavailable}`, "not_admitted", "unavailable", handle);
    await expect(
      host.run("peers_send", { ...authored, kind: "update", content: false }),
    ).resolves.toStrictEqual(rejected(invalid));
    expect(sends(host)).toStrictEqual([]);
    host.disconnect();
    const before = host.requests.items.length;
    await expect(host.run("peers_list")).resolves.toStrictEqual({
      ...rejected(unavailable, "unavailable"),
      structuredContent: { ok: false, code: "unavailable", note: unavailable },
    });
    expect(host.requests.items).toHaveLength(before);
  });

  test.each([
    {
      scenario: "refused request",
      outcome: { tag: "not_admitted", code: "forbidden" },
      kind: "request",
      scopeId: "other",
      replyTo: undefined,
      note: remoteRefusal,
      isError: true,
    },
    {
      scenario: "refused correlated reply",
      outcome: { tag: "not_admitted", code: "forbidden" },
      kind: "reply",
      scopeId: "team",
      replyTo: "m-0000",
      note: replyRefusal,
      isError: true,
    },
    {
      scenario: "unknown delivery",
      outcome: { tag: "unknown", code: "unavailable" },
      kind: "update",
      scopeId: "other",
      replyTo: undefined,
      note: uncertain,
      isError: undefined,
    },
  ] as const)(
    "reports $scenario after one remote write with no resend",
    async ({ outcome, kind, scopeId, replyTo, note, isError }) => {
      const host = await setup();
      roster(host, [descriptor(sender, ["other"])]);
      await host.run("peers_list");
      host.deliver(wireDelivery(512));
      await expect(take(host)).resolves.toMatchObject([{ id: "m-0000", scopeId: "team" }]);
      host.responder.request = async (request) => {
        assert(request.op === "send");
        return result("send", request.rid, { ...outcome, messageId: request.message.id });
      };
      const replyArgs = { reply: { replyTo }, request: {}, update: {} }[kind];
      const shown = await host.run("peers_send", { ...authored, kind, ...replyArgs });
      expect(shown.isError).toBe(isError);
      const messageId = outcomeShown(shown, note, outcome.tag, outcome.code, handle);
      const relation = { reply: { replyTo: { sender, messageId: id } }, request: {}, update: {} }[
        kind
      ];
      expect(sends(host)).toStrictEqual([
        {
          v: 2,
          op: "send",
          rid: wireId,
          budgetMs: 15_000,
          to: sender,
          scopeId,
          message: { id: messageId, kind, format: "text", content: "answer", ...relation },
        },
      ]);
    },
  );
});
