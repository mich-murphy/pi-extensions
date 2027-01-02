import assert from "node:assert/strict";
import { describe, expect, test } from "vitest";
import { ProtocolError } from "../protocol/json.js";
import type { Message, PeerRef, WorkRef } from "../protocol/schema.js";
import { createState } from "../state/core.js";
import type {
  AdmissionOutcome,
  AdmitInput,
  Correlation,
  Delivery,
  Limits,
  Options,
} from "../state/types.js";
import { hexId, message, peer, remotePeer } from "./support/frames.js";

const from = peer({ sessionId: "a" });
const to = remotePeer({ sessionId: "b" });
const zero = { inboxMessages: 0, inboxBytes: 0, receipts: 0, relations: 0 };
const request = {
  from,
  to,
  scopeId: "team",
  message: message({ id: "1".repeat(32), kind: "request" }),
};

function fixture(limits?: Partial<Limits>, recipient = to, offer?: Options["offer"]) {
  const controls = { now: 0, authorized: true, accepting: true };
  const offers: Array<Delivery> = [];
  const core = createState({
    peer: recipient,
    scopeIds: ["team", "other"],
    clock: () => controls.now,
    authorize: () => controls.authorized,
    offer: (delivery) => {
      offers.push(delivery);
      return offer?.(delivery) ?? controls.accepting;
    },
    ...(limits === undefined ? null : { limits }),
  });
  return { core, offers, controls };
}

function charge({ from: sender, to: recipient, scopeId, message: body }: AdmitInput) {
  const canonical = {
    v: 2,
    op: "deliver",
    rid: "0".repeat(32),
    from: sender,
    to: recipient,
    scopeId,
    budgetMs: 60_000,
    message: body,
  };
  return 4 + Buffer.byteLength(JSON.stringify(canonical));
}

function accepted(messageId: string, correlation: Correlation = "none"): AdmissionOutcome {
  return { tag: "admitted", messageId, correlation, durable: false };
}

type Refusal = Extract<AdmissionOutcome, { tag: "not_admitted" }>;

function refused(
  messageId: string,
  code: Exclude<Refusal["code"], "overloaded">,
): AdmissionOutcome {
  return { tag: "not_admitted", messageId, code };
}

function overloaded(
  messageId: string,
  resource: Extract<Refusal, { code: "overloaded" }>["resource"],
): AdmissionOutcome {
  return { tag: "not_admitted", messageId, code: "overloaded", resource };
}

function key({ from: sender, to: recipient, scopeId, message: body }: AdmitInput) {
  return JSON.stringify([
    sender.machineId,
    sender.sessionId,
    sender.runtimeNonce,
    recipient.machineId,
    recipient.sessionId,
    recipient.runtimeNonce,
    scopeId,
    body.id,
  ]);
}

function expectedDelivery({
  from: sender,
  to: recipient,
  scopeId,
  message: body,
  ...rest
}: AdmitInput): Delivery {
  const input = { from: sender, to: recipient, scopeId, message: body };
  return {
    ...input,
    key: key(input),
    correlation: "none",
    bytes: rest.deliveryBytes ?? charge(input),
  };
}

function update(serial: number, overrides?: Partial<AdmitInput>): AdmitInput {
  return { from, to, scopeId: "team", message: message({ id: hexId(serial) }), ...overrides };
}

const byteGlyphs = [
  { glyph: "x", width: 1 },
  { glyph: "é", width: 2 },
  { glyph: "界", width: 3 },
  { glyph: "😀", width: 4 },
];

const byteBase = update(1, {
  from: peer({ sessionId: "sender" }),
  to: remotePeer({ sessionId: "receiver" }),
  message: message({ content: "" }),
});
const byteRoom = 1300 - charge(byteBase);

function sizedUpdate(glyph: string, width: number, bytes: number) {
  return {
    ...byteBase,
    message: {
      ...byteBase.message,
      content: glyph.repeat(Math.floor(bytes / width)) + "x".repeat(bytes % width),
    },
  };
}

function expectAtomicRefusal(
  core: ReturnType<typeof createState>,
  input: AdmitInput,
  expected: AdmissionOutcome,
) {
  const before = core.stats();
  expect(core.admit(input)).toStrictEqual(expected);
  expect(core.stats()).toStrictEqual(before);
}

const status = { status: "blocked" } as const;
const markdown = { format: "markdown" } as const;
const axes = [
  { axis: "scope", moves: true, patch: { scopeId: "other" } },
  { axis: "sender nonce", moves: true, patch: { from: { ...from, runtimeNonce: "c".repeat(32) } } },
  { axis: "sender machine", moves: true, patch: { from: { ...from, machineId: "gamma" } } },
  { axis: "sender session", moves: true, patch: { from: { ...from, sessionId: "alternate" } } },
] as const;
const conflicts = [
  { axis: "status", patch: status },
  { axis: "format", patch: markdown },
  { axis: "optional refs", patch: { refs: [] } },
] as const;

function replyMessage(id: string, sender = to, requestId = request.message.id): Message {
  return message({
    id,
    kind: "reply",
    content: "progress",
    replyTo: { sender, messageId: requestId },
  });
}

const roots = [
  { cap: 1, limits: { recipientsPerWork: 1 }, primary: "team", secondary: "other" },
  { cap: 2, limits: { recipientsPerWork: 2 }, primary: "other", secondary: "team" },
  { cap: 3, limits: { recipientsPerWork: 3 }, primary: "team", secondary: "other" },
  { cap: 8, limits: undefined, primary: "other", secondary: "team" },
] as const;

function rootedRequest(serial: number, sender: PeerRef, scopeId: string, workId = 0): AdmitInput {
  return {
    from: sender,
    to,
    scopeId,
    message: message({
      id: hexId(serial),
      kind: "request",
      work: { kind: "request", origin: to, requestId: hexId(workId) },
    }),
  };
}

function requester(ordinal: number) {
  return { ...from, runtimeNonce: (ordinal + 1).toString(16).repeat(32) };
}

describe("receiving inbox and receipts", () => {
  test("takes once by key and frees the slot only at retirement while protecting the receipt", () => {
    const { core, offers, controls } = fixture();
    const input = update(1);
    const inBox = { inboxMessages: 1, inboxBytes: charge(input), receipts: 1, relations: 0 };
    const retired = { ...zero, receipts: 1 };
    expect(core.admit(input)).toStrictEqual(accepted(input.message.id));
    expect(core.stats()).toStrictEqual(inBox);
    expect(core.take("foreign key")).toBeUndefined();
    controls.now = 300_000;
    expect(core.take(key(input))).toStrictEqual(expectedDelivery(input));
    expect(core.take(key(input))).toBeUndefined();
    expect(core.stats()).toStrictEqual(inBox);
    expect(core.retire(key(input))).toBe(true);
    expect(core.retire(key(input))).toBe(false);
    expect(core.stats()).toStrictEqual(retired);
    controls.now = 599_999;
    expect(core.admit(input)).toStrictEqual(accepted(input.message.id));
    expect(offers).toStrictEqual([expectedDelivery(input)]);
    expect(core.take()).toBeUndefined();
    controls.now = 600_000;
    expect(core.stats()).toStrictEqual(zero);
    expect(core.admit(input)).toStrictEqual(accepted(input.message.id));
    expect(offers).toStrictEqual([expectedDelivery(input), expectedDelivery(input)]);
    expect(core.stats()).toStrictEqual(inBox);
  });

  test("protects unread and submitted deliveries past receipt expiry until each retires", () => {
    const { core, controls, offers } = fixture();
    const unread = update(1);
    const submitted = update(2);
    expect(core.admit(unread)).toStrictEqual(accepted(unread.message.id));
    expect(core.admit(submitted)).toStrictEqual(accepted(submitted.message.id));
    expect(core.take(key(submitted))).toStrictEqual(expectedDelivery(submitted));
    controls.now = 600_000;
    expect(core.admit(unread)).toStrictEqual(accepted(unread.message.id));
    expect(core.admit(submitted)).toStrictEqual(accepted(submitted.message.id));
    expect(offers).toStrictEqual([expectedDelivery(unread), expectedDelivery(submitted)]);
    expect(core.stats()).toStrictEqual({
      inboxMessages: 2,
      inboxBytes: charge(unread) + charge(submitted),
      receipts: 2,
      relations: 0,
    });
    expect(core.retire(key(submitted))).toBe(true);
    expect(core.stats()).toStrictEqual({
      inboxMessages: 1,
      inboxBytes: charge(unread),
      receipts: 1,
      relations: 0,
    });
    expect(core.retire(key(unread))).toBe(true);
    expect(core.stats()).toStrictEqual(zero);
  });

  test("retains the surviving core's receipt but routes replacement traffic only to the new nonce", () => {
    const old = fixture();
    const replacement = { ...to, runtimeNonce: "c".repeat(32) };
    const fresh = fixture(undefined, replacement);
    const changed = { ...request, to: replacement };
    expect(old.core.admit(request)).toStrictEqual(accepted(request.message.id));
    expect(old.core.take()).toStrictEqual(expectedDelivery(request));
    expect(old.core.retire(key(request))).toBe(true);
    expect(old.core.admit(request)).toStrictEqual(accepted(request.message.id));
    expectAtomicRefusal(fresh.core, request, refused(request.message.id, "no_route"));
    expectAtomicRefusal(old.core, changed, refused(request.message.id, "no_route"));
    expect(fresh.core.admit(changed)).toStrictEqual(accepted(request.message.id));
    expect(old.core.take(key(changed))).toBeUndefined();
    expect(old.core.take()).toBeUndefined();
    expect(fresh.core.take()).toStrictEqual(expectedDelivery(changed));
    expect(old.offers).toStrictEqual([expectedDelivery(request)]);
    expect(fresh.offers).toStrictEqual([expectedDelivery(changed)]);
  });

  test("checks current route, membership and authorization before replaying a receipt", () => {
    const { core, controls, offers } = fixture();
    expect(core.admit(request)).toStrictEqual(accepted(request.message.id));
    controls.authorized = false;
    expectAtomicRefusal(
      core,
      { ...request, to: { ...to, sessionId: "wrong" } },
      refused(request.message.id, "no_route"),
    );
    expectAtomicRefusal(core, request, refused(request.message.id, "forbidden"));
    controls.authorized = true;
    expectAtomicRefusal(
      core,
      { ...request, scopeId: "foreign" },
      refused(request.message.id, "forbidden"),
    );
    expect(core.admit(request)).toStrictEqual(accepted(request.message.id));
    expect(offers).toStrictEqual([expectedDelivery(request)]);
    expect(core.take()).toStrictEqual(expectedDelivery(request));
    expect(core.take()).toBeUndefined();
  });

  test("does not reserve any counter when offer refuses or fanout is zero", () => {
    const { core, controls, offers } = fixture({ recipientsPerWork: 1 });
    controls.accepting = false;
    expectAtomicRefusal(core, request, overloaded(request.message.id, "inbox"));
    expect(core.stats()).toStrictEqual(zero);
    expect(core.take()).toBeUndefined();
    controls.accepting = true;
    expect(core.admit(request)).toStrictEqual(accepted(request.message.id));
    expect(core.stats()).toStrictEqual({
      inboxMessages: 1,
      inboxBytes: charge(request),
      receipts: 1,
      relations: 1,
    });
    expect(offers).toStrictEqual([expectedDelivery(request), expectedDelivery(request)]);
    const blocked = fixture({ recipientsPerWork: 0 });
    expectAtomicRefusal(blocked.core, request, overloaded(request.message.id, "relations"));
    expect(blocked.core.stats()).toStrictEqual(zero);
    expect(blocked.offers).toStrictEqual([]);
  });

  test.each(byteGlyphs)(
    "charges the full delivery envelope at the byte limit for $glyph",
    ({ glyph, width }) => {
      const recipient = byteBase.to;
      const exact = fixture({ inboxBytes: 1300 }, recipient);
      const fits = sizedUpdate(glyph, width, byteRoom);
      expect(exact.core.admit(fits)).toStrictEqual(accepted(fits.message.id));
      expect(exact.core.stats()).toStrictEqual({
        inboxMessages: 1,
        inboxBytes: 1300,
        receipts: 1,
        relations: 0,
      });
      const excess = fixture({ inboxBytes: 1300 }, recipient);
      const over = sizedUpdate(glyph, width, byteRoom + 1);
      expectAtomicRefusal(excess.core, over, overloaded(over.message.id, "inbox"));
      expect(excess.core.stats()).toStrictEqual(zero);
      expect(excess.offers).toStrictEqual([]);
    },
  );

  test("accepts only safe explicit byte charges from the full frame size through the maximum", () => {
    const { core, offers } = fixture();
    const input = update(1);
    const minimum = charge(input);
    for (const deliveryBytes of [
      minimum - 1,
      minimum + 0.5,
      32_769,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => core.admit({ ...input, deliveryBytes })).toThrow(
        new TypeError("Invalid serialized delivery byte charge"),
      );
      expect(core.stats()).toStrictEqual(zero);
    }
    expect(offers).toStrictEqual([]);
    expect(core.admit({ ...input, deliveryBytes: minimum })).toStrictEqual(
      accepted(input.message.id),
    );
    expect(core.admit({ ...update(2), deliveryBytes: 32_768 })).toStrictEqual(accepted(hexId(2)));
    expect(core.stats()).toStrictEqual({
      inboxMessages: 2,
      inboxBytes: minimum + 32_768,
      receipts: 2,
      relations: 0,
    });
  });

  test("holds sixty-four small updates without evicting them for the next update", () => {
    const { core, offers } = fixture();
    for (let serial = 1; serial <= 64; serial++) {
      expect(core.admit(update(serial))).toStrictEqual(accepted(hexId(serial)));
    }
    expect(core.stats()).toStrictEqual({
      inboxMessages: 64,
      inboxBytes: 64 * charge(update(1)),
      receipts: 64,
      relations: 0,
    });
    expectAtomicRefusal(core, update(65), overloaded(hexId(65), "inbox"));
    expect(offers).toHaveLength(64);
    expect(core.take()).toStrictEqual(expectedDelivery(update(1)));
  });

  test("holds exactly a mebibyte of serialized charges even with message slots left", () => {
    const { core, offers } = fixture();
    for (let serial = 1; serial <= 32; serial++) {
      expect(core.admit(update(serial, { deliveryBytes: 32_768 }))).toStrictEqual(
        accepted(hexId(serial)),
      );
    }
    expect(core.stats()).toStrictEqual({
      inboxMessages: 32,
      inboxBytes: 1_048_576,
      receipts: 32,
      relations: 0,
    });
    expectAtomicRefusal(core, update(33), overloaded(hexId(33), "inbox"));
    expect(offers).toHaveLength(32);
  });

  test("protects all 1024 stock receipts after retirement and still serves an exact retry", () => {
    const { core, offers } = fixture();
    for (let serial = 1; serial <= 1024; serial++) {
      const input = update(serial);
      expect(core.admit(input)).toStrictEqual(accepted(hexId(serial)));
      expect(core.retire(key(input))).toBe(true);
    }
    expect(core.stats()).toStrictEqual({ ...zero, receipts: 1024 });
    expectAtomicRefusal(core, update(1025), overloaded(hexId(1025), "receipts"));
    expect(core.admit(update(1))).toStrictEqual(accepted(hexId(1)));
    expect(core.stats()).toStrictEqual({ ...zero, receipts: 1024 });
    expect(core.take()).toBeUndefined();
    expect(offers).toHaveLength(1024);
  });

  test.each(axes)(
    "keeps the same wire ID independent across a changed $axis and takes both in order",
    ({ patch }) => {
      const { core, offers } = fixture({ inboxMessages: 2 });
      const first = update(0, { message: message({ id: hexId(0), content: "first 42" }) });
      const second = { ...first, ...patch, message: { ...first.message, content: "second" } };
      expect(core.admit(first)).toStrictEqual(accepted(first.message.id));
      expect(core.admit(second)).toStrictEqual(accepted(first.message.id));
      expect(core.admit(first)).toStrictEqual(accepted(first.message.id));
      expectAtomicRefusal(core, update(15), overloaded(hexId(15), "inbox"));
      expect(offers).toStrictEqual([expectedDelivery(first), expectedDelivery(second)]);
      expect(core.take()).toStrictEqual(expectedDelivery(first));
      expect(core.take()).toStrictEqual(expectedDelivery(second));
      expect(core.take()).toBeUndefined();
    },
  );

  test.each(conflicts)(
    "rejects changed $axis at the same address without overwriting a full inbox",
    ({ patch }) => {
      const { core, offers } = fixture({ inboxMessages: 1 });
      const first = update(0, { message: message({ id: hexId(0), content: "first 42" }) });
      expect(core.admit(first)).toStrictEqual(accepted(first.message.id));
      expectAtomicRefusal(
        core,
        { ...first, message: { ...first.message, ...patch } },
        refused(first.message.id, "id_conflict"),
      );
      expect(core.admit(first)).toStrictEqual(accepted(first.message.id));
      expectAtomicRefusal(core, update(15), overloaded(hexId(15), "inbox"));
      expect(offers).toStrictEqual([expectedDelivery(first)]);
      expect(core.take()).toStrictEqual(expectedDelivery(first));
      expect(core.take()).toBeUndefined();
    },
  );

  test("keeps an identical wire ID independent at another recipient runtime", () => {
    const original = fixture({ inboxMessages: 1 });
    const replacement = { ...to, runtimeNonce: "d".repeat(32) };
    const alternate = fixture({ inboxMessages: 1 }, replacement);
    const first = update(0, { message: message({ id: hexId(0), content: "first 42" }) });
    const second = { ...first, to: replacement };
    expect(original.core.admit(first)).toStrictEqual(accepted(first.message.id));
    expect(alternate.core.admit(second)).toStrictEqual(accepted(first.message.id));
    expectAtomicRefusal(original.core, second, refused(first.message.id, "no_route"));
    expectAtomicRefusal(alternate.core, first, refused(first.message.id, "no_route"));
    expect(original.core.admit(first)).toStrictEqual(accepted(first.message.id));
    expect(alternate.core.admit(second)).toStrictEqual(accepted(first.message.id));
    expect(original.core.take()).toStrictEqual(expectedDelivery(first));
    expect(alternate.core.take()).toStrictEqual(expectedDelivery(second));
    expect(original.core.take()).toBeUndefined();
    expect(alternate.core.take()).toBeUndefined();
    expect(original.offers).toStrictEqual([expectedDelivery(first)]);
    expect(alternate.offers).toStrictEqual([expectedDelivery(second)]);
  });
});

describe("receiving request relations", () => {
  test("retains 256 relations after retiring every request and refuses the next request atomically", () => {
    const { core, offers } = fixture();
    for (let serial = 1; serial <= 256; serial++) {
      const input = update(serial, { message: message({ id: hexId(serial), kind: "request" }) });
      expect(core.admit(input)).toStrictEqual(accepted(hexId(serial)));
      expect(core.retire(key(input))).toBe(true);
    }
    expect(core.stats()).toStrictEqual({ ...zero, receipts: 256, relations: 256 });
    const next = update(257, { message: message({ id: hexId(257), kind: "request" }) });
    expectAtomicRefusal(core, next, overloaded(hexId(257), "relations"));
    expect(offers).toHaveLength(256);
  });

  test.each([
    {
      scopeId: "team",
      otherScope: "other",
      before: 86_399_998,
      after: 86_400_000,
      freshIds: ["e".repeat(32)],
      correlations: ["verified", "unresolved", "verified"],
    },
    {
      scopeId: "other",
      otherScope: "team",
      before: 86_399_999,
      after: 86_400_001,
      freshIds: [],
      correlations: ["verified", "unresolved"],
    },
  ])(
    "binds replies in $scopeId to a live outgoing relation without rewriting retained receipts",
    ({ scopeId, otherScope, before, after, freshIds, correlations }) => {
      const { core, offers, controls } = fixture();
      const outgoing = { to: from, scopeId, message: request.message };
      const remembered = { tag: "ok", value: key({ ...outgoing, from: to }) };
      const good = update(2, { scopeId, message: replyMessage("2".repeat(32)) });
      const late = { ...good, message: replyMessage("3".repeat(32)) };
      const wrongTarget = {
        ...good,
        message: replyMessage("4".repeat(32), { ...from, sessionId: "third" }),
      };
      expect(core.rememberOutgoing(outgoing)).toStrictEqual(remembered);
      controls.now = before;
      expect(core.rememberOutgoing(outgoing)).toStrictEqual(remembered);
      expectAtomicRefusal(
        core,
        wrongTarget,
        refused(wrongTarget.message.id, "invalid_correlation"),
      );
      for (const mismatch of [
        { ...good, from: { ...from, runtimeNonce: "c".repeat(32) } },
        { ...good, from: { ...from, sessionId: "third" } },
        { ...good, scopeId: otherScope },
      ]) {
        expectAtomicRefusal(core, mismatch, refused(good.message.id, "invalid_correlation"));
      }
      expect(core.admit(good)).toStrictEqual(accepted(good.message.id, "verified"));
      controls.now = after;
      expect(core.stats()).toStrictEqual({
        inboxMessages: 1,
        inboxBytes: charge(good),
        receipts: 1,
        relations: 0,
      });
      expect(core.admit(good)).toStrictEqual(accepted(good.message.id, "verified"));
      expectAtomicRefusal(
        core,
        wrongTarget,
        refused(wrongTarget.message.id, "invalid_correlation"),
      );
      expect(core.admit(late)).toStrictEqual(accepted(late.message.id, "unresolved"));
      for (const id of freshIds) {
        expect(core.rememberOutgoing(outgoing)).toStrictEqual(remembered);
        expect(core.admit(late)).toStrictEqual(accepted(late.message.id, "unresolved"));
        const fresh = { ...good, message: replyMessage(id) };
        expect(core.admit(fresh)).toStrictEqual(accepted(fresh.message.id, "verified"));
      }
      expect(offers.map(({ correlation }) => correlation)).toStrictEqual(correlations);
    },
  );

  test("returns independent copies of the original and replayed verified receipt", () => {
    const { core, offers } = fixture();
    const outgoing = { to: from, scopeId: "team", message: request.message };
    expect(core.rememberOutgoing(outgoing)).toStrictEqual({
      tag: "ok",
      value: key({ ...outgoing, from: to }),
    });
    const input = update(2, { message: replyMessage("2".repeat(32)) });
    const expected = {
      tag: "admitted",
      messageId: "2".repeat(32),
      correlation: "verified",
      durable: false,
    };

    const first = core.admit(input);
    expect(first).toStrictEqual(expected);
    expect(core.retire(key(input))).toBe(true);
    Object.assign(first, { correlation: "unresolved" });

    const retry = core.admit(input);
    expect(retry).toStrictEqual(expected);
    Object.assign(retry, { durable: true });

    expect(core.admit(input)).toStrictEqual(expected);
    expect(core.stats()).toStrictEqual({ ...zero, receipts: 1, relations: 1 });
    expect(offers).toHaveLength(1);
  });

  test("requires an authorized immutable request to remember an outgoing relation", () => {
    const { core, controls, offers } = fixture({ relations: 1 });
    const outgoing = { to: from, scopeId: "team", message: request.message };
    const unchanged = { ...zero, relations: 1 };
    expect(core.rememberOutgoing({ ...outgoing, message: message() })).toStrictEqual({
      tag: "error",
      code: "invalid_record",
    });
    controls.authorized = false;
    expect(core.rememberOutgoing(outgoing)).toStrictEqual({ tag: "error", code: "forbidden" });
    expect(core.stats()).toStrictEqual(zero);
    controls.authorized = true;
    expect(core.rememberOutgoing(outgoing)).toStrictEqual({
      tag: "ok",
      value: key({ ...outgoing, from: to }),
    });
    expect(core.stats()).toStrictEqual(unchanged);
    expect(
      core.rememberOutgoing({
        ...outgoing,
        message: { ...outgoing.message, content: "different" },
      }),
    ).toStrictEqual({ tag: "error", code: "id_conflict" });
    expect(core.stats()).toStrictEqual(unchanged);
    expect(
      core.rememberOutgoing({ ...outgoing, message: { ...outgoing.message, id: hexId(9) } }),
    ).toStrictEqual({ tag: "error", code: "overloaded", resource: "relations" });
    expect(core.stats()).toStrictEqual(unchanged);
    expect(core.rememberOutgoing(outgoing)).toStrictEqual({
      tag: "ok",
      value: key({ ...outgoing, from: to }),
    });
    expect(offers).toStrictEqual([]);
    const workOnly = rootedRequest(4, from, "team", 1);
    const withWork: AdmitInput = {
      ...workOnly,
      message: {
        ...replyMessage(hexId(4), to, hexId(99)),
        work: { kind: "request", origin: to, requestId: request.message.id },
      },
    };
    expect(core.admit(withWork)).toStrictEqual(accepted(hexId(4), "unresolved"));
  });

  test.each(roots)(
    "counts distinct requester peers per scoped work at fanout cap $cap",
    ({ cap, primary, secondary, limits }) => {
      const { core, controls, offers } = fixture(limits);
      const first = Array.from({ length: cap }, (_, index) =>
        rootedRequest(index + 1, requester(index), primary),
      );
      for (const input of first) {
        expect(core.admit(input)).toStrictEqual(accepted(input.message.id));
        expect(core.retire(key(input))).toBe(true);
      }
      expect(core.stats()).toStrictEqual({ ...zero, receipts: cap, relations: cap });
      const next = rootedRequest(15, { ...requester(0), sessionId: "different" }, primary);
      expectAtomicRefusal(core, next, overloaded(next.message.id, "relations"));
      expect(offers).toHaveLength(cap);
      const again = rootedRequest(16, requester(cap - 1), primary);
      expect(core.admit(again)).toStrictEqual(accepted(again.message.id));
      expect(core.retire(key(again))).toBe(true);
      expect(core.stats()).toStrictEqual({ ...zero, receipts: cap + 1, relations: cap + 1 });
      controls.accepting = false;
      const otherScope = { ...next, scopeId: secondary };
      expectAtomicRefusal(core, otherScope, overloaded(next.message.id, "inbox"));
      controls.accepting = true;
      expect(core.admit(otherScope)).toStrictEqual(accepted(next.message.id));
      expect(core.retire(key(otherScope))).toBe(true);
      const otherWork = rootedRequest(17, next.from, primary, 1);
      expect(core.admit(otherWork)).toStrictEqual(accepted(otherWork.message.id));
      expect(core.retire(key(otherWork))).toBe(true);
      expect(core.stats()).toStrictEqual({ ...zero, receipts: cap + 3, relations: cap + 3 });
      expect(offers).toStrictEqual(
        [...first, again, otherScope, otherScope, otherWork].map((input) =>
          expectedDelivery(input),
        ),
      );
      controls.now = 86_399_999;
      expect(core.stats()).toStrictEqual({ ...zero, relations: cap + 3 });
      expectAtomicRefusal(core, next, overloaded(next.message.id, "relations"));
      expect(offers).toHaveLength(cap + 4);
      controls.now = 86_400_000;
      expect(core.stats()).toStrictEqual(zero);
      expect(core.admit(next)).toStrictEqual(accepted(next.message.id));
      expect(core.stats()).toStrictEqual({
        inboxMessages: 1,
        inboxBytes: charge(next),
        receipts: 1,
        relations: 1,
      });
      expect(offers.slice(-1)).toStrictEqual([expectedDelivery(next)]);
    },
  );

  test.each([
    { field: "machine", second: { machineId: "gamma" }, third: { machineId: "delta" } },
    { field: "session", second: { sessionId: "alternate" }, third: { sessionId: "third" } },
    {
      field: "nonce",
      second: { runtimeNonce: "c".repeat(32) },
      third: { runtimeNonce: "d".repeat(32) },
    },
  ])("counts requesters differing only by $field as separate fanout slots", ({ second, third }) => {
    const { core, offers } = fixture({ recipientsPerWork: 2 });
    const initial = rootedRequest(1, from, "team");
    const next = rootedRequest(2, { ...from, ...second }, "team");
    const excess = rootedRequest(3, { ...from, ...third }, "team");
    expect(core.admit(initial)).toStrictEqual(accepted(hexId(1)));
    expect(core.admit(next)).toStrictEqual(accepted(hexId(2)));
    expect(core.stats()).toStrictEqual({
      inboxMessages: 2,
      inboxBytes: charge(initial) + charge(next),
      receipts: 2,
      relations: 2,
    });
    expectAtomicRefusal(core, excess, overloaded(hexId(3), "relations"));
    expect(offers).toStrictEqual([expectedDelivery(initial), expectedDelivery(next)]);
  });

  test("readmits an expired receipt by reusing its still-live relation even when relations are full", () => {
    const { core, controls, offers } = fixture({ relations: 1 });
    expect(core.admit(request)).toStrictEqual(accepted(request.message.id));
    expect(core.retire(key(request))).toBe(true);
    controls.now = 599_999;
    expect(core.admit(request)).toStrictEqual(accepted(request.message.id));
    expect(core.stats()).toStrictEqual({ ...zero, receipts: 1, relations: 1 });
    expect(offers).toHaveLength(1);
    controls.now = 600_000;
    expect(core.stats()).toStrictEqual({ ...zero, relations: 1 });
    expect(core.admit(request)).toStrictEqual(accepted(request.message.id));
    expect(core.stats()).toStrictEqual({
      inboxMessages: 1,
      inboxBytes: charge(request),
      receipts: 1,
      relations: 1,
    });
    expect(offers).toStrictEqual([expectedDelivery(request), expectedDelivery(request)]);
  });
});

describe("receiving state operation guards", () => {
  test.each([99, Number.NaN, Infinity, -Infinity])(
    "rejects clock reading %s after 100 and permits an equal clock reading",
    (reading) => {
      const { core, controls } = fixture();
      controls.now = 100;
      expect(core.admit(request)).toStrictEqual(accepted(request.message.id));
      const retained = { inboxMessages: 1, inboxBytes: charge(request), receipts: 1, relations: 1 };
      expect(core.stats()).toStrictEqual(retained);
      controls.now = reading;
      expect(() => core.stats()).toThrow(
        new TypeError("Session state requires a nondecreasing monotonic clock"),
      );
      controls.now = 100;
      expect(core.stats()).toStrictEqual(retained);
    },
  );

  test("rejects offer callback re-entry without committing and can admit on a subsequent call", () => {
    let reenter: () => void;
    const { core, offers } = fixture(undefined, to, () => {
      reenter();
      return true;
    });
    reenter = () => {
      core.stats();
      throw new Error("Re-entry was not rejected");
    };
    expect(() => core.admit(request)).toThrow("Session state callback re-entry is forbidden");
    expect(core.stats()).toStrictEqual(zero);
    expect(core.take()).toBeUndefined();
    reenter = () => {
      assert.equal(offers.length, 2);
    };
    expect(core.admit(request)).toStrictEqual(accepted(request.message.id));
    expect(core.stats()).toStrictEqual({
      inboxMessages: 1,
      inboxBytes: charge(request),
      receipts: 1,
      relations: 1,
    });
  });
});

describe("receiving state configuration", () => {
  test.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects an invalid inbox message limit of %s and identifies the field",
    (inboxMessages) => {
      expect(() => fixture({ inboxMessages })).toThrow(
        new TypeError("Invalid state limit: inboxMessages"),
      );
    },
  );

  test.each([
    { limits: { receiptTtlMs: 599_999 } },
    { limits: { relationTtlMs: 86_400_001 } },
    { limits: { recipientsPerWork: 9 } },
  ])("rejects $limits independently of the other limits", ({ limits }) => {
    expect(() => fixture(limits)).toThrow(/v1 retention or fanout/u);
  });

  test("keeps a retired delivery until the longer configured receipt lifetime elapses", () => {
    const { core, controls, offers } = fixture({ receiptTtlMs: 600_001 });
    expect(core.admit(request)).toStrictEqual(accepted(request.message.id));
    expect(core.retire(key(request))).toBe(true);
    controls.now = 600_000;
    expect(core.admit(request)).toStrictEqual(accepted(request.message.id));
    expect(offers).toHaveLength(1);
    controls.now = 600_001;
    expect(core.admit(request)).toStrictEqual(accepted(request.message.id));
    expect(offers).toHaveLength(2);
  });
});

function workOwnedBy(kind: WorkRef["kind"], owner: PeerRef): WorkRef {
  return kind === "request"
    ? { kind, origin: owner, requestId: hexId(0) }
    : { kind, publisher: owner, key: hexId(0) };
}

describe("relation isolation", () => {
  test("verifies a reply when one of several recipients for the same request matches", () => {
    const { core } = fixture();
    const otherRecipient = requester(4);
    expect(
      core.rememberOutgoing({ to: otherRecipient, scopeId: "team", message: request.message }),
    ).toMatchObject({ tag: "ok" });
    expect(
      core.rememberOutgoing({ to: from, scopeId: "team", message: request.message }),
    ).toMatchObject({ tag: "ok" });
    const input = update(2, { message: replyMessage(hexId(2)) });
    expect(core.admit(input)).toStrictEqual(accepted(hexId(2), "verified"));
  });

  test("does not treat an incoming self-addressed request as an outgoing request", () => {
    const { core } = fixture();
    const incoming = { ...request, from: to };
    expect(core.admit(incoming)).toStrictEqual(accepted(request.message.id));
    const input = update(2, { from: to, message: replyMessage(hexId(2)) });
    expect(core.admit(input)).toStrictEqual(accepted(hexId(2), "unresolved"));
  });

  test("does not spend an incoming fanout slot on an outgoing relation", () => {
    const { core } = fixture({ recipientsPerWork: 1 });
    const incoming = rootedRequest(3, from, "team");
    const outgoing = { to: from, scopeId: "team", message: { ...incoming.message, id: hexId(4) } };
    expect(core.rememberOutgoing(outgoing)).toMatchObject({ tag: "ok" });
    expect(core.admit(incoming)).toStrictEqual(accepted(hexId(3)));
  });

  test.each(["request", "publication"] as const)(
    "isolates fanout by the full owner of a %s root",
    (kind) => {
      const { core } = fixture({ recipientsPerWork: 1 });
      const firstOwner = to;
      const secondOwner = { ...to, runtimeNonce: "c".repeat(32) };
      const first = update(4, {
        message: message({ id: hexId(4), kind: "request", work: workOwnedBy(kind, firstOwner) }),
      });
      const blocked = update(5, {
        from: requester(4),
        message: { ...first.message, id: hexId(5) },
      });
      const independent = {
        ...blocked,
        message: { ...blocked.message, work: workOwnedBy(kind, secondOwner) },
      };
      expect(core.admit(first)).toStrictEqual(accepted(hexId(4)));
      expectAtomicRefusal(core, blocked, overloaded(hexId(5), "relations"));
      expect(core.admit(independent)).toStrictEqual(accepted(hexId(5)));
    },
  );

  test("does not record an oversized outgoing request or correlate its later reply", () => {
    const { core } = fixture();
    const outgoing = {
      to: from,
      scopeId: "team",
      message: { ...request.message, content: "\u0001".repeat(6000) },
    };
    expect(() => core.rememberOutgoing(outgoing)).toThrow(ProtocolError);
    expect(core.stats()).toStrictEqual(zero);
    const input = update(2, { message: replyMessage(hexId(2)) });
    expect(core.admit(input)).toStrictEqual(accepted(hexId(2), "unresolved"));
  });
});
