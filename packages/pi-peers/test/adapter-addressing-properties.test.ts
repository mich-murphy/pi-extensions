import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test, vi } from "vitest";
import type { Hit } from "../../../test-support/hegel-reach.js";
import { reachRun } from "../../../test-support/hegel-reach.js";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.js";
import type { Configuration } from "../adapter/config.js";
import type { SendOutcome } from "../adapter/send.js";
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

const retryCases = [
  "rebound",
  "expired",
  "changed to",
  "changed kind",
  "changed content",
  "unknown id",
] as const;

function drawRetry(tc: TestCase) {
  const kind = tc.draw(sampledFrom(retryCases));
  const alias = tc.draw(booleans());
  const scope = tc.draw(sampledFrom(["team", "other"]));
  const serial = tc.draw(integers({ minValue: 1, maxValue: 1000 }));
  const age = kind === "expired" ? 480_000 : tc.draw(sampledFrom([0, 479_999]));
  tc.note(JSON.stringify({ kind, alias, scope, serial, age }));
  return { kind, alias, scope, serial, age };
}

async function beginRetry(fx: Fixture, input: ReturnType<typeof drawRetry>) {
  const to = wireDelivery(input.serial).from;
  const [bound] = await list(fx, [descriptor(to, [input.scope])]);
  assert.ok(bound);
  const args = {
    to: bound.handle,
    content: `🪁${input.serial}`,
    kind: "update",
    format: "text",
    status: "in_progress",
  };
  fx.state.outcome = "unknown";
  const {
    details: { value },
  } = await fx.tool.run("peers_send", args);
  assert.ok("outcome" in value);
  assert.equal(value.outcome.tag, "unknown");
  const [original] = fx.sends;
  assert.ok(original);
  const replacement = { ...to, runtimeNonce: "f".repeat(32) };
  await list(fx, [descriptor(replacement, [input.scope === "team" ? "other" : "team"])]);
  assert.deepStrictEqual(fx.session.handles.resolve(args.to)?.peer, replacement);
  return { args, original, value };
}

async function assertRetry(tc: TestCase, hit: (label: (typeof retryCases)[number]) => void) {
  const input = drawRetry(tc);
  const fx = addressingFixture();
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  try {
    fx.register();
    const { args, original, value } = await beginRetry(fx, input);
    const changes = {
      rebound: {},
      expired: {},
      "unknown id": {},
      "changed to": { to: "s-ffff" },
      "changed kind": { kind: "request" },
      "changed content": { content: `${args.content}!` },
    };
    const reference = input.alias ? value.id : value.messageId;
    clock.mockReturnValue(input.age);
    const retryOf = input.kind === "unknown id" ? wireDelivery(0).message.id : reference;
    const result = await fx.tool.run("peers_send", {
      ...args,
      format: "markdown",
      status: "blocked",
      scope: "overridden",
      ...changes[input.kind],
      retryOf,
    });
    assertRetryResult(fx.sends, original, input.kind === "rebound", result.details.value);
    hit(input.kind);
  } finally {
    clock.mockRestore();
    fx.session.close();
  }
}

type VisibleSend = Awaited<ReturnType<Fixture["tool"]["run"]>>["details"]["value"];

function assertRetryResult(
  sends: ReadonlyArray<Send>,
  first: Send,
  live: boolean,
  result: VisibleSend,
) {
  assert.equal(sends.length, live ? 2 : 1);
  if (!live) {
    assert.ok("code" in result);
    assert.equal(result.code, "invalid_input");
    return;
  }
  const retry = sends[1];
  assert.ok(retry);
  assert.notEqual(retry.rid, first.rid);
  assert.deepStrictEqual(retry, { ...first, rid: retry.rid });
}

const replyCases = [
  "original sender",
  "replaced runtime",
  "unrelated sender",
  "different sender same id",
  "same sender distinct id",
  "exact duplicate",
  "retained at 255",
  "evicted at 256",
] as const;

function drawReply(tc: TestCase) {
  const kind = tc.draw(sampledFrom(replyCases));
  const scopeId = tc.draw(sampledFrom(["team", "other"]));
  const alias = tc.draw(booleans());
  const index = tc.draw(integers({ minValue: 512, maxValue: 50_000 }));
  const distinctScope = tc.draw(booleans());
  tc.note(JSON.stringify({ kind, scopeId, alias, index, distinctScope }));
  return { kind, alias, distinctScope, index, mail: { ...wireDelivery(index), scopeId } };
}

function fillTaken(fx: Fixture, count: number) {
  for (let index = 0; index < count; index++) {
    assert.equal(fx.deliver(wireDelivery(index)).tag, "admitted");
    assert.equal(fx.session.take(1).messages.length, 1);
  }
}

function assertReplyWrites(
  sends: ReadonlyArray<Send>,
  by: WireDelivery | undefined,
  required: boolean,
) {
  assert.ok(sends.length <= 1);
  if (sends.length === 0 && !required) {
    return;
  }
  const [wire] = sends;
  assert.ok(by);
  assert.ok(wire);
  assert.deepStrictEqual(wire.to, by.from);
  assert.equal(wire.scopeId, by.scopeId);
  assert.deepStrictEqual(wire.message.replyTo, { sender: by.from, messageId: by.message.id });
}

async function checkReply(
  fx: Fixture,
  input: ReturnType<typeof drawReply>,
  original: Awaited<ReturnType<typeof takeOne>>,
) {
  const { kind, alias, mail } = input;
  const other = { ...mail.from, machineId: "another" };
  const replacement = { ...mail.from, runtimeNonce: "e".repeat(32) };
  let to = original.from;
  if (kind === "replaced runtime") {
    const [bound] = await list(fx, [descriptor(replacement)]);
    assert.equal(bound?.handle, to);
  }
  if (kind === "unrelated sender") {
    to = fx.session.handles.sender(other, mail.scopeId);
  }
  await addTaken(fx, input, other);
  await fx.tool.run("peers_send", {
    to,
    kind: "reply",
    replyTo: alias ? original.id : original.messageId,
    content: "answer",
  });
  const impossible = ["replaced runtime", "unrelated sender", "evicted at 256"].includes(kind);
  const required = !impossible && (alias || kind !== "different sender same id");
  assertReplyWrites(fx.sends, required ? mail : undefined, required);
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
  if (kind === "retained at 255" || kind === "evicted at 256") {
    fillTaken(fx, kind === "retained at 255" ? 255 : 256);
  }
}

async function assertReply(tc: TestCase, hit: (label: (typeof replyCases)[number]) => void) {
  const input = drawReply(tc);
  const fx = addressingFixture();
  try {
    fx.register();
    const original = await takeOne(fx, input.mail);
    await checkReply(fx, input, original);
    hit(input.kind);
  } finally {
    fx.session.close();
  }
}

const takeModes = ["batch", "separate"] as const;
const replyKinds = ["reply", "update", "request"] as const;
const answeredMessages = ["first", "second"] as const;
const referenceKinds = ["alias", "raw"] as const;
const requestedScopes = ["omitted", "matching", "different"] as const;
const scopedReplyReach = [
  ...takeModes,
  ...answeredMessages,
  ...referenceKinds,
  ...requestedScopes,
  "first alias without scope",
  "second alias without scope",
  "matching alias",
  "matching raw",
  "ambiguous raw",
  "mismatched reply",
  "mismatched update",
  "mismatched request",
] as const;

function drawScopedReply(tc: TestCase) {
  const mode = tc.draw(sampledFrom(takeModes), "take mode");
  const answered = tc.draw(sampledFrom(answeredMessages), "answered message");
  const reference = tc.draw(sampledFrom(referenceKinds), "reference");
  const scope = tc.draw(sampledFrom(requestedScopes), "requested scope");
  const kind = tc.draw(sampledFrom(replyKinds), "outgoing kind");
  const firstScope = tc.draw(sampledFrom(["team", "other"]), "first scope");
  const serial = tc.draw(integers({ minValue: 0, maxValue: 0xff_ff_ff_ff }), "ID prefix");
  return { mode, answered, reference, scope, kind, firstScope, serial };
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

const ambiguousHint = "replyTo matches multiple taken messages; use the alias shown by peers_take.";
const scopeHint = "replyTo uses the scope of the message it answers; omit scope.";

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
  const { answered, reference, scope, kind } = input;
  if (reference === "raw" && scope === "omitted") {
    assertReplyRefusal(result, ambiguousHint);
    assert.equal(fx.sends.length, 0);
    hit("ambiguous raw");
    return;
  }
  if (reference === "alias" && scope === "different") {
    assertReplyRefusal(result, scopeHint);
    assert.equal(fx.sends.length, 0);
    hit(`mismatched ${kind}`);
    return;
  }
  assertReplyWrites(fx.sends, expected, true);
  assert.equal(fx.sends[0]?.message.kind, kind);
  hit(scope === "omitted" ? `${answered} alias without scope` : `matching ${reference}`);
}

async function assertScopedReply(tc: TestCase, hit: Hit<(typeof scopedReplyReach)[number]>) {
  const input = drawScopedReply(tc);
  const { mode, answered, reference, scope, kind, firstScope, serial } = input;
  const fx = addressingFixture();
  try {
    fx.register();
    const id = serial.toString(16).padStart(8, "0").padEnd(32, "0");
    const first = { ...wireDelivery(serial, { id }), scopeId: firstScope };
    const second = { ...first, scopeId: firstScope === "team" ? "other" : "team" };
    const [one, two] = await takePair(fx, [first, second], mode);
    assert.notEqual(one.id, two.id);
    const [target, alternate, shown] =
      answered === "first" ? [first, second, one] : [second, first, two];
    const requested = scope === "different" ? alternate : target;
    const args = {
      to: shown.from,
      kind,
      content: "answer",
      replyTo: reference === "alias" ? shown.id : shown.messageId,
    };
    if (scope !== "omitted") {
      Object.assign(args, { scope: requested.scopeId });
    }
    const result = await fx.tool.run("peers_send", args);
    assertScopedResult(fx, input, reference === "alias" ? target : requested, result, hit);
    hit(mode);
    hit(answered);
    hit(reference);
    hit(scope);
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
  note: string,
  kind: (typeof hintCases)[number],
  machine: string,
  scope: string,
) {
  const clauses = {
    "local discover fallback": ["This machine's peers configuration", `in scope ${scope}`],
    "remote request": [`${machine} refused it`, `in scope ${scope}`, "so at most a reply"],
    "remote answer": [`${machine} refused it`, `in scope ${scope}`, "reply window"],
    unjoined: ["Not delivered", `This session has not joined scope ${scope}`],
    unknown: ["may have arrived", "retryOf"],
  };
  for (const clause of clauses[kind]) {
    assert.ok(note.includes(clause), note);
  }
  assert.ok(!note.includes("cannot duplicate"), note);
  if (kind === "unjoined") {
    assert.doesNotMatch(note, /tailnet policy|does not grant `push`/u);
  }
}

function drawGuidance(tc: TestCase) {
  const kind = tc.draw(sampledFrom(hintCases));
  const scope = tc.draw(sampledFrom(["team", "other"]));
  const first = scope === "team" ? "other" : "team";
  const { from, to: self } = wireDelivery(1);
  const local = kind === "local discover fallback";
  const joined = kind !== "unjoined";
  const listedScope = joined ? scope : first;
  const target = local ? { ...self, runtimeNonce: from.runtimeNonce } : from;
  const roster = [
    descriptor(target, local ? [first, scope] : [listedScope]),
    descriptor(self, [listedScope]),
  ];
  tc.note(JSON.stringify({ kind, scope, listedScope, local, joined }));
  return { kind, scope, listedScope, local, joined, roster, self, target, first };
}

async function assertGuidance(tc: TestCase, hit: (label: (typeof hintCases)[number]) => void) {
  const { kind, scope, listedScope, local, joined, roster, self, target, first } = drawGuidance(tc);
  const fx = addressingFixture([
    { machineId: self.machineId, scopeId: scope, permissions: ["discover"] },
  ]);
  try {
    fx.register(joined ? ["team", "other"] : [first]);
    const to = await assertListed(fx, roster, listedScope);
    fx.state.outcome = kind === "unknown" ? "unknown" : "not_admitted";
    const result = await guidanceSend(fx, to, scope, kind);
    assert.equal(fx.sends.length, Number(!local && joined));
    if (!joined) {
      assertUnjoined(result.details.value);
    }
    assertHint(result.content[0]?.text ?? "", kind, target.machineId, scope);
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

function assertUnjoined(result: VisibleSend) {
  assert.ok("outcome" in result);
  assert.deepStrictEqual(result.outcome, {
    tag: "not_admitted",
    code: "forbidden",
    messageId: result.messageId,
  });
}

async function guidanceSend(
  fx: Fixture,
  to: string,
  scopeId: string,
  kind: (typeof hintCases)[number],
) {
  const args = { to, content: "answer" };
  if (kind === "unjoined") {
    return fx.tool.run("peers_send", { ...args, kind: "request", scope: scopeId });
  }
  if (kind !== "remote answer") {
    return fx.tool.run("peers_send", { ...args, kind: "request" });
  }
  const question = await takeOne(fx, { ...wireDelivery(1), scopeId });
  return fx.tool.run("peers_send", { ...args, kind: "reply", replyTo: question.id });
}

describe("adapter addressing", () => {
  test("retryOf preserves the first wire message across a handle rebind until the retry window closes", async () =>
    reachRun(propertySettings(), retryCases, assertRetry));

  test(
    "a taken id cannot send a reply to an unrelated or replacement runtime",
    { timeout: propertyTimeout(5000) },
    async () => reachRun(propertySettings(), replyCases, async (tc, hit) => assertReply(tc, hit)),
  );

  test("replyTo uses taken identity for every kind and requires a scope to select a colliding raw ID", async () =>
    reachRun(propertySettings(), scopedReplyReach, assertScopedReply));

  test("an evicted scoped entry leaves its raw ID ambiguous", async () => {
    const fx = addressingFixture();
    try {
      fx.register();
      const first = wireDelivery(512);
      const original = await takeOne(fx, first);
      const surviving = await takeOne(fx, { ...first, scopeId: "other" });
      fillTaken(fx, 255);
      const args = { to: original.from, kind: "reply", content: "answer" };
      const evicted = await fx.tool.run("peers_send", { ...args, replyTo: original.id });
      expect(evicted.details.value).toMatchObject({
        tag: "error",
        code: "invalid_input",
        note: "replyTo does not match a message you took; check its id.",
      });
      expect(fx.sends).toHaveLength(0);
      const raw = await fx.tool.run("peers_send", { ...args, replyTo: original.messageId });
      expect(fx.sends).toHaveLength(0);
      assertReplyRefusal(raw, ambiguousHint);
      await fx.tool.run("peers_send", { ...args, replyTo: surviving.messageId, scope: "other" });
      assertReplyWrites(fx.sends, { ...first, scopeId: "other" }, true);
    } finally {
      fx.session.close();
    }
  });

  test("a raw ID and explicit scope use the handle to distinguish two senders in that scope", async () => {
    const fx = addressingFixture();
    try {
      fx.register();
      const first = wireDelivery(512);
      const second = { ...first, from: { ...first.from, machineId: "another" } };
      await takeOne(fx, first);
      const target = await takeOne(fx, second);
      await fx.tool.run("peers_send", {
        to: target.from,
        kind: "reply",
        replyTo: target.messageId,
        scope: second.scopeId,
        content: "answer",
      });
      assertReplyWrites(fx.sends, second, true);
    } finally {
      fx.session.close();
    }
  });

  test.each([
    { scenario: "no sender used it", secondScope: "team" },
    { scenario: "only another sender used it", secondScope: "other" },
  ])("a colliding raw ID is refused in a scope where $scenario", async ({ secondScope }) => {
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
      const result = await fx.tool.run("peers_send", {
        to: original.from,
        kind: "reply",
        replyTo: original.messageId,
        scope: "other",
        content: "answer",
      });
      assertReplyRefusal(result, ambiguousHint);
      expect(fx.sends).toHaveLength(0);
    } finally {
      fx.session.close();
    }
  });

  test("listing binds the allowed scope and send guidance names the actual rule without promising safe replay", async () =>
    reachRun(propertySettings(), hintCases, assertGuidance));

  test("an unjoined scope refusal says this session has not joined the requested scope", async () => {
    const fx = addressingFixture();
    try {
      fx.register(["team"]);
      const [peer] = await list(fx, [descriptor(wireDelivery(1).from)]);
      assert.ok(peer);
      const result = await fx.tool.run("peers_send", {
        to: peer.handle,
        scope: "other",
        kind: "update",
        content: "x",
      });
      expect(fx.sends).toHaveLength(0);
      expect(result.details.value).toMatchObject({
        outcome: { tag: "not_admitted", code: "forbidden" },
      });
      expect(result.content[0]?.text).toMatch(
        /\b(?:not joined|hasn.t joined|not a member|does not belong)\b/u,
      );
    } finally {
      fx.session.close();
    }
  });
});
