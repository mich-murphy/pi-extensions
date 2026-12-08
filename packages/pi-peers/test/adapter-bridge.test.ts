import { createEventBus } from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";
import { peersClient } from "../../shared/peers-channel";
import type { PeersSend } from "../../shared/peers-channel";
import { registerBridge } from "../adapter/bridge.js";
import type { ToolSession } from "../adapter/tools.js";
import type { Reply } from "../adapter/transport.js";
import { RefusalError } from "../onboarding/refusal.js";
import type { Message, PeerRef } from "../protocol/schema.js";
import { bridgeFixture, bridgeReply } from "./bridge-session-fixture.js";
import { wireDelivery } from "./inbox-session-fixture.js";
import type { WireDelivery } from "./inbox-session-fixture.js";
import { beta, discoverReply, self, toolSession } from "./tool-session-fixture.js";

const gamma: PeerRef = { machineId: "gamma", sessionId: "other", runtimeNonce: "c".repeat(32) };

type Sent = { to: PeerRef; scopeId: string; message: Message };

type BridgeOptions = {
  readonly outcome?: "admitted" | "unknown" | "not_admitted";
  readonly refuse?: Error;
  readonly absent?: boolean;
  readonly discovered?: Reply;
};

function fixture(options: BridgeOptions = {}) {
  const sent: Array<Sent> = [];

  const base = toolSession({
    recoverForTool: async () => {
      await Promise.resolve();

      if (options.refuse !== undefined) {
        throw options.refuse;
      }
    },
    discover: async () =>
      options.discovered ??
      discoverReply([
        { peer: self, label: "Me" },
        { peer: beta, label: "Beta\u0007" },
        { peer: gamma, label: "Gamma" },
      ]),
  });

  const session: ToolSession = {
    ...base,
    send: async (to, scopeId, message) => {
      sent.push({ to, scopeId, message });
      const tag = options.outcome ?? "admitted";

      return tag === "admitted"
        ? { tag, messageId: message.id, correlation: "none", durable: false }
        : { tag, messageId: message.id, code: "unavailable" };
    },
  };

  const bus = createEventBus();
  registerBridge(bus, () => (options.absent === true ? undefined : session));

  return { client: peersClient(bus, { timeoutMs: 1000 }), sent, unsure: base.unsure, bus };
}

const update = { to: beta, scope: "team", message: { kind: "update", content: "hi" } } as const;

function deliverAndTake(fx: ReturnType<typeof bridgeFixture>, delivery: WireDelivery) {
  expect(fx.deliver(delivery).tag).toBe("admitted");
  expect(fx.session.take(1).messages).toHaveLength(1);
}

function takeMore(fx: ReturnType<typeof bridgeFixture>, start: number, end: number) {
  for (let id = start; id < end; id += 1) {
    deliverAndTake(fx, wireDelivery(id));
  }
}

async function sendUnknown(client: ReturnType<typeof bridgeFixture>["client"], request: PeersSend) {
  await expect(client.send(request)).resolves.toMatchObject({
    ok: true,
    messageId: request.messageId,
    outcome: { tag: "unknown", code: "unavailable" },
  });
}

describe("peers extension bridge", () => {
  test("list returns every exported remote PeerRef without a local policy for its machine", async () => {
    await expect(fixture().client.list()).resolves.toMatchObject({
      ok: true,
      peers: [
        { peer: self, scopeId: "team", label: "Me", self: true },
        { peer: beta, scopeId: "team", label: "Beta", self: false },
        { peer: gamma, scopeId: "team", label: "Gamma", self: false },
      ],
    });
  });
  test("send goes through the session with a markdown default and a fresh id", async () => {
    const fx = fixture();
    const result = await fx.client.send(update);
    expect(result).toMatchObject({ ok: true, outcome: { tag: "admitted" } });
    const id = String(fx.sent[0]?.message.id);
    expect(id).toMatch(/^[0-9a-f]{32}$/u);
    expect(fx.sent).toStrictEqual([
      {
        to: beta,
        scopeId: "team",
        message: { id, kind: "update", content: "hi", format: "markdown" },
      },
    ]);
    expect(result).toHaveProperty("messageId", fx.sent[0]?.message.id);
  });
  test("a bridge reply requires the taken sender and scope", async () => {
    const { client, ...fx } = bridgeFixture();
    try {
      fx.register();
      const original = { ...wireDelivery(1), scopeId: "other" };
      expect(fx.deliver(original).tag).toBe("admitted");
      expect(fx.session.take(1).messages).toHaveLength(1);
      const replyTo = { sender: original.from, messageId: original.message.id };
      const request = {
        to: original.from,
        scope: original.scopeId,
        message: { kind: "update", content: "answer", replyTo },
      } as const;
      await expect(client.send({ ...request, scope: "team" })).resolves.toMatchObject({
        ok: false,
        code: "invalid_input",
        note: "message.replyTo uses the scope of the message it answers; set scope to other.",
      });
      await expect(client.send({ ...request, to: beta })).resolves.toMatchObject({
        ok: false,
        code: "invalid_input",
        note: "message.replyTo.sender must match to. Nothing was sent.",
      });
      expect(fx.sends).toHaveLength(0);
      await expect(client.send(request)).resolves.toMatchObject({
        ok: true,
        outcome: { tag: "admitted" },
      });
      expect(
        fx.sends.map(({ to, scopeId, message }) => ({ to, scopeId, replyTo: message.replyTo })),
      ).toStrictEqual([{ to: original.from, scopeId: original.scopeId, replyTo }]);
    } finally {
      fx.session.close();
    }
  });
  test("a bridge reply to an untaken message is refused", async () => {
    const fx = bridgeFixture();
    try {
      fx.register();
      const original = wireDelivery(1);
      expect(fx.deliver(original).tag).toBe("admitted");
      await expect(fx.client.send(bridgeReply(original))).resolves.toMatchObject({
        ok: false,
        code: "invalid_input",
        note: "message.replyTo.messageId does not match a message this session took; check the ID. Nothing was sent.",
      });
      expect(fx.sends).toHaveLength(0);
    } finally {
      fx.session.close();
    }
  });
  test("a bridge reply to a colliding ID in an unmatched scope is refused", async () => {
    const fx = bridgeFixture();
    try {
      fx.register();
      const original = wireDelivery(1);
      deliverAndTake(fx, original);
      deliverAndTake(fx, { ...original, from: gamma });
      await expect(
        fx.client.send({ ...bridgeReply(original), scope: "other" }),
      ).resolves.toMatchObject({
        ok: false,
        code: "invalid_input",
        note: "message.replyTo.messageId matches multiple taken messages; use the original message's scope in scope and its sender in to. Nothing was sent.",
      });
      expect(fx.sends).toHaveLength(0);
    } finally {
      fx.session.close();
    }
  });
  test.each([
    {
      target: "a different session",
      to: gamma,
      note: "message.replyTo.messageId names a message from a different session; use the original sender in both to and message.replyTo.sender. Nothing was sent.",
    },
    {
      target: "a replacement runtime",
      to: { ...wireDelivery(1).from, runtimeNonce: "d".repeat(32) },
      note: "The session that sent the message in message.replyTo has restarted. To reach its replacement, send a new update without message.replyTo. Nothing was sent.",
    },
  ])("a bridge reply addressed to $target is refused", async ({ to, note }) => {
    const fx = bridgeFixture();
    try {
      fx.register();
      const original = wireDelivery(1);
      deliverAndTake(fx, original);
      const request = bridgeReply(original);
      await expect(
        fx.client.send({
          ...request,
          to,
          message: { ...request.message, replyTo: { ...request.message.replyTo, sender: to } },
        }),
      ).resolves.toMatchObject({ ok: false, code: "invalid_input", note });
      expect(fx.sends).toHaveLength(0);
    } finally {
      fx.session.close();
    }
  });
  test("a bridge request with replyTo cannot use a different scope", async () => {
    const fx = bridgeFixture();
    try {
      fx.register();
      const original = wireDelivery(1);
      deliverAndTake(fx, original);
      const request = bridgeReply(original);
      await expect(
        fx.client.send({
          ...request,
          scope: "other",
          message: { ...request.message, kind: "request" },
        }),
      ).resolves.toMatchObject({
        ok: false,
        code: "invalid_input",
        note: "message.replyTo uses the scope of the message it answers; set scope to team.",
      });
      expect(fx.sends).toHaveLength(0);
    } finally {
      fx.session.close();
    }
  });
  test.each([0, 255])(
    "an exact retry is admitted after eviction with %i intervening takes before the first send",
    async (before) => {
      const fx = bridgeFixture([], { firstSendUnknown: true });
      try {
        fx.register();
        const original = wireDelivery(512);
        const request = bridgeReply(original);
        deliverAndTake(fx, original);
        takeMore(fx, 0, before);
        await sendUnknown(fx.client, request);
        takeMore(fx, before, 256);
        expect(fx.session.taken.byMessageId(original.message.id).entries).toHaveLength(0);
        await expect(fx.client.send(request)).resolves.toMatchObject({
          ok: true,
          messageId: request.messageId,
          outcome: { tag: "admitted" },
        });
        const expected = {
          to: request.to,
          scopeId: request.scope,
          message: { ...request.message, id: request.messageId, format: "markdown" },
        };
        expect(
          fx.sends.map(({ to, scopeId, message }) => ({ to, scopeId, message })),
        ).toStrictEqual([expected, expected]);
      } finally {
        fx.session.close();
      }
    },
  );
  test.each(["to", "scope", "message", "expired"] as const)(
    "a repeat after eviction still checks the route when %s is not an exact unexpired match",
    async (change) => {
      const clock = vi.spyOn(performance, "now").mockReturnValue(0);
      const fx = bridgeFixture([], { firstSendUnknown: true });
      try {
        fx.register();
        const original = wireDelivery(512);
        const request = bridgeReply(original);
        deliverAndTake(fx, original);
        await sendUnknown(fx.client, request);
        takeMore(fx, 0, 256);
        const repeats = {
          to: { ...request, to: beta },
          scope: { ...request, scope: "other" },
          message: { ...request, message: { ...request.message, content: "different" } },
          expired: request,
        };
        clock.mockReturnValue({ to: 0, scope: 0, message: 0, expired: 480_000 }[change]);
        await expect(fx.client.send(repeats[change])).resolves.toMatchObject({
          ok: false,
          code: "invalid_input",
        });
        expect(fx.sends).toHaveLength(1);
      } finally {
        fx.session.close();
        clock.mockRestore();
      }
    },
  );
  test("a caller messageId is kept so a retry after unknown reuses the same id", async () => {
    const fx = fixture({ outcome: "unknown" });
    const messageId = "d".repeat(32);
    const first = await fx.client.send({ ...update, messageId });
    const again = await fx.client.send({ ...update, messageId });
    expect(first).toStrictEqual({
      id: first.id,
      ok: true,
      messageId,
      outcome: { tag: "unknown", code: "unavailable" },
    });
    expect(again).toMatchObject({ messageId });
    expect(fx.sent.map((entry) => entry.message.id)).toStrictEqual([messageId, messageId]);
    expect(fx.unsure.lookup(messageId)?.entry.to).toStrictEqual(beta);
  });
  test.each<[PeersSend, string]>([
    [
      { ...update, message: { kind: "reply", content: "x" } },
      "A reply needs message.replyTo: the sender and messageId of the message it answers. Nothing was sent.",
    ],
    [
      { ...update, message: { kind: "request", content: "x", status: "completed" } },
      "A request cannot carry a status; use kind update or reply to report one. Nothing was sent.",
    ],
  ])("wire rules are refused before sending: %j", async (request, note) => {
    const fx = fixture();
    const result = await fx.client.send(request);
    expect(result).toMatchObject({ ok: false, code: "invalid_input" });
    expect(result).toHaveProperty("note", note);
    expect(fx.sent).toHaveLength(0);
  });
  test("a malformed request names the field and sends nothing", async () => {
    const fx = fixture();
    const replies: Array<unknown> = [];
    fx.bus.on("pi-peers:reply", (data) => replies.push(data));
    fx.bus.emit("pi-peers:request", { id: "r1", op: "send", scope: "team", message: {} });
    fx.bus.emit("pi-peers:request", { op: "list" });
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ id: "r1", ok: false, code: "invalid_input" });
    expect(JSON.stringify(replies[0])).toContain("to");
    expect(fx.sent).toHaveLength(0);
  });
  test("an oversized message is refused as too large", async () => {
    const fx = fixture();

    const result = await fx.client.send({
      ...update,
      message: { kind: "update", content: "é".repeat(12_289) },
    });

    expect(result).toMatchObject({ ok: false, code: "delivery_too_large" });
    expect(fx.sent).toHaveLength(0);
  });
  test.each<[Reply, string]>([
    [
      {
        v: 2,
        op: "result",
        rid: "0".repeat(32),
        forOp: "discover",
        outcome: { tag: "error", code: "forbidden" },
      },
      "forbidden",
    ],
    [
      { v: 2, op: "result", rid: "0".repeat(32), forOp: "ping", outcome: { tag: "ok", value: {} } },
      "protocol_error",
    ],
  ])("a failed discovery is reported with its code: %j", async (discovered, code) => {
    await expect(fixture({ discovered }).client.list()).resolves.toMatchObject({ ok: false, code });
  });
  test("a target the protocol rejects is invalid input and sends nothing", async () => {
    const fx = fixture();
    const result = await fx.client.send({ ...update, to: { ...beta, sessionId: "bell\u0007" } });
    expect(result).toMatchObject({
      ok: false,
      code: "invalid_input",
      note: "The message breaks a peers protocol rule, such as a malformed message.replyTo. Nothing was sent.",
    });
    expect(fx.sent).toHaveLength(0);
  });
  test("a send that was not admitted reports its code and is not kept for retry", async () => {
    const fx = fixture({ outcome: "not_admitted" });
    const result = await fx.client.send(update);
    expect(result).toMatchObject({
      ok: true,
      outcome: { tag: "not_admitted", code: "unavailable" },
    });
    expect(fx.unsure.lookup(String(fx.sent[0]?.message.id))).toBeUndefined();
  });
  test("no session is unavailable", async () => {
    await expect(fixture({ absent: true }).client.list()).resolves.toMatchObject({
      ok: false,
      code: "unavailable",
    });
  });
  test("a refusal while recovering is unavailable with its next step", async () => {
    const refuse = new RefusalError("the gateway program is out of date", "Run pi update");
    await expect(fixture({ refuse }).client.list()).resolves.toMatchObject({
      ok: false,
      code: "unavailable",
      note: "The gateway program is out of date. Run pi update.",
    });
  });
});
