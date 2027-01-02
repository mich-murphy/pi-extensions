import { assert, describe, expect, test, vi } from "vitest";
import type { EnsureGateway } from "../adapter/client.js";
import { RefusalError } from "../onboarding/refusal.js";
import { adapterSession, memoryAdapterSession } from "./support/adapter-session.js";
import { config, hexId, message, peer, remotePeer, wireDelivery } from "./support/frames.js";
import { sandbox } from "./support/sandbox.js";
import { wirePeer } from "./support/unix-gateway.js";

const first = "3".repeat(32);
const second = "6".repeat(32);
const sender = { machineId: "beta", sessionId: "them", runtimeNonce: "b".repeat(32) };

const accepted = (messageId: string) => ({
  tag: "admitted",
  messageId,
  correlation: "none",
  durable: false,
});
const full = (messageId: string) => ({
  tag: "not_admitted",
  messageId,
  code: "overloaded",
  resource: "inbox",
});

function row(id: string, alias: string, content: string) {
  return {
    from: "s-ed2e",
    sender,
    scopeId: "team",
    id: alias,
    messageId: id,
    kind: "update",
    format: "text",
    content,
  };
}

describe("Peers session inbox", () => {
  test("a full outgoing relation ledger still retries known IDs but does not write the next new request", async () => {
    const host = memoryAdapterSession();
    await host.register();
    const attempts = Array.from({ length: 256 }, (_, index) =>
      message({ id: hexId(index + 1), kind: "request" }),
    );
    for (const authored of attempts) {
      await expect(host.session.send(remotePeer(), "team", authored)).resolves.toMatchObject(
        accepted(authored.id),
      );
    }
    const newest = message({ id: hexId(257), kind: "request" });
    await expect(host.session.send(remotePeer(), "team", newest)).resolves.toStrictEqual({
      tag: "not_admitted",
      messageId: newest.id,
      code: "overloaded",
      resource: "relations",
    });
    expect(host.requests.items.filter(({ op }) => op === "send")).toHaveLength(256);
    const repeated = message({ id: hexId(1), kind: "request" });
    await expect(host.session.send(remotePeer(), "team", repeated)).resolves.toMatchObject(
      accepted(repeated.id),
    );
    expect(host.requests.items.filter(({ op }) => op === "send")).toHaveLength(257);
  });

  test("the sixty-fourth delivery fits, and a refused delivery can be retried after an offline take", async () => {
    const host = memoryAdapterSession();
    await host.register();
    for (let n = 1; n <= 64; n += 1) {
      expect(host.deliver(wireDelivery(n)).outcome).toStrictEqual(
        accepted(n.toString(16).padStart(32, "0")),
      );
    }
    expect(host.deliver(wireDelivery(65)).outcome).toStrictEqual(
      full("00000000000000000000000000000041"),
    );
    expect(host.pumps.items).toHaveLength(64);
    expect(host.session.status()).toMatchObject({
      inboxMessages: 64,
      inboxBytes: 26_432,
      receipts: 64,
    });
    host.disconnect();
    const taken = await host.run("peers_take");
    expect(taken.details).toStrictEqual({
      value: {
        messages: [
          row("00000000000000000000000000000001", "m-0000", "bounded authored content"),
          row("00000000000000000000000000000002", "m-000000", "bounded authored content"),
          row("00000000000000000000000000000003", "m-00000000", "bounded authored content"),
          row("00000000000000000000000000000004", "m-0000000000", "bounded authored content"),
        ],
      },
    });
    expect(host.requests.items.map(({ op }) => op)).toStrictEqual(["register"]);
    expect(host.session.status()).toMatchObject({
      connected: false,
      inboxMessages: 60,
      inboxBytes: 24_780,
      receipts: 64,
    });
    await host.register();
    expect(host.deliver(wireDelivery(65)).outcome).toStrictEqual(
      accepted("00000000000000000000000000000041"),
    );
    expect(host.deliver(wireDelivery(1, { rid: hexId(90) })).outcome).toStrictEqual(
      accepted("00000000000000000000000000000001"),
    );
    expect(host.pumps.items).toHaveLength(65);
    expect(host.session.take(1).messages[0]?.message.id).toBe("00000000000000000000000000000005");
  });

  test("the inbox byte cap counts UTF-8 and framing with the normalized budget", async () => {
    const host = memoryAdapterSession();
    await host.register();
    for (let n = 1; n <= 44; n += 1) {
      const id = n.toString(16).padStart(32, "0");
      const content = "xé界😀".repeat(2340);
      expect(
        host.deliver(wireDelivery(n, { budgetMs: 1, message: message({ id, content }) })).outcome,
      ).toStrictEqual(accepted(id));
    }
    expect(host.session.status()).toMatchObject({
      inboxMessages: 44,
      inboxBytes: 1_046_716,
      receipts: 44,
    });
    const id = "0000000000000000000000000000002d";
    const edge = (size: number) =>
      wireDelivery(45, { message: message({ id, content: "x".repeat(size) }) });
    expect(host.deliver(edge(1472)).outcome).toStrictEqual(full(id));
    expect(host.deliver(edge(1471)).outcome).toStrictEqual(accepted(id));
    expect(host.session.status()).toMatchObject({
      inboxMessages: 45,
      inboxBytes: 1_048_576,
      receipts: 45,
    });
    expect(host.pumps.items).toHaveLength(45);
    expect(host.session.take(8).messages.map(({ bytes }) => bytes)).toStrictEqual(
      Array.from({ length: 8 }, () => 23_789),
    );
    expect(host.session.status()).toMatchObject({
      inboxMessages: 37,
      inboxBytes: 858_264,
      receipts: 45,
    });
  });

  test("taking a message leaves its receipt but replay does not enqueue or wake", async () => {
    const host = memoryAdapterSession();
    await host.register();
    const a = wireDelivery(11, {
      message: message({ id: first, content: "é", format: "markdown", status: "in_progress" }),
    });
    const b = wireDelivery(12, {
      message: message({ id: second, content: "界", kind: "request" }),
    });
    expect(host.deliver(a).outcome).toStrictEqual(accepted(first));
    expect(host.deliver(b).outcome).toStrictEqual(accepted(second));
    host.disconnect();
    await expect(host.run("peers_take", { limit: 2 })).resolves.toMatchObject({
      details: {
        value: {
          messages: [
            { ...row(first, "m-3333", "é"), format: "markdown", status: "in_progress" },
            { ...row(second, "m-6666", "界"), kind: "request" },
          ],
        },
      },
    });
    expect(host.session.take(1)).toStrictEqual({ messages: [] });
    expect(host.session.status()).toMatchObject({ inboxMessages: 0, inboxBytes: 0, receipts: 2 });
    await host.register();
    expect(host.deliver({ ...a, rid: "7".repeat(32) })).toStrictEqual({
      v: 2,
      op: "result",
      forOp: "deliver",
      rid: "7".repeat(32),
      outcome: accepted(first),
    });
    host.session.pumpIdle();
    expect(host.pumps.items).toHaveLength(2);
    expect(host.notices.items).toStrictEqual([]);
    expect(host.session.take(1)).toStrictEqual({ messages: [] });
  });

  test.each([
    {
      kept: "team",
      dropped: "other",
      grant: "team",
      localOutcome: accepted(first),
      localSends: [{ to: peer({ sessionId: "them" }), scopeId: "team" }],
      thirdSender: peer({ sessionId: "them" }),
      bytes: 1654,
      receipts: 4,
    },
    {
      kept: "other",
      dropped: "team",
      grant: "team",
      localOutcome: { tag: "not_admitted", messageId: first, code: "forbidden" },
      localSends: [],
      thirdSender: { ...sender, runtimeNonce: "d".repeat(32) },
      bytes: 1241,
      receipts: 3,
    },
  ])(
    "checks recipient and granted scope before receipts with only $kept registered",
    async ({ kept, dropped, grant, localOutcome, localSends, thirdSender, bytes, receipts }) => {
      const self = peer({ runtimeNonce: "b".repeat(32) });
      const local = peer({ sessionId: "them" });
      const host = memoryAdapterSession({
        peer: self,
        config: config({
          scopeIds: ["team", "other"],
          policies: [{ machineId: "alpha", scopeId: grant, permissions: ["push"] }],
        }),
      });
      await host.register();
      const authored = message({ id: first, content: "bounded authored content" });
      const omitted = wireDelivery(1, { to: self, scopeId: dropped, message: authored });
      const retained = wireDelivery(2, { to: self, scopeId: kept, message: authored });
      const localDelivery = wireDelivery(3, {
        to: self,
        from: local,
        scopeId: kept,
        message: authored,
      });
      expect(host.deliver(omitted).outcome).toStrictEqual(accepted(first));
      expect(host.deliver(retained).outcome).toStrictEqual(accepted(first));
      await host.register([kept]);
      expect(
        host.deliver({ ...retained, to: { ...self, runtimeNonce: "c".repeat(32) } }).outcome,
      ).toStrictEqual({ tag: "not_admitted", messageId: first, code: "no_route" });
      expect(host.deliver(omitted).outcome).toStrictEqual({
        tag: "not_admitted",
        messageId: first,
        code: "forbidden",
      });
      expect(
        host.deliver({ ...omitted, message: { ...authored, id: second } }).outcome,
      ).toStrictEqual({ tag: "not_admitted", messageId: second, code: "forbidden" });
      expect(host.deliver(retained).outcome).toStrictEqual(accepted(first));
      expect(host.deliver(localDelivery).outcome).toStrictEqual(localOutcome);
      expect(
        host.deliver({
          ...retained,
          from: remotePeer({ runtimeNonce: "d".repeat(32) }),
          rid: retained.rid,
        }).outcome,
      ).toStrictEqual(accepted(first));
      expect(host.session.status()).toMatchObject({
        inboxMessages: receipts,
        inboxBytes: bytes,
        receipts,
      });
      expect(host.pumps.items).toHaveLength(receipts);
      expect(host.requests.items.map(({ op }) => op)).toStrictEqual(["register", "register"]);
      await expect(host.session.send(local, dropped, authored)).resolves.toStrictEqual({
        tag: "not_admitted",
        messageId: first,
        code: "unavailable",
      });
      await expect(host.session.send(local, kept, authored)).resolves.toStrictEqual(localOutcome);
      await expect(host.session.send(remotePeer(), kept, authored)).resolves.toStrictEqual(
        accepted(first),
      );
      expect(
        host.requests.items
          .filter((frame) => frame.op === "send")
          .map(({ to, scopeId }) => ({ to, scopeId })),
      ).toStrictEqual([...localSends, { to: sender, scopeId: kept }]);
      expect(
        host.session.take(3).messages.map(({ from, scopeId }) => ({ from, scopeId })),
      ).toStrictEqual([
        { from: sender, scopeId: dropped },
        { from: sender, scopeId: kept },
        { from: thirdSender, scopeId: kept },
      ]);
      expect(host.session.status()).toMatchObject({
        inboxMessages: receipts - 3,
        inboxBytes: bytes - 1241,
        receipts,
      });
    },
  );

  test("a taken alias replies to the original peer and scope despite a same-ID delivery in another scope", async () => {
    const source = peer({ machineId: "remote", sessionId: "sender" });
    const target = remotePeer({ machineId: "local", sessionId: "receiver" });
    const host = memoryAdapterSession({
      peer: target,
      config: config({ machineId: "local", scopeIds: ["team", "other"] }),
    });
    await host.register();
    const id = "0".repeat(32);
    host.session.handles.rememberLabel(source, "Sender");
    host.session.handles.list([{ peer: remotePeer({ sessionId: "another" }), scopeId: "team" }]);
    for (const [scopeId, content] of [
      ["team", "[[PRIVATE BODY 0]]"],
      ["other", "later"],
    ] as const) {
      expect(
        host.deliver(
          wireDelivery(1, { from: source, to: target, scopeId, message: message({ id, content }) }),
        ).outcome,
      ).toStrictEqual(accepted(id));
    }
    const taken = await host.run("peers_take", { limit: 2 });
    const value = taken.details.value;
    assert("messages" in value);
    const [team] = value.messages;
    expect(value.messages).toStrictEqual([
      {
        from: "s-ac6b",
        sender: source,
        fromLabel: "Sender",
        scopeId: "team",
        id: "m-0000",
        messageId: id,
        kind: "update",
        format: "text",
        content: "[[PRIVATE BODY 0]]",
      },
      {
        from: "s-ac6b",
        sender: source,
        fromLabel: "Sender",
        scopeId: "other",
        id: "m-000000",
        messageId: id,
        kind: "update",
        format: "text",
        content: "later",
      },
    ]);
    assert(team);
    host.session.handles.list([{ peer: source, scopeId: "other" }]);
    const args = {
      to: team.from,
      kind: "reply",
      content: "answer to the first message",
      replyTo: team.id,
    };
    const wrongSender = await host.run("peers_send", { ...args, to: "s-c479" });
    expect(wrongSender).toMatchObject({
      isError: true,
      details: {
        value: {
          tag: "error",
          code: "invalid_input",
          note: "replyTo is a message from a different session; set to to the handle it came from.",
        },
      },
    });
    const raw = await host.run("peers_send", { ...args, replyTo: id });
    expect(raw).toMatchObject({
      isError: true,
      details: {
        value: {
          tag: "error",
          code: "invalid_input",
          note: "replyTo does not match a message you took; use the id shown by peers_take.",
        },
      },
    });
    expect(host.requests.items.map(({ op }) => op)).toStrictEqual(["register"]);
    const sent = await host.run("peers_send", args);
    const [wire] = host.requests.items.slice(1);
    assert(wire?.op === "send");
    expect(host.requests.items).toHaveLength(2);
    expect(wire).toMatchObject({
      v: 2,
      op: "send",
      to: source,
      scopeId: "team",
      message: {
        kind: "reply",
        format: "markdown",
        content: "answer to the first message",
        replyTo: { sender: source, messageId: id },
      },
    });
    expect(sent.details).toMatchObject({ value: { outcome: accepted(wire.message.id) } });
  });

  test.each([
    { mode: "manual", digit: "7", footer: "peers ✕ offline", managed: {} },
    {
      mode: "managed",
      digit: "3",
      footer: "peers ! activation pending",
      managed: {
        ensureGateway: vi
          .fn<EnsureGateway>()
          .mockResolvedValueOnce({ gatewaySha256: "a".repeat(64) })
          .mockRejectedValue(new RefusalError("offline", "Keep the gateway stopped")),
      },
    },
  ])(
    "a disconnected $mode gateway leaves mail takeable without demand recovery",
    async ({ digit, footer, managed }) => {
      const box = await sandbox();
      const gateway = await wirePeer(box);
      const self = peer({ sessionId: "unit" });
      const host = adapterSession({
        config: config({ socketPath: gateway.socketPath }),
        peer: self,
        ...managed,
      });
      const opening = host.session.reconnect();
      const registration = await gateway.registration(0);
      registration.reply({ tag: "ok", value: { peer: self, scopeIds: ["team"] } });
      await opening;
      const id = digit.repeat(32);
      const rid = "f".repeat(32);
      registration.connection.send(
        wireDelivery(1, {
          rid,
          to: self,
          from: remotePeer({ sessionId: "sender" }),
          message: message({ id, content: "c" }),
        }),
      );
      const receipt = await gateway.frame(1);
      expect(receipt.frame).toStrictEqual({
        v: 2,
        op: "result",
        forOp: "deliver",
        rid,
        outcome: accepted(id),
      });
      await gateway.close();
      await host.statuses.matching((text) => text === footer);
      const ensures = managed.ensureGateway?.mock.calls.length;
      await expect(host.run("peers_take")).resolves.toMatchObject({
        details: {
          value: {
            messages: [
              {
                ...row(id, `m-${digit.repeat(4)}`, "c"),
                from: "s-03bc",
                sender: { ...sender, sessionId: "sender" },
              },
            ],
          },
        },
      });
      await expect(host.run("peers_take")).resolves.toMatchObject({
        details: { value: { messages: [] } },
      });
      expect(host.session.status().connected).toBe(false);
      expect(managed.ensureGateway?.mock.calls.length).toBe(ensures);
      expect(gateway.frames.map(({ frame }) => frame.op)).toStrictEqual(["register", "result"]);
      host.session.client.close();
      await expect(host.run("peers_take")).resolves.toMatchObject({
        isError: true,
        details: { value: { tag: "error", code: "cancelled", note: "The request was cancelled." } },
      });
      host.session.close();
      await expect(host.run("peers_take")).resolves.toMatchObject({
        isError: true,
        details: { value: { tag: "error", code: "cancelled", note: "The request was cancelled." } },
      });
    },
  );
});
