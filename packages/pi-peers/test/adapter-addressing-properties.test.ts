import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import type { Hit } from "../../../test-support/hegel-reach.js";
import { reachRun } from "../../../test-support/hegel-reach.js";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.js";
import type { Configuration } from "../adapter/config.js";
import type { SendOutcome } from "../adapter/send.js";
import type { ToolResult } from "../adapter/tools.js";
import type { Connection, Reply, Request } from "../adapter/transport.js";
import type { PeerRef } from "../protocol/schema.js";
import { inboxFixture, wireDelivery } from "./inbox-session-fixture.js";
import type { WireDelivery } from "./inbox-session-fixture.js";

type Send = Extract<Request, { op: "send" }>;
type Discovery = Extract<Reply, { forOp: "discover" }>;
type Roster = Extract<Discovery["outcome"], { tag: "ok" }>["value"]["peers"];

type GatewayState = { roster: Roster; outcome: SendOutcome["tag"] };

function addressingFixture(policies?: Configuration["policies"]) {
  const fx = inboxFixture(policies);
  const sends: Array<Send> = [];
  const state: GatewayState = {
    roster: [],
    outcome: "admitted",
  };
  const connection: Connection = {
    request: async (frame) => {
      const head = { v: 2, op: "result", rid: frame.rid } as const;
      if (frame.op === "discover") {
        return {
          ...head,
          forOp: "discover",
          outcome: { tag: "ok", value: { peers: state.roster, watching: false } },
        };
      }
      assert.equal(frame.op, "send");
      sends.push(frame);
      return { ...head, forOp: "send", outcome: gatewayOutcome(state.outcome, frame.message.id) };
    },
    close: () => undefined,
    isOpen: () => true,
    pendingCount: () => 0,
  };
  return {
    ...fx,
    sends,
    state,
    register: (scopes = ["team", "other"]) => {
      fx.register(scopes, connection);
    },
  };
}

function gatewayOutcome(tag: SendOutcome["tag"], messageId: string): SendOutcome {
  if (tag === "admitted") {
    return { tag, messageId, correlation: "none", durable: false };
  }
  if (tag === "unknown") {
    return { tag, messageId, code: "unavailable" };
  }
  return { tag, messageId, code: "forbidden" };
}

type Fixture = ReturnType<typeof addressingFixture>;

function descriptor(peer: PeerRef, scopeIds = ["team"], label = "self") {
  return { peer, scopeIds, label };
}

async function list(fx: Fixture, roster: Roster) {
  fx.state.roster = roster;
  const {
    details: { value },
  } = await fx.tool.run("peers_list", {});
  assert.ok("peers" in value);
  return value.peers;
}

async function takeOne(fx: Fixture, frame: WireDelivery) {
  assert.equal(fx.deliver(frame).tag, "admitted");
  const {
    details: { value },
  } = await fx.tool.run("peers_take", { limit: 1 });
  assert.ok("messages" in value);
  const [message] = value.messages;
  assert.ok(message);
  return message;
}

const replyCases = [
  "original sender",
  "replaced runtime",
  "unrelated sender",
  "different sender same id",
  "same sender distinct id",
  "exact duplicate",
  "alias of a sent message",
] as const;
const replyReach = [
  ...replyCases,
  "raw ID of a taken message",
  "raw ID shared by two taken messages",
  "alias accepted",
] as const;
type ReplyHit = Hit<(typeof replyReach)[number]>;

function drawReply(tc: TestCase) {
  const kind = tc.draw(sampledFrom(replyCases));
  const scopeId = tc.draw(sampledFrom(["team", "other"]));
  const index = tc.draw(integers({ minValue: 512, maxValue: 50_000 }));
  const distinctScope = tc.draw(booleans());
  tc.note(JSON.stringify({ kind, scopeId, index, distinctScope }));
  return { kind, distinctScope, index, mail: { ...wireDelivery(index), scopeId } };
}

function addDisplayAliases(fx: Fixture) {
  for (let index = 0; index < 4095; index++) {
    fx.session.aliases.aliasMessage(wireDelivery(index).message.id);
  }
}

function assertReplyWrites(sends: ReadonlyArray<Send>, by: WireDelivery) {
  assert.equal(sends.length, 1);
  const [wire] = sends;
  assert.ok(wire);
  assert.deepStrictEqual(wire.to, by.from);
  assert.equal(wire.scopeId, by.scopeId);
  assert.deepStrictEqual(wire.message.replyTo, { sender: by.from, messageId: by.message.id });
}

const notTakenHint = "replyTo does not match a message you took; use the id shown by peers_take.";
const aliasRefusals = new Map([
  [
    "replaced runtime",
    "The session that sent that message has restarted, so a reply cannot reach it. Send it a new update instead.",
  ],
  [
    "unrelated sender",
    "replyTo is a message from a different session; set to to the handle it came from.",
  ],
]);

async function checkReply(fx: Fixture, input: ReturnType<typeof drawReply>, hit: ReplyHit) {
  const { kind, mail } = input;
  const original = await takeOne(fx, mail);
  const other = { ...mail.from, machineId: "another" };
  const replacement = { ...mail.from, runtimeNonce: "e".repeat(32) };
  let to = original.from;
  if (kind === "replaced runtime") {
    const [bound] = await list(fx, [descriptor(replacement)]);
    assert.ok(bound);
    const expected = { peer: replacement, scopeId: "team" };
    assert.deepStrictEqual(fx.session.handles.resolve(to), expected);
    assert.deepStrictEqual(fx.session.handles.resolve(bound.handle), expected);
  }
  if (kind === "unrelated sender") {
    to = fx.session.handles.sender(other, mail.scopeId);
  }
  await addTaken(fx, input, other);
  const args = { to, kind: "reply", content: "answer" };
  const raw = await fx.tool.run("peers_send", { ...args, replyTo: original.messageId });
  assertReplyRefusal(raw, notTakenHint);
  assert.equal(fx.sends.length, 0);
  if (kind === "original sender") {
    hit("raw ID of a taken message");
  }
  if (kind === "different sender same id") {
    hit("raw ID shared by two taken messages");
  }
  await checkTakenAlias(fx, input, { ...args, replyTo: original.id }, hit);
}

async function checkTakenAlias(
  fx: Fixture,
  input: ReturnType<typeof drawReply>,
  args: { to: string; kind: string; content: string; replyTo: string },
  hit: ReplyHit,
) {
  const result = await fx.tool.run("peers_send", args);
  const refusal = aliasRefusals.get(input.kind);
  if (refusal !== undefined) {
    assertReplyRefusal(result, refusal);
    assert.equal(fx.sends.length, 0);
    return;
  }
  assertReplyWrites(fx.sends, input.mail);
  hit("alias accepted");
}

async function checkSentAlias(fx: Fixture, mail: WireDelivery) {
  const to = fx.session.handles.sender(mail.from, mail.scopeId);
  const {
    details: { value },
  } = await fx.tool.run("peers_send", {
    to,
    kind: "update",
    content: "first send",
  });
  assert.ok("outcome" in value);
  await takeOne(fx, { ...mail, message: { ...mail.message, id: value.messageId } });
  const result = await fx.tool.run("peers_send", {
    to,
    kind: "reply",
    content: "answer",
    replyTo: value.id,
  });
  assertReplyRefusal(result, notTakenHint);
  assert.equal(fx.sends.length, 1);
}

async function addTaken(fx: Fixture, input: ReturnType<typeof drawReply>, other: PeerRef) {
  const { kind, mail } = input;
  const secondScope = mail.scopeId === "team" ? "other" : "team";
  if (kind === "different sender same id") {
    await takeOne(fx, {
      ...mail,
      from: other,
      scopeId: input.distinctScope ? secondScope : mail.scopeId,
    });
  }
  if (kind === "same sender distinct id") {
    await takeOne(fx, {
      ...mail,
      scopeId: secondScope,
      message: wireDelivery(input.index + 1).message,
    });
  }
  if (kind === "exact duplicate") {
    assert.equal(fx.deliver(mail).tag, "admitted");
    assert.deepStrictEqual(fx.session.take(1).messages, []);
  }
}

async function assertReply(tc: TestCase, hit: ReplyHit) {
  const input = drawReply(tc);
  const fx = addressingFixture();
  try {
    fx.register();
    if (input.kind === "alias of a sent message") {
      await checkSentAlias(fx, input.mail);
    } else {
      await checkReply(fx, input, hit);
    }
    hit(input.kind);
  } finally {
    fx.session.close();
  }
}

const takeModes = ["batch", "separate"] as const;
const replyKinds = ["reply", "update", "request"] as const;
const answeredMessages = ["first", "second"] as const;
const referenceKinds = ["alias", "raw"] as const;
const scopedReplyReach = [
  ...takeModes,
  ...answeredMessages,
  ...referenceKinds,
  "first alias",
  "second alias",
  "raw refused",
] as const;

function drawScopedReply(tc: TestCase) {
  const mode = tc.draw(sampledFrom(takeModes), "take mode");
  const answered = tc.draw(sampledFrom(answeredMessages), "answered message");
  const reference = tc.draw(sampledFrom(referenceKinds), "reference");
  const kind = tc.draw(sampledFrom(replyKinds), "outgoing kind");
  const firstScope = tc.draw(sampledFrom(["team", "other"]), "first scope");
  const serial = tc.draw(integers({ minValue: 0, maxValue: 0xff_ff_ff_ff }), "ID prefix");
  return { mode, answered, reference, kind, firstScope, serial };
}

async function takePair(
  fx: Fixture,
  [first, second]: [WireDelivery, WireDelivery],
  mode: (typeof takeModes)[number],
) {
  if (mode === "separate") {
    return [await takeOne(fx, first), await takeOne(fx, second)] as const;
  }
  assert.equal(fx.deliver(first).tag, "admitted");
  assert.equal(fx.deliver(second).tag, "admitted");
  const {
    details: { value },
  } = await fx.tool.run("peers_take", { limit: 2 });
  assert.ok("messages" in value);
  const [one, two] = value.messages;
  assert.ok(one && two);
  return [one, two] as const;
}

function assertReplyRefusal(result: Awaited<ReturnType<Fixture["tool"]["run"]>>, note: string) {
  assert.equal(result.isError, true);
  assert.deepStrictEqual(result.details.value, { tag: "error", code: "invalid_input", note });
  assert.equal(result.content[0]?.text, note);
}

function assertScopedResult(
  fx: Fixture,
  input: ReturnType<typeof drawScopedReply>,
  expected: WireDelivery,
  result: Awaited<ReturnType<Fixture["tool"]["run"]>>,
  hit: Hit<(typeof scopedReplyReach)[number]>,
) {
  const { answered, reference, kind } = input;
  if (reference === "raw") {
    assertReplyRefusal(result, notTakenHint);
    assert.equal(fx.sends.length, 0);
    hit("raw refused");
    return;
  }
  assertReplyWrites(fx.sends, expected);
  assert.equal(fx.sends[0]?.message.kind, kind);
  hit(`${answered} alias`);
}

async function assertScopedReply(tc: TestCase, hit: Hit<(typeof scopedReplyReach)[number]>) {
  const input = drawScopedReply(tc);
  const { mode, answered, reference, kind, firstScope, serial } = input;
  const fx = addressingFixture();
  try {
    fx.register();
    const id = serial.toString(16).padStart(8, "0").padEnd(32, "0");
    const first = { ...wireDelivery(serial, { id }), scopeId: firstScope };
    const second = { ...first, scopeId: firstScope === "team" ? "other" : "team" };
    const [one, two] = await takePair(fx, [first, second], mode);
    assert.notEqual(one.id, two.id);
    const [target, shown] = answered === "first" ? [first, one] : [second, two];
    const result = await fx.tool.run("peers_send", {
      to: shown.from,
      kind,
      content: "answer",
      replyTo: reference === "alias" ? shown.id : shown.messageId,
    });
    assertScopedResult(fx, input, target, result, hit);
    hit(mode);
    hit(answered);
    hit(reference);
  } finally {
    fx.session.close();
  }
}

const hintCases = [
  "local discover fallback",
  "remote request",
  "remote answer",
  "unjoined",
  "unknown",
] as const;

function assertHint(
  result: ToolResult,
  kind: (typeof hintCases)[number],
  machine: string,
  scope: string,
) {
  if (kind === "unjoined") {
    assertUnjoined(result);
    return;
  }
  if (kind === "local discover fallback") {
    assertSendRefusal(
      result,
      "forbidden",
      `Not delivered. This machine's peers configuration does not grant \`push\` in scope ${scope}. Do not retry; tell the user, who can turn it on under Permissions in \`/peers setup\`.`,
    );
    return;
  }
  const note = result.content[0]?.text ?? "";
  const clauses = {
    "remote request": [`${machine} refused it`, `in scope ${scope}`, "so at most a reply"],
    "remote answer": [`${machine} refused it`, `in scope ${scope}`, "reply window"],
    unknown: ["may have arrived", "Do not send it again", "ask the recipient whether it arrived"],
  };
  for (const clause of clauses[kind]) {
    assert.ok(note.includes(clause), note);
  }
  assert.ok(!note.includes("cannot duplicate"), note);
}

function drawGuidance(tc: TestCase) {
  const kind = tc.draw(sampledFrom(hintCases));
  const scope = tc.draw(sampledFrom(["team", "other"]));
  const first = scope === "team" ? "other" : "team";
  const { from, to: self } = wireDelivery(1);
  const local = kind === "local discover fallback";
  const joined = kind !== "unjoined";
  const target = local ? { ...self, runtimeNonce: from.runtimeNonce } : from;
  const roster = [descriptor(target, local ? [first, scope] : [scope]), descriptor(self, [scope])];
  tc.note(JSON.stringify({ kind, scope, local, joined }));
  return { kind, scope, local, joined, roster, self, target, first };
}

async function assertGuidance(tc: TestCase, hit: (label: (typeof hintCases)[number]) => void) {
  const { kind, scope, local, joined, roster, self, target, first } = drawGuidance(tc);
  const fx = addressingFixture([
    { machineId: self.machineId, scopeId: scope, permissions: ["discover"] },
  ]);
  try {
    fx.register();
    const to = await assertListed(fx, roster, scope);
    if (!joined) {
      fx.register([first]);
    }
    fx.state.outcome = kind === "unknown" ? "unknown" : "not_admitted";
    const result = await guidanceSend(fx, to, scope, kind);
    assert.equal(fx.sends.length, Number(!local && joined));
    assertHint(result, kind, target.machineId, scope);
    hit(kind);
  } finally {
    fx.session.close();
  }
}

async function assertListed(fx: Fixture, roster: Roster, scopeId: string) {
  const [shown, own] = await list(fx, roster);
  assert.ok(shown);
  assert.equal(shown.self, false);
  assert.equal(own?.self, true);
  assert.deepStrictEqual(fx.session.handles.resolve(shown.handle), {
    peer: roster[0]?.peer,
    scopeId,
  });
  return shown.handle;
}

function assertUnjoined(result: ToolResult) {
  assertSendRefusal(
    result,
    "unavailable",
    "Not delivered. Peers is not connected, or that scope is not available to this session. Ask the user to run `/peers status`.",
  );
}

function assertSendRefusal(result: ToolResult, code: "forbidden" | "unavailable", note: string) {
  const { value } = result.details;
  assert.ok("outcome" in value);
  assert.deepStrictEqual(value.outcome, { tag: "not_admitted", code, messageId: value.messageId });
  assert.equal(result.content[0]?.text, `${note}\nid ${value.id}`);
}

async function guidanceSend(
  fx: Fixture,
  to: string,
  scopeId: string,
  kind: (typeof hintCases)[number],
) {
  const args = { to, content: "answer" };
  if (kind !== "remote answer") {
    return fx.tool.run("peers_send", { ...args, kind: "request" });
  }
  const question = await takeOne(fx, { ...wireDelivery(1), scopeId });
  return fx.tool.run("peers_send", { ...args, kind: "reply", replyTo: question.id });
}

describe("adapter addressing", () => {
  test(
    "replyTo requires a retained taken alias and sends only to its original runtime and scope",
    { timeout: propertyTimeout(5000) },
    async () => reachRun(propertySettings(), replyReach, async (tc, hit) => assertReply(tc, hit)),
  );

  test("replyTo uses taken aliases for every kind and refuses raw IDs shared across scopes", async () =>
    reachRun(propertySettings(), scopedReplyReach, assertScopedReply));

  test("a taken alias still answers its own message after 257 later takes", async () => {
    const fx = addressingFixture();
    try {
      fx.register();
      const first = { ...wireDelivery(512), scopeId: "other" };
      const original = await takeOne(fx, first);
      for (let index = 0; index < 257; index++) {
        await takeOne(fx, wireDelivery(index));
      }
      await fx.tool.run("peers_send", {
        to: original.from,
        kind: "reply",
        content: "answer",
        replyTo: original.id,
      });
      assertReplyWrites(fx.sends, first);
    } finally {
      fx.session.close();
    }
  });

  test("an alias evicted from the 4,096-entry table and a shared raw ID are refused, but the surviving alias works", async () => {
    const fx = addressingFixture();
    try {
      fx.register();
      const first = wireDelivery(512);
      const original = await takeOne(fx, first);
      const surviving = await takeOne(fx, { ...first, scopeId: "other" });
      addDisplayAliases(fx);
      const args = { to: original.from, kind: "reply", content: "answer" };
      const evicted = await fx.tool.run("peers_send", { ...args, replyTo: original.id });
      assertReplyRefusal(evicted, notTakenHint);
      expect(fx.sends).toHaveLength(0);
      const raw = await fx.tool.run("peers_send", { ...args, replyTo: original.messageId });
      assertReplyRefusal(raw, notTakenHint);
      expect(fx.sends).toHaveLength(0);
      await fx.tool.run("peers_send", { ...args, replyTo: surviving.id });
      assertReplyWrites(fx.sends, { ...first, scopeId: "other" });
    } finally {
      fx.session.close();
    }
  });

  test("a shared raw ID is refused when addressed to a matching sender", async () => {
    const fx = addressingFixture();
    try {
      fx.register();
      const first = wireDelivery(512);
      const second = { ...first, from: { ...first.from, machineId: "another" } };
      await takeOne(fx, first);
      const target = await takeOne(fx, second);
      const result = await fx.tool.run("peers_send", {
        to: target.from,
        kind: "reply",
        replyTo: target.messageId,
        content: "answer",
      });
      assertReplyRefusal(result, notTakenHint);
      expect(fx.sends).toHaveLength(0);
    } finally {
      fx.session.close();
    }
  });

  test.each([
    { scenario: "no sender used it", secondScope: "team" },
    { scenario: "only another sender used it", secondScope: "other" },
  ])(
    "a shared raw ID gets the same refusal in a scope where $scenario",
    async ({ secondScope }) => {
      const fx = addressingFixture();
      try {
        fx.register();
        const first = wireDelivery(512);
        const original = await takeOne(fx, first);
        await takeOne(fx, {
          ...first,
          from: { ...first.from, machineId: "another" },
          scopeId: secondScope,
        });
        const [bound] = await list(fx, [descriptor(first.from, ["other"])]);
        assert.ok(bound);
        const expected = { peer: first.from, scopeId: "other" };
        assert.deepStrictEqual(fx.session.handles.resolve(original.from), expected);
        assert.deepStrictEqual(fx.session.handles.resolve(bound.handle), expected);
        const result = await fx.tool.run("peers_send", {
          to: original.from,
          kind: "reply",
          replyTo: original.messageId,
          content: "answer",
        });
        assertReplyRefusal(result, notTakenHint);
        expect(fx.sends).toHaveLength(0);
      } finally {
        fx.session.close();
      }
    },
  );

  test("listing binds the allowed scope and send guidance names the actual rule without promising safe replay", async () =>
    reachRun(propertySettings(), hintCases, assertGuidance));

  test("a send to a handle bound to an unjoined scope is unavailable", async () => {
    const fx = addressingFixture();
    try {
      fx.register(["other"]);
      const [peer] = await list(fx, [descriptor(wireDelivery(1).from, ["other"])]);
      assert.ok(peer);
      fx.register(["team"]);
      const result = await fx.tool.run("peers_send", {
        to: peer.handle,
        kind: "update",
        content: "x",
      });
      expect(fx.sends).toHaveLength(0);
      assertUnjoined(result);
    } finally {
      fx.session.close();
    }
  });
});
