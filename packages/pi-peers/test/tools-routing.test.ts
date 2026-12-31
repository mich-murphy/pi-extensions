import assert from "node:assert/strict";
import { describe, expect, test } from "vitest";
import type { ToolResult, ToolValue } from "../adapter/tools.js";
import { memoryAdapterSession } from "./support/adapter-session.js";
import { testClock } from "./support/clock.js";
import { config, hexId, message, peer, remotePeer, result } from "./support/frames.js";
import { toolSession } from "./support/tool-session.js";

const beta = remotePeer();
const self = peer();
const local = peer({ sessionId: "next", runtimeNonce: "d".repeat(32) });
const restarted = { ...beta, runtimeNonce: "c".repeat(32) };
const other = { ...beta, machineId: "another" };
const original = "e".repeat(32);
const INVALID = "The arguments were rejected before anything was sent. Check them.";
const NOT_TAKEN = "replyTo does not match a message you took; use the id shown by peers_take.";
const TOO_LARGE = "The message is too large. Shorten it and send again.";
const ADMITTED = "Delivered to their inbox; not yet read, accepted or done.";
const UNKNOWN = "It may have arrived. Do not send it again; ask the recipient whether it arrived.";
const NO_SCOPE =
  "Not delivered. Peers is not connected, or that scope is not available to this session. Ask the user to run `/peers status`.";
const LOCAL_DENIAL =
  "Not delivered. This machine's peers configuration does not grant `push` in scope team. Do not retry; tell the user, who can turn it on under Permissions in `/peers setup`.";

const reply = { kind: "reply", content: "x" };
const update = { kind: "update", content: "x" };

type Fixture = ReturnType<typeof toolSession>;
type Details = Extract<ToolValue, { outcome: unknown }>;

function sent(output: ToolResult) {
  const value = output.details.value;
  assert("outcome" in value);
  return value;
}

function taken(output: ToolResult) {
  const value = output.details.value;
  assert("messages" in value);
  return value.messages;
}

function listed(output: ToolResult) {
  const value = output.structuredContent;
  assert(value?.ok === true);
  return value.peers;
}

async function list(fixture: Fixture, ...identities: Array<typeof beta>) {
  const peers = identities.map((identity) => ({
    peer: identity,
    label: "Builder",
    scopeIds: ["team"],
  }));
  fixture.client.discover.mockResolvedValueOnce(
    result("discover", hexId(1), { tag: "ok", value: { peers, watching: false } }),
  );
  return listed(await fixture.run("peers_list")).map((entry) => entry.handle);
}

function expectError(output: ToolResult, code: string, note: string) {
  expect(output).toStrictEqual({
    isError: true,
    content: [{ type: "text", text: note }],
    details: { value: { tag: "error", code, note } },
  });
}

function expectSent(output: ToolResult, expected: Omit<Details, "id">) {
  const id = sent(output).id;
  expect(id).toMatch(/^m-[0-9a-f]{4}(?:[0-9a-f]{2})*(?:\/\d+)?$/u);
  expect(output.details.value).toStrictEqual({ ...expected, id });
  expect(output.content).toStrictEqual([{ type: "text", text: `${expected.note}\nid ${id}` }]);
}

describe("Peers send routing and outcomes", () => {
  test("uses the listed runtime until relisting and keeps the deadline from before recovery", async () => {
    const clock = testClock();
    const fixture = toolSession();
    const [handle] = await list(fixture, beta);
    assert(handle !== undefined);
    fixture.client.discover.mockResolvedValueOnce(
      result("discover", hexId(2), {
        tag: "ok",
        value: { peers: [{ peer: restarted, label: "New", scopeIds: ["team"] }], watching: false },
      }),
    );
    fixture.client.recoverForTool.mockImplementationOnce(async () => {
      clock.jumpMonotonic(3000);
    });
    const signal = new AbortController().signal;
    const first = await fixture.run(
      "peers_send",
      { to: handle, kind: "update", content: "hi" },
      signal,
    );
    const { messageId, id } = sent(first);
    expect(messageId).toMatch(/^[0-9a-f]{32}$/u);
    expect(id).toBe(`m-${messageId.slice(0, 4)}`);
    expect(fixture.client.recoverForTool).toHaveBeenLastCalledWith({ deadline: 16_000, signal });
    expect(fixture.session.send).toHaveBeenCalledExactlyOnceWith(
      beta,
      "team",
      { id: messageId, kind: "update", content: "hi", format: "markdown" },
      signal,
      16_000,
    );
    expect(fixture.client.discover).toHaveBeenCalledOnce();
    expectSent(first, {
      to: handle,
      toLabel: "Builder",
      messageId,
      outcome: { tag: "admitted", messageId, correlation: "none", durable: false },
      note: ADMITTED,
    });
    expect(first.isError).not.toBe(true);
    expect(listed(await fixture.run("peers_list"))).toStrictEqual([
      { handle, machine: "beta", label: "New", self: false, restarted: true },
    ]);
    const second = await fixture.run("peers_send", {
      to: handle,
      kind: "update",
      content: "again",
      format: "text",
      status: "completed",
    });
    expect(fixture.session.send).toHaveBeenNthCalledWith(
      2,
      restarted,
      "team",
      {
        id: sent(second).messageId,
        kind: "update",
        content: "again",
        format: "text",
        status: "completed",
      },
      undefined,
      19_000,
    );
    expect(fixture.client.discover).toHaveBeenCalledTimes(2);
  });

  test.each([
    ["unbound handle", { to: "s-ffff" }, "invalid_input", "Unknown handle; call peers_list."],
    [
      "reply without an alias",
      { kind: "reply" },
      "invalid_input",
      "A reply needs replyTo: the id shown by peers_take for the message you are answering.",
    ],
    [
      "request with status",
      { kind: "request", status: "completed" },
      "invalid_input",
      "A request cannot carry a status; use kind update or reply to report one.",
    ],
    ["empty content", { content: "" }, "invalid_input", INVALID],
    ["unknown status", { status: "done" }, "invalid_input", INVALID],
    ["unknown format", { format: "html" }, "invalid_input", INVALID],
    ["scope override", { scope: "team" }, "invalid_input", INVALID],
    ["manual replay", { retryOf: "m-1234" }, "invalid_input", INVALID],
    [
      "JSON-escaped frame overflow",
      { content: "\\".repeat(20_000) },
      "delivery_too_large",
      TOO_LARGE,
    ],
    ["authored UTF-8 overflow", { content: "é".repeat(12_289) }, "delivery_too_large", TOO_LARGE],
  ] as const)("refuses %s before sending", async (_case, args, code, note) => {
    const fixture = toolSession();
    const [to] = await list(fixture, beta);
    expectError(await fixture.run("peers_send", { to, ...update, ...args }), code, note);
    expect(fixture.session.send).not.toHaveBeenCalled();
  });

  test("sends backslashes when the escaped frame still fits", async () => {
    const fixture = toolSession();
    const [to] = await list(fixture, beta);
    const content = "\\".repeat(15_000);
    const output = await fixture.run("peers_send", { to, ...update, content });
    expect(sent(output).outcome.tag).toBe("admitted");
    expect(fixture.session.send.mock.calls[0]?.[2].content).toBe(content);
  });

  test.each([
    [12_287, "markdown"],
    [12_288, "text"],
    [12_288, "git-diff"],
    [12_288, "git-format-patch"],
  ] as const)(
    "accepts %i two-byte characters in a %s request without status",
    async (count, format) => {
      const fixture = toolSession();
      const [to] = await list(fixture, beta);
      const content = "é".repeat(count);
      const output = await fixture.run("peers_send", { to, kind: "request", format, content });
      expect(fixture.session.send).toHaveBeenCalledExactlyOnceWith(
        beta,
        "team",
        { id: sent(output).messageId, kind: "request", format, content },
        undefined,
        expect.any(Number),
      );
      expect(sent(output).outcome.tag).toBe("admitted");
    },
  );

  test.each([
    "accepted",
    "declined",
    "needs_clarification",
    "planned",
    "in_progress",
    "blocked",
    "completed",
    "failed",
    "cancelled",
  ])("preserves the update status %s", async (status) => {
    const fixture = toolSession();
    const [to] = await list(fixture, beta);
    const output = await fixture.run("peers_send", { to, ...update, status });
    expect(fixture.session.send).toHaveBeenCalledExactlyOnceWith(
      beta,
      "team",
      { id: sent(output).messageId, kind: "update", format: "markdown", content: "x", status },
      undefined,
      expect.any(Number),
    );
  });

  test("refuses raw IDs and sent or displayed references even when their wire IDs were taken", async () => {
    const fixture = toolSession();
    const [to] = await list(fixture, beta);
    const sentRequest = sent(
      await fixture.run("peers_send", { to, kind: "request", content: "start" }),
    );
    fixture.inbox.push(
      {
        key: "original",
        from: beta,
        scopeId: "team",
        message: message({ id: original, kind: "request", content: "do it" }),
      },
      {
        key: "quote",
        from: beta,
        scopeId: "team",
        message: message({
          id: "f".repeat(32),
          kind: "reply",
          replyTo: { sender: self, messageId: original },
        }),
      },
      {
        key: "received-same-as-sent",
        from: beta,
        scopeId: "team",
        message: message({ id: sentRequest.messageId, kind: "request" }),
      },
    );
    const [request, quotation, sameAsSent] = taken(await fixture.run("peers_take"));
    expect(request?.id).not.toBe(quotation?.replyTo);
    expect(sameAsSent?.id).not.toBe(sentRequest.id);
    expect(quotation?.replyTo).toMatch(/^m-e{4}/u);
    fixture.session.send.mockClear();
    for (const replyTo of [
      "d".repeat(32),
      "m-not-shown",
      original,
      sentRequest.id,
      quotation?.replyTo,
    ]) {
      expectError(
        await fixture.run("peers_send", { to, ...reply, replyTo }),
        "invalid_input",
        NOT_TAKEN,
      );
      expect(fixture.session.send).not.toHaveBeenCalled();
    }
  });

  test("replies through each taken alias using its original scope and refuses mismatched runtime identities", async () => {
    const fixture = toolSession({ config: config({ scopeIds: ["team", "other"] }) });
    const [to, unrelated] = await list(fixture, beta, other);
    fixture.inbox.push(
      {
        key: "other",
        from: beta,
        scopeId: "other",
        message: message({ id: original, kind: "request" }),
      },
      {
        key: "team",
        from: beta,
        scopeId: "team",
        message: message({ id: original, kind: "request" }),
      },
    );
    const [first, second] = taken(await fixture.run("peers_take"));
    expect([first?.id, second?.id]).toStrictEqual(["m-eeee", "m-eeeeee"]);
    const answer = await fixture.run("peers_send", {
      to,
      ...reply,
      replyTo: first?.id,
      status: "completed",
    });
    expect(fixture.session.send).toHaveBeenCalledExactlyOnceWith(
      beta,
      "other",
      {
        id: sent(answer).messageId,
        kind: "reply",
        format: "markdown",
        content: "x",
        status: "completed",
        replyTo: { sender: beta, messageId: original },
      },
      undefined,
      expect.any(Number),
    );
    const again = await fixture.run("peers_send", { to, ...reply, replyTo: second?.id });
    expect(fixture.session.send).toHaveBeenNthCalledWith(
      2,
      beta,
      "team",
      {
        id: sent(again).messageId,
        kind: "reply",
        format: "markdown",
        content: "x",
        replyTo: { sender: beta, messageId: original },
      },
      undefined,
      expect.any(Number),
    );
    expectError(
      await fixture.run("peers_send", { to, ...reply, replyTo: original }),
      "invalid_input",
      NOT_TAKEN,
    );
    expectError(
      await fixture.run("peers_send", { to: unrelated, ...reply, replyTo: first?.id }),
      "invalid_input",
      "replyTo is a message from a different session; set to to the handle it came from.",
    );
    await expect(list(fixture, restarted)).resolves.toStrictEqual([to]);
    expectError(
      await fixture.run("peers_send", { to, ...reply, content: "late", replyTo: first?.id }),
      "invalid_input",
      "The session that sent that message has restarted, so a reply cannot reach it. Send it a new update instead.",
    );
    expect(fixture.session.send).toHaveBeenCalledTimes(2);
    const uncorrelated = await fixture.run("peers_send", { to, ...update });
    expect(fixture.session.send).toHaveBeenNthCalledWith(
      3,
      restarted,
      "team",
      { id: sent(uncorrelated).messageId, kind: "update", format: "markdown", content: "x" },
      undefined,
      expect.any(Number),
    );
  });

  test.each([
    ["dropped remote scope", beta, ["other"], "unavailable", NO_SCOPE],
    ["dropped local scope", local, ["other"], "unavailable", NO_SCOPE],
    ["local discover without push", local, ["team"], "forbidden", LOCAL_DENIAL],
  ] as const)("does not write for %s", async (_case, identity, joined, code, note) => {
    const fixture = memoryAdapterSession({
      config: config({
        scopeIds: ["team", "other"],
        policies: [{ machineId: "alpha", scopeId: "team", permissions: ["discover"] }],
      }),
    });
    await fixture.register(["team"]);
    const roster = [{ peer: identity, label: "Builder", scopeIds: ["team"] }];
    fixture.responder.request = async (request) =>
      result("discover", request.rid, { tag: "ok", value: { peers: roster, watching: false } });
    const [row] = listed(await fixture.run("peers_list"));
    assert(row);
    const { handle } = row;
    await fixture.register([...joined]);
    const before = fixture.requests.items.length;
    const output = await fixture.run("peers_send", { to: handle, ...update });
    const { messageId } = sent(output);
    expectSent(output, {
      to: handle,
      toLabel: "Builder",
      messageId,
      outcome: { tag: "not_admitted", code, messageId },
      note,
    });
    expect(output.isError).toBe(true);
    expect(fixture.requests.items).toHaveLength(before);
  });

  test("reports the first gateway unavailable refusal as not delivered without retrying", async () => {
    testClock();
    const fixture = memoryAdapterSession();
    await fixture.register(["team"]);
    fixture.responder.request = async ({ rid }) =>
      result("discover", rid, {
        tag: "ok",
        value: { peers: [{ peer: beta, label: "Builder", scopeIds: ["team"] }], watching: false },
      });
    const [row] = listed(await fixture.run("peers_list"));
    assert(row);
    const before = fixture.requests.items.length;
    fixture.responder.request = async (request) => {
      assert(request.op === "send");
      return result("send", request.rid, {
        tag: "not_admitted",
        code: "unavailable",
        messageId: request.message.id,
      });
    };

    const output = await fixture.run("peers_send", {
      to: row.handle,
      kind: "update",
      content: "gateway refusal",
    });
    const requests = fixture.requests.items.slice(before);
    const [attempt] = requests;
    assert(attempt?.op === "send");
    const messageId = attempt.message.id;
    expect(messageId).toMatch(/^[0-9a-f]{32}$/u);
    expect(attempt.rid).toMatch(/^[0-9a-f]{32}$/u);
    expect(requests).toStrictEqual([
      {
        v: 2,
        op: "send",
        rid: attempt.rid,
        scopeId: "team",
        budgetMs: 15_000,
        to: { machineId: "beta", sessionId: "them", runtimeNonce: "b".repeat(32) },
        message: { id: messageId, kind: "update", format: "markdown", content: "gateway refusal" },
      },
    ]);
    const alias = `m-${messageId.slice(0, 4)}`;
    expect(output).toStrictEqual({
      isError: true,
      content: [{ type: "text", text: `${NO_SCOPE}\nid ${alias}` }],
      details: {
        value: {
          to: row.handle,
          toLabel: "Builder",
          id: alias,
          messageId,
          outcome: { tag: "not_admitted", code: "unavailable", messageId },
          note: NO_SCOPE,
        },
      },
    });
  });

  test.each([
    [
      "new laptop request",
      "laptop",
      "request",
      undefined,
      "Not delivered. laptop refused it: the tailnet policy does not grant this machine `push` on laptop in scope team, so at most a reply to a message that session sent you can go through. Do not retry; tell the user, who can add `push` to the grant or pass the message on.",
    ],
    [
      "quoted beta request",
      "beta",
      "request",
      "m-eeee",
      "Not delivered. beta refused it: the tailnet policy does not grant this machine `push` on beta in scope team, so at most a reply to a message that session sent you can go through. Do not retry; tell the user, who can add `push` to the grant or pass the message on.",
    ],
    [
      "beta reply",
      "beta",
      "reply",
      "m-eeee",
      "Not delivered. beta refused it: the tailnet policy does not grant this machine `push` on beta in scope team, and either does not grant `reply` or the message it answers has no open reply window. The destination's reply window starts at the original send (2 hours by default). It allows one reply and up to 8 updates. Restarting the destination's gateway forgets open windows. Do not retry; tell the user.",
    ],
    [
      "laptop correlated update",
      "laptop",
      "update",
      "m-eeee",
      "Not delivered. laptop refused it: the tailnet policy does not grant this machine `push` on laptop in scope team, and either does not grant `reply` or the message it answers has no open reply window. The destination's reply window starts at the original send (2 hours by default). It allows one reply and up to 8 updates. Restarting the destination's gateway forgets open windows. Do not retry; tell the user.",
    ],
    ["local request", "alpha", "request", undefined, LOCAL_DENIAL],
    ["local reply", "alpha", "reply", "m-eeee", LOCAL_DENIAL],
  ] as const)(
    "reports the exact refusal for a %s independently of a prior unknown outcome",
    async (_case, machineId, kind, replyTo, note) => {
      const fixture = toolSession({
        config: config({
          policies: [{ machineId: "alpha", scopeId: "team", permissions: ["discover"] }],
        }),
      });
      const identity = remotePeer({ machineId });
      const [to] = await list(fixture, identity);
      assert(to !== undefined);
      fixture.inbox.push({
        key: "taken",
        from: identity,
        scopeId: "team",
        message: message({ id: original }),
      });
      expect(taken(await fixture.run("peers_take"))[0]?.id).toBe("m-eeee");
      fixture.session.send.mockImplementationOnce(async (_peer, _scope, { id }) => ({
        tag: "unknown",
        messageId: id,
        code: "unavailable",
      }));
      const uncertain = await fixture.run("peers_send", { to, ...update });
      const uncertainId = sent(uncertain).messageId;
      expectSent(uncertain, {
        to,
        toLabel: "Builder",
        messageId: uncertainId,
        outcome: { tag: "unknown", messageId: uncertainId, code: "unavailable" },
        note: UNKNOWN,
      });
      expect(fixture.session.send).toHaveBeenCalledOnce();
      fixture.session.send.mockImplementationOnce(async (_peer, _scope, { id }) => ({
        tag: "not_admitted",
        messageId: id,
        code: "forbidden",
      }));
      const refused = await fixture.run("peers_send", { to, kind, content: "x", replyTo });
      const { messageId } = sent(refused);
      expect(messageId).not.toBe(uncertainId);
      expectSent(refused, {
        to,
        toLabel: "Builder",
        messageId,
        outcome: { tag: "not_admitted", messageId, code: "forbidden" },
        note,
      });
      expect(refused.isError).toBe(true);
      expect(fixture.session.send).toHaveBeenCalledTimes(2);
    },
  );
});
