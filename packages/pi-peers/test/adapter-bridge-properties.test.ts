import { createEventBus } from "@earendil-works/pi-coding-agent";
import { generators } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import type { Types } from "effect";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.js";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.js";
import { peersClient } from "../../shared/peers-channel.js";
import type { PeersSend } from "../../shared/peers-channel.js";
import { registerBridge } from "../adapter/bridge.js";
import { scopedMessageKey } from "../protocol/identity.js";
import type { Message } from "../protocol/schema.js";
import { inboxFixture, wireDelivery } from "./inbox-session-fixture.js";

const cases = [
  "two joined scopes",
  "unjoined scope",
  "local without push",
  "local with push",
  "UTF-8 authored overflow",
  "send envelope overflow",
  "only delivery envelope overflows",
  "invalid wire recipient",
  "unsupported refs",
] as const;

type Case = (typeof cases)[number];

function envelopeSize(request: PeersSend, message: Message, deliver: boolean) {
  const from = deliver ? { from: wireDelivery(0).to } : {};
  return Buffer.byteLength(
    JSON.stringify({
      v: 2,
      op: deliver ? "deliver" : "send",
      rid: "0".repeat(32),
      ...from,
      to: request.to,
      scopeId: request.scope,
      budgetMs: 15_000,
      message: { ...message, content: "" },
    }),
  );
}

function withContent(kind: Case, request: PeersSend, message: Message, offset: number): Message {
  if (kind === "UTF-8 authored overflow") {
    return { ...message, content: "🪁".repeat(6144) + "x".repeat(offset) };
  }
  if (kind !== "send envelope overflow" && kind !== "only delivery envelope overflows") {
    return message;
  }
  const base = envelopeSize(request, message, kind === "only delivery envelope overflows");
  const escaped = 32_768 - base + offset;
  return { ...message, content: '"'.repeat(Math.floor(escaped / 2)) + "x".repeat(escaped % 2) };
}

function drawBridge(tc: TestCase) {
  const kind = tc.draw(generators.sampledFrom(cases));
  const offset = tc.draw(generators.integers({ minValue: 1, maxValue: 12 }));
  const serial = tc.draw(generators.integers({ minValue: 1, maxValue: 99_999 }));
  const format = tc.draw(generators.sampledFrom([undefined, "text", "git-diff"] as const));
  const reply = tc.draw(generators.booleans());
  const {
    from,
    to: self,
    message: { id },
  } = wireDelivery(serial);
  const local = kind === "local without push" || kind === "local with push";
  const to = {
    ...from,
    machineId: local ? self.machineId : from.machineId,
    sessionId: kind === "invalid wire recipient" ? `peer-${serial}\u0007` : `peer-${serial}`,
  };
  const authored: Types.Mutable<PeersSend["message"]> = {
    kind: reply ? "reply" : "update",
    status: "in_progress",
    content: `🪁 patch ${serial}`,
  };
  if (reply) {
    authored.replyTo = { sender: to, messageId: wireDelivery(serial + 1).message.id };
  }
  if (format !== undefined) {
    authored.format = format;
  }
  const base = { to, scope: "other", messageId: id, message: authored };
  const message = withContent(
    kind,
    base,
    { ...authored, format: format ?? "markdown", id },
    offset,
  );
  const excess = kind === "unsupported refs" ? { refs: [] } : {};
  const request = { ...base, message: { ...authored, content: message.content, ...excess } };
  tc.note(JSON.stringify({ kind, offset, serial, format, reply }));
  return { kind, request, message };
}

const outcomes = {
  "two joined scopes": { tag: "admitted" },
  "unjoined scope": { tag: "not_admitted", code: "forbidden" },
  "local without push": { tag: "not_admitted", code: "forbidden" },
  "local with push": { tag: "admitted" },
  "UTF-8 authored overflow": { code: "delivery_too_large" },
  "send envelope overflow": { code: "invalid_input" },
  "only delivery envelope overflows": { tag: "not_admitted", code: "delivery_too_large" },
  "invalid wire recipient": { code: "invalid_input" },
  "unsupported refs": { code: "invalid_input" },
} as const;

function recordOriginal(session: ReturnType<typeof inboxFixture>["session"], request: PeersSend) {
  const { replyTo } = request.message;

  if (replyTo !== undefined) {
    const original = wireDelivery(0, { id: replyTo.messageId });
    const { sender } = replyTo;
    session.taken.record({
      key: scopedMessageKey(sender, original.to, request.scope, replyTo.messageId),
      from: sender,
      scopeId: request.scope,
      message: original.message,
    });
  }
}

async function assertBridge({ kind, request, message }: ReturnType<typeof drawBridge>) {
  const fx = inboxFixture(
    kind === "local with push"
      ? [
          {
            machineId: request.to.machineId,
            scopeId: request.scope,
            permissions: ["push"],
          },
        ]
      : [],
  );
  const bus = createEventBus();
  registerBridge(bus, () => fx.session);
  const api = peersClient(bus, { timeoutMs: 1000 });
  try {
    fx.register(kind === "unjoined scope" ? ["team"] : ["team", "other"]);
    recordOriginal(fx.session, request);
    const got = await api.send(request);
    const expected = outcomes[kind];
    const routed = "tag" in expected;
    expect(got).toMatchObject(
      routed ? { ok: true, messageId: message.id, outcome: expected } : { ok: false, ...expected },
    );
    if (routed) {
      await assertDirect(fx.session, request, message, expected);
    }
    checkWrites(fx.sends, request, message, routed && expected.tag === "admitted");
  } finally {
    fx.session.close();
  }
}

async function assertDirect(
  session: ReturnType<typeof inboxFixture>["session"],
  request: PeersSend,
  message: Message,
  expected: Extract<(typeof outcomes)[Case], { tag: string }>,
) {
  await expect(session.send(request.to, request.scope, message)).resolves.toMatchObject(expected);
}

function checkWrites(
  sends: ReturnType<typeof inboxFixture>["sends"],
  request: PeersSend,
  message: Message,
  admitted: boolean,
) {
  const expected = { v: 2, op: "send", to: request.to, scopeId: request.scope, message };
  expect(
    sends.map(({ rid, budgetMs, ...frame }) => {
      expect(rid).toMatch(/^[0-9a-f]{32}$/u);
      expect(budgetMs).toBeGreaterThan(0);
      expect(budgetMs).toBeLessThanOrEqual(15_000);
      return frame;
    }),
  ).toStrictEqual(admitted ? [expected, expected] : []);
}

describe("adapter bridge policy", () => {
  test(
    "events preserve exact send arguments and cannot bypass session policy or frame limits",
    async () =>
      reachRun(propertySettings(), cases, async (tc, hit) => {
        const input = drawBridge(tc);
        await assertBridge(input);
        hit(input.kind);
      }),
    propertyTimeout(5000),
  );
});
