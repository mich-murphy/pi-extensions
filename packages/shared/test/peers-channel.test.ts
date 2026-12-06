import assert from "node:assert/strict";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom, text } from "@hegeldev/hegel/generators";
import { Schema } from "effect";
import type { Types } from "effect";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import {
  PEERS_REPLY_CHANNEL,
  PEERS_REQUEST_CHANNEL,
  PeersRequest,
  peersClient,
} from "../peers-channel";

const beta = { machineId: "beta", sessionId: "them", runtimeNonce: "b".repeat(32) };
const decode = Schema.decodeUnknownSync(PeersRequest, { onExcessProperty: "error" });

const withId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));

const withMessageId = Schema.decodeUnknownSync(Schema.Struct({ messageId: Schema.String }));

function answering(foreign: ReadonlyArray<string>) {
  const bus = createEventBus();
  const requests: Array<unknown> = [];
  bus.on(PEERS_REQUEST_CHANNEL, (data) => {
    requests.push(data);

    for (const id of foreign) {
      bus.emit(PEERS_REPLY_CHANNEL, { id, ok: false, code: "forbidden", note: "not yours" });
    }

    bus.emit(PEERS_REPLY_CHANNEL, { id: "not a valid id!", ok: true, peers: [] });
    bus.emit(PEERS_REPLY_CHANNEL, {
      id: withId(data).id,
      ok: true,
      peers: [{ peer: beta, scopeId: "team", label: "Beta", self: false }],
    });
  });

  return { bus, requests };
}

describe("peersClient", () => {
  test("correlates the reply by id and ignores foreign and malformed replies", async () => {
    const { bus, requests } = answering(["a", "b-1", "c_2"]);
    const result = await peersClient(bus).list("team");
    expect(result).toMatchObject({
      ok: true,
      peers: [{ peer: beta, scopeId: "team", label: "Beta", self: false }],
    });
    expect(requests).toStrictEqual([{ op: "list", scope: "team", id: result.id }]);
  });
  test("a reply of the wrong kind is reported, not returned as a send result", async () => {
    const { bus } = answering([]);

    const result = await peersClient(bus).send({
      to: beta,
      scope: "team",
      message: { kind: "update", content: "hi" },
    });

    expect(result).toMatchObject({ ok: false, code: "unavailable" });
  });
  test("an already aborted call is cancelled without emitting; a later abort is unavailable", async () => {
    const bus = createEventBus();
    const seen: Array<unknown> = [];
    bus.on(PEERS_REQUEST_CHANNEL, (data) => seen.push(data));
    const controller = new AbortController();
    controller.abort();
    await expect(peersClient(bus).list(undefined, controller.signal)).resolves.toMatchObject({
      ok: false,
      code: "cancelled",
      note: "The request was aborted before it was sent. Nothing was sent.",
    });
    const pending = peersClient(bus).list(undefined, AbortSignal.timeout(5));
    await expect(pending).resolves.toMatchObject({
      ok: false,
      code: "unavailable",
      note: "The request was aborted before pi-peers answered.",
    });
    expect(seen).toHaveLength(1);
  });
  test("an unanswered send returns the messageId it used so a retry is safe", async () => {
    const bus = createEventBus();
    const seen: Array<unknown> = [];
    bus.on(PEERS_REQUEST_CHANNEL, (data) => seen.push(data));

    const result = await peersClient(bus, { timeoutMs: 5 }).send({
      to: beta,
      scope: "team",
      message: { kind: "update", content: "hi" },
    });

    expect(result).toMatchObject({ ok: false, code: "unavailable" });
    expect(result).toHaveProperty("messageId", expect.stringMatching(/^[0-9a-f]{32}$/u));
    expect(result).toHaveProperty(
      "note",
      expect.stringContaining("send again with this messageId"),
    );
    expect(seen.map((data) => withMessageId(data).messageId)).toStrictEqual([
      withMessageId(result).messageId,
    ]);
  });
  test("a caller messageId is sent unchanged", async () => {
    const bus = createEventBus();
    const seen: Array<unknown> = [];
    bus.on(PEERS_REQUEST_CHANNEL, (data) => seen.push(data));
    const messageId = "f".repeat(32);
    await peersClient(bus, { timeoutMs: 5 }).send({
      to: beta,
      scope: "team",
      messageId,
      message: { kind: "update", content: "hi" },
    });
    expect(seen).toMatchObject([{ op: "send", messageId }]);
  });
  test("generated requests decode unchanged", () => {
    assertHegel(propertySettings(200), (tc) => {
      const kind = tc.draw(sampledFrom(["request", "reply", "update"] as const), "kind");
      const content = tc.draw(sampledFrom(["x", "é", "line\nbreak", "🙂"]), "content");
      const scope = tc.draw(sampledFrom(["team", "a-b_c", "Z9"]), "scope");

      const request = {
        id: tc.draw(sampledFrom(["1", "abc", "a-b_c"]), "id"),
        op: "send",
        to: beta,
        scope,
        message: {
          kind,
          content,
          replyTo: { sender: beta, messageId: "e".repeat(32) },
        },
      };

      assert.deepEqual(decode(request), request);
      assert.deepEqual(decode({ id: "x", op: "list", scope }), { id: "x", op: "list", scope });
      assert.throws(() => decode({ ...request, scope: `${scope} bad` }));
    });
  });
});

const KEY_CHARS = "aZ9_-";
const MACHINE_CHARS = "az9-";
const HEX_CHARS = "0123456789abcdef";
const FORMATS = ["markdown", "text", "git-diff", "git-format-patch"] as const;
const STATUSES = [
  "accepted",
  "declined",
  "needs_clarification",
  "planned",
  "in_progress",
  "blocked",
  "completed",
  "failed",
  "cancelled",
] as const;

function drawKey(tc: TestCase): string {
  const size = tc.draw(sampledFrom([1, 64, tc.draw(integers({ minValue: 2, maxValue: 63 }))]));
  return tc.draw(text({ alphabet: KEY_CHARS, minSize: size, maxSize: size }));
}

function drawHex(tc: TestCase): string {
  return tc.draw(text({ alphabet: HEX_CHARS, minSize: 32, maxSize: 32 }));
}

function drawPeer(tc: TestCase) {
  const length = tc.draw(sampledFrom([0, 31, tc.draw(integers({ minValue: 1, maxValue: 30 }))]));
  return {
    machineId: `a${tc.draw(text({ alphabet: MACHINE_CHARS, minSize: length, maxSize: length }))}`,
    sessionId: tc.draw(text({ minSize: 1, maxSize: 24 })),
    runtimeNonce: drawHex(tc),
  };
}

type Send = Extract<PeersRequest, { op: "send" }>;
type List = Types.Mutable<Extract<PeersRequest, { op: "list" }>>;

function drawMessage(tc: TestCase): Send["message"] {
  const message: Types.Mutable<Send["message"]> = {
    kind: tc.draw(sampledFrom(["request", "reply", "update"] as const)),
    content: tc.draw(text({ minSize: 1, maxSize: 48 })),
  };
  if (tc.draw(booleans())) {
    message.format = tc.draw(sampledFrom(FORMATS));
  }
  if (tc.draw(booleans())) {
    message.status = tc.draw(sampledFrom(STATUSES));
  }
  if (tc.draw(booleans())) {
    message.replyTo = { sender: drawPeer(tc), messageId: drawHex(tc) };
  }
  return message;
}

function drawSend(tc: TestCase): Send {
  const request: Types.Mutable<Send> = {
    op: "send",
    id: drawKey(tc),
    scope: drawKey(tc),
    to: drawPeer(tc),
    message: drawMessage(tc),
  };
  if (tc.draw(booleans())) {
    request.messageId = drawHex(tc);
  }
  return request;
}

const INVALID = [
  "request-key",
  "scope-key",
  "machine-start",
  "machine-length",
  "empty-session",
  "short-id",
  "empty-content",
  "invalid-optional-enum",
  "nested-bad-hex",
  "extra-root",
  "extra-sender",
] as const;
const STRICT_REACH = [
  "boundary-key",
  "scoped-list",
  "unscoped-list",
  "bare-send",
  "with-optionals",
  ...INVALID,
] as const;
type StrictLabel = (typeof STRICT_REACH)[number];

function invalidRequests(request: ReturnType<typeof drawSend>) {
  const { message, to } = request;
  const replyTo = { sender: to, messageId: "b".repeat(32), ...message.replyTo };
  return {
    "request-key": { ...request, id: "x".repeat(65) },
    "scope-key": { id: request.id, op: "list", scope: "" },
    "machine-start": { ...request, to: { ...to, machineId: `A${to.machineId.slice(1)}` } },
    "machine-length": { ...request, to: { ...to, machineId: "a".repeat(33) } },
    "empty-session": { ...request, to: { ...to, sessionId: "" } },
    "short-id": { ...request, messageId: to.runtimeNonce.slice(1) },
    "empty-content": { ...request, message: { ...message, content: "" } },
    "invalid-optional-enum": { ...request, message: { ...message, status: "pending" } },
    "nested-bad-hex": {
      ...request,
      message: { ...message, replyTo: { ...replyTo, messageId: `A${replyTo.messageId.slice(1)}` } },
    },
    "extra-root": { ...request, extra: true },
    "extra-sender": {
      ...request,
      message: { ...message, replyTo: { ...replyTo, sender: { ...replyTo.sender, extra: true } } },
    },
  };
}

function markSend(send: ReturnType<typeof drawSend>, hit: Hit<StrictLabel>): void {
  if (send.id.length === 1 || send.scope.length === 64) {
    hit("boundary-key");
  }
  const optionals = [
    send.messageId,
    send.message.replyTo,
    send.message.format,
    send.message.status,
  ];
  const count = optionals.filter((value) => value !== undefined).length;
  if (count === 0) {
    hit("bare-send");
  }
  if (count === optionals.length) {
    hit("with-optionals");
  }
}

function assertStrictRequest(tc: TestCase, hit: Hit<StrictLabel>): void {
  const send = drawSend(tc);
  const scoped = tc.draw(booleans());
  const list: List = { id: send.id, op: "list" };
  if (scoped) {
    list.scope = send.scope;
  }
  const invalid = tc.draw(sampledFrom(INVALID));
  tc.note(`invalid field: ${invalid}; valid send: ${JSON.stringify(send)}`);
  assert.deepEqual(decode(send), send);
  assert.deepEqual(decode(list), list);
  assert.throws(() => decode(invalidRequests(send)[invalid]));
  markSend(send, hit);
  hit(scoped ? "scoped-list" : "unscoped-list");
  hit(invalid);
}

describe("Peers request decoder", () => {
  test("SH05 preserves generated wire fields and rejects a single malformed field", async () => {
    await reachRun(propertySettings(), STRICT_REACH, (tc, hit) => {
      assertStrictRequest(tc, hit);
    });
  });
});
