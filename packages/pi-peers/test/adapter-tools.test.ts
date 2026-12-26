import assert from "node:assert/strict";
import type { Types } from "effect";
import { describe, expect, test } from "vitest";
import { MessageAliases } from "../adapter/aliases.js";
import type { Configuration } from "../adapter/config.js";
import { Handles, sessionHandle } from "../adapter/handles.js";
import type { Waited } from "../adapter/session.js";
import { registerTools } from "../adapter/tools.js";
import type { ToolArguments, ToolResult, ToolSession } from "../adapter/tools.js";
import { scopedMessageKey } from "../protocol/identity.js";
import type { Message, PeerRef } from "../protocol/schema.js";
import { toolRecorder } from "./adapter-tool-fixture.js";

const self = { machineId: "alpha", sessionId: "me", runtimeNonce: "a".repeat(32) };
const beta = { machineId: "beta", sessionId: "them", runtimeNonce: "b".repeat(32) };
const restarted = { ...beta, runtimeNonce: "c".repeat(32) };
const neighbour = { machineId: "alpha", sessionId: "next", runtimeNonce: "d".repeat(32) };

type Incoming = { from: PeerRef; to: PeerRef; scopeId: string; message: Message };

type Sent = { to: PeerRef; scopeId: string; message: Message };

function fixtureConfig(maxWaitSeconds: number | undefined): Configuration {
  const config: Types.Mutable<Configuration> = {
    machineId: "alpha",
    socketPath: "/tmp/pi-peers-test.sock",
    label: "Pi",
    scopeIds: ["team"],
    policies: [
      { machineId: "alpha", scopeId: "team", permissions: ["discover"] },
      { machineId: "beta", scopeId: "team", permissions: ["discover", "push"] },
    ],
  };

  if (maxWaitSeconds !== undefined) {
    config.maxWaitSeconds = maxWaitSeconds;
  }

  return config;
}

function fixture(initial: Array<{ peer: typeof beta; label: string }>, maxWaitSeconds?: number) {
  let roster = initial.map((entry) => ({ ...entry, scopeIds: ["team"] }));
  let scopes = new Set(["team"]);
  const waits: Array<number> = [];
  let waited: Waited = "timed_out";
  const outcomes: Array<"unknown" | "forbidden" | "unavailable"> = [];
  const sent: Array<Sent> = [];
  const inbox: Array<Incoming> = [];
  const down = new Set<string>();
  let connected = true;
  let discoverCalls = 0;
  let discoverError: Error | undefined;

  const session: ToolSession = {
    peer: self,
    config: fixtureConfig(maxWaitSeconds),
    waitForMessage: async (seconds: number) => {
      waits.push(seconds);

      return waited;
    },
    handles: new Handles(),
    aliases: new MessageAliases(),
    client: {
      isClosed: () => false,
      recoverForTool: async () => undefined,
      effectiveScopes: () => scopes,
      linkDown: (machineId: string) => down.has(machineId),
      status: () => ({ connected }),
      discover: async () => {
        discoverCalls += 1;

        if (discoverError !== undefined) {
          throw discoverError;
        }

        return {
          v: 2,
          op: "result",
          rid: "0".repeat(32),
          forOp: "discover",
          outcome: { tag: "ok", value: { peers: roster, watching: false } },
        };
      },
    },
    send: async (to, scopeId, message) => {
      sent.push({ to, scopeId, message });
      const tag = outcomes.shift() ?? "admitted";

      if (tag === "forbidden" || tag === "unavailable") {
        return { tag: "not_admitted", messageId: message.id, code: tag };
      }

      return tag === "admitted"
        ? { tag, messageId: message.id, correlation: "none", durable: false }
        : { tag, messageId: message.id, code: "unavailable" };
    },
    take: () => {
      const messages = inbox.splice(0).map((delivery) => {
        const { from, to, scopeId, message } = delivery;
        const key = scopedMessageKey(from, to, scopeId, message.id);
        return { ...delivery, key };
      });

      return { messages };
    },
  };

  const tools = toolRecorder();
  registerTools(tools, () => session);
  const call = async (name: string, args: ToolArguments = {}) => tools.run(name, args);

  return {
    call,
    sent,
    inbox,
    waits,
    outcomes,
    setLinkDown: (machineId: string, isDown: boolean) => {
      if (isDown) {
        down.add(machineId);
      } else {
        down.delete(machineId);
      }
    },
    setScopes: (next: Array<string>) => {
      scopes = new Set(next);
    },
    setWaited: (next: Waited) => {
      waited = next;
    },
    setRoster: (next: Array<{ peer: typeof beta; label: string }>) => {
      roster = next.map((entry) => ({ ...entry, scopeIds: ["team"] }));
    },
    setConnected: (next: boolean) => {
      connected = next;
    },
    setDiscoverError: (next: Error | undefined) => {
      discoverError = next;
    },
    discoverCalls: () => discoverCalls,
  };
}

async function listedFixture() {
  const fx = fixture([{ peer: beta, label: "Beta" }]);
  await fx.call("peers_list");

  return fx;
}

function textOf(result: ToolResult): string {
  return result.content[0]?.text ?? "";
}

async function takeFirst(fx: ReturnType<typeof fixture>) {
  const {
    details: { value },
  } = await fx.call("peers_take");
  if (!("messages" in value) || value.messages[0] === undefined) {
    throw new Error("Expected a taken message");
  }
  return value.messages[0];
}

const question = {
  from: beta,
  to: self,
  scopeId: "team",
  message: { id: "e".repeat(32), kind: "request", content: "do it", format: "text" },
} as const;

function expectReplyRefusal(result: ToolResult) {
  const note = "replyTo does not match a message you took; use the id shown by peers_take.";
  expect(result).toMatchObject({
    isError: true,
    content: [{ text: note }],
    details: { value: { tag: "error", code: "invalid_input", note } },
  });
}

const handle = sessionHandle("beta", "them");
const mine = sessionHandle("alpha", "me");
const local = sessionHandle("alpha", "next");

function readable(name: string, short: string): string {
  return `${name}-${short.slice(2)}`;
}

describe("peers_list", () => {
  test("self is decided by PeerRef, never by a label that claims it", async () => {
    const fx = fixture([
      { peer: self, label: "Pi · repo" },
      { peer: beta, label: "Pi (you)" },
    ]);

    const result = await fx.call("peers_list");
    expect(result.structuredContent).toStrictEqual({
      ok: true,
      peers: [
        {
          handle: readable("pi", mine),
          machine: "alpha",
          label: "Pi · repo",
          self: true,
          restarted: false,
        },
        {
          handle: readable("pi-you", handle),
          machine: "beta",
          label: "Pi (you)",
          self: false,
          restarted: false,
        },
      ],
    });
    expect(result.content[0]?.text).toBe(
      `${readable("pi", mine)} (you) · alpha · Pi · repo\n${readable("pi-you", handle)} · beta · Pi (you)`,
    );
  });
  test("a restarted session is marked in prose and structured output", async () => {
    const fx = fixture([{ peer: beta, label: "Pi" }]);
    await fx.call("peers_list");
    fx.setRoster([{ peer: restarted, label: "Pi" }]);
    const result = await fx.call("peers_list");
    expect(result.structuredContent).toMatchObject({
      peers: [{ handle: readable("pi", handle), restarted: true }],
    });
    expect(result.content[0]?.text).toBe(
      `${readable("pi", handle)} (restarted: unread inbox and receipts reset) · beta · Pi`,
    );
  });
  test("a peer behind a down link is marked, and the mark clears when the link is up", async () => {
    const fx = fixture([
      { peer: self, label: "Me" },
      { peer: beta, label: "Pi" },
    ]);

    fx.setLinkDown("beta", true);
    fx.setLinkDown("alpha", true);
    const down = await fx.call("peers_list");
    expect(down.content[0]?.text).toBe(
      `${readable("me", mine)} (you) · alpha · Me\n${readable("pi", handle)} (link down) · beta · Pi`,
    );
    fx.setLinkDown("beta", false);
    const up = await fx.call("peers_list");
    expect(up.content[0]?.text).toBe(
      `${readable("me", mine)} (you) · alpha · Me\n${readable("pi", handle)} · beta · Pi`,
    );
  });
  test("self, local and remote entries show their machine before the label", async () => {
    const fx = fixture([
      { peer: self, label: "Me" },
      { peer: neighbour, label: "dev-01 reviewer" },
      { peer: beta, label: "api" },
    ]);

    fx.setLinkDown("beta", true);
    const result = await fx.call("peers_list");
    expect(result.content[0]?.text).toBe(
      [
        `${readable("me", mine)} (you) · alpha · Me`,
        `${readable("dev-01-reviewer", local)} · alpha · dev-01 reviewer`,
        `${readable("api", handle)} (link down) · beta · api`,
      ].join("\n"),
    );
    expect(result.structuredContent).toMatchObject({
      peers: [{ machine: "alpha" }, { machine: "alpha" }, { machine: "beta" }],
    });
  });
  test("sessions in one long worktree keep the names that tell them apart", async () => {
    const worktree = "very-long-project-worktree-names";
    const fx = fixture([
      { peer: beta, label: `${worktree} · Review` },
      { peer: neighbour, label: `${worktree} · Implement` },
    ]);
    const lines = textOf(await fx.call("peers_list")).split("\n");
    expect(lines[0]).toMatch(/ · Review$/u);
    expect(lines[1]).toMatch(/ · Implement$/u);
  });
  test("an empty listing says so", async () => {
    const empty = await fixture([]).call("peers_list");
    expect(textOf(empty)).toBe("No other sessions are listed.");
  });
});

describe("peers_send", () => {
  test("binds the exact runtime last listed for the handle, with the listed scope", async () => {
    const fx = fixture([{ peer: beta, label: "Pi" }]);
    await fx.call("peers_list");
    fx.setRoster([{ peer: restarted, label: "Pi" }]);
    const result = await fx.call("peers_send", { to: handle, kind: "update", content: "hi" });
    expect(fx.sent[0]).toMatchObject({
      to: beta,
      scopeId: "team",
      message: { format: "markdown" },
    });
    expect(result.content[0]?.text).toMatch(
      new RegExp(
        String.raw`^Delivered to their inbox; not yet read, accepted or done\.\nid m-[0-9a-f]{4}$`,
        "u",
      ),
    );
    await fx.call("peers_list");
    await fx.call("peers_send", { to: handle, kind: "update", content: "again" });
    expect(fx.sent[1]?.to).toStrictEqual(restarted);
  });
  test("reaches a session by its readable or short handle, never by another session's name", async () => {
    const fx = fixture([
      { peer: neighbour, label: "fix-auth · Pi" },
      { peer: beta, label: "feat/Model routing · Pi" },
    ]);
    await fx.call("peers_list");

    for (const to of [readable("feat-model-routing", handle), handle]) {
      const result = await fx.call("peers_send", { to, kind: "update", content: "hi" });
      expect(result.details.value).toMatchObject({ to, toLabel: "feat/Model routing · Pi" });
    }

    expect(fx.sent.map((frame) => frame.to)).toStrictEqual([beta, beta]);

    const mixed = await fx.call("peers_send", {
      to: readable("fix-auth", handle),
      kind: "update",
      content: "hi",
    });

    expect(mixed).toMatchObject({
      isError: true,
      content: [{ text: "Unknown handle; call peers_list." }],
    });
    expect(fx.sent).toHaveLength(2);
  });
  test("an issued handle still works after its session restarts under another name", async () => {
    const fx = fixture([{ peer: beta, label: "fix-auth · Pi" }]);
    const to = readable("fix-auth", handle);
    await fx.call("peers_list");
    fx.setRoster([{ peer: restarted, label: "fix-login · Pi" }]);
    const relisted = await fx.call("peers_list");

    expect(relisted.structuredContent).toMatchObject({
      peers: [{ handle: to, label: "fix-login · Pi", restarted: true }],
    });

    await fx.call("peers_send", { to, kind: "update", content: "hi" });
    expect(fx.sent.map((frame) => frame.to)).toStrictEqual([restarted]);
  });
  test("reports an unavailable scope bound to a listed handle", async () => {
    const fx = await refusedFixture();
    fx.setScopes(["other"]);
    fx.outcomes.push("unavailable");
    const result = await fx.send({ to: handle, kind: "update" });
    const { value } = result.details;
    assert.ok("outcome" in value);
    expect(result.isError).toBe(true);
    expect(value.outcome).toMatchObject({ tag: "not_admitted", code: "unavailable" });
    expect(textOf(result)).toBe(
      `Not delivered. Peers is not connected, or that scope is not available to this session. Ask the user to run \`/peers status\`.\nid ${value.id}`,
    );
    expect(textOf(result)).toMatch(/\nid m-[0-9a-f]{4}$/u);
  });
  test("an unknown handle is an error that points at peers_list", async () => {
    const result = await fixture([]).call("peers_send", {
      to: "s-ffff",
      kind: "update",
      content: "x",
    });

    expect(result).toMatchObject({
      isError: true,
      content: [{ text: "Unknown handle; call peers_list." }],
    });
  });
  test("a reply without replyTo points to the id shown by peers_take", async () => {
    const fx = await listedFixture();
    const result = await fx.call("peers_send", { to: handle, content: "x", kind: "reply" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "A reply needs replyTo: the id shown by peers_take for the message you are answering.",
    );
    expect(fx.sent).toHaveLength(0);
  });
  test("a request cannot carry a status", async () => {
    const fx = await listedFixture();
    const result = await fx.call("peers_send", {
      to: handle,
      content: "x",
      kind: "request",
      status: "completed",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("A request cannot carry a status");
    expect(fx.sent).toHaveLength(0);
  });
  test("the content size limit is enforced in code", async () => {
    const fx = await listedFixture();

    const large = await fx.call("peers_send", {
      to: handle,
      kind: "update",
      content: "é".repeat(12_289),
    });

    expect(large).toMatchObject({
      isError: true,
      details: { value: { code: "delivery_too_large" } },
    });

    expect(fx.sent).toHaveLength(0);
  });
  test.each([
    ["scope", "team"],
    ["retryOf", "m-1234"],
  ])("a %s argument is refused by the send schema", async (name, value) => {
    const fx = await listedFixture();
    const result = await fx.call("peers_send", {
      to: handle,
      kind: "update",
      content: "x",
      [name]: value,
    });

    expect(result).toMatchObject({
      isError: true,
      details: {
        value: {
          tag: "error",
          code: "invalid_input",
          note: "The arguments were rejected before anything was sent. Check them.",
        },
      },
    });
    expect(fx.sent).toHaveLength(0);
  });
  test.each([
    { label: "an unknown raw ID", replyTo: "d".repeat(32) },
    { label: "an unknown string", replyTo: "m-not-shown" },
    { label: "a taken message's raw ID", replyTo: question.message.id },
  ])("replyTo refuses $label without sending", async ({ label: _label, ...reference }) => {
    const fx = await listedFixture();
    fx.inbox.push(question);
    await takeFirst(fx);
    const result = await fx.call("peers_send", {
      to: handle,
      kind: "reply",
      content: "x",
      ...reference,
    });
    expectReplyRefusal(result);
    expect(fx.sent).toHaveLength(0);
  });

  test("replyTo uses the taken alias and refuses a restarted sender", async () => {
    const fx = await listedFixture();
    fx.inbox.push(question);
    const original = await takeFirst(fx);
    await fx.call("peers_send", {
      to: handle,
      kind: "reply",
      content: "done",
      replyTo: original.id,
    });
    const [sent] = fx.sent;
    expect(sent?.to).toStrictEqual(beta);
    expect(sent?.scopeId).toBe(question.scopeId);
    expect(sent?.message.replyTo).toStrictEqual({ sender: beta, messageId: question.message.id });
    fx.setRoster([{ peer: restarted, label: "Pi" }]);
    await fx.call("peers_list");

    const stale = await fx.call("peers_send", {
      to: handle,
      kind: "reply",
      content: "late",
      replyTo: original.id,
    });

    expect(stale.isError).toBe(true);
    expect(stale.content[0]?.text).toBe(
      "The session that sent that message has restarted, so a reply cannot reach it. Send it a new update instead.",
    );
    expect(fx.sent).toHaveLength(1);
  });

  test("an unknown send still shows its alias", async () => {
    const fx = await listedFixture();
    fx.outcomes.push("unknown");
    const result = await fx.call("peers_send", { to: handle, kind: "update", content: "hello" });
    const { value } = result.details;
    assert.ok("outcome" in value);
    expect(value.outcome.tag).toBe("unknown");
    expect(value.id).toMatch(/^m-[0-9a-f]{4}$/u);
    expect(textOf(result)).toBe(`${value.note}\nid ${value.id}`);
    expect(fx.sent).toHaveLength(1);
  });

  test("replyTo refuses an alias shown for a sent message", async () => {
    const fx = await listedFixture();
    const {
      details: { value },
    } = await fx.call("peers_send", {
      to: handle,
      kind: "request",
      content: "sent request",
    });
    assert.ok("outcome" in value);
    fx.inbox.push({ ...question, message: { ...question.message, id: value.messageId } });
    const taken = await takeFirst(fx);
    expect(taken.id).not.toBe(value.id);
    const result = await fx.call("peers_send", {
      to: handle,
      kind: "reply",
      content: "x",
      replyTo: value.id,
    });
    expectReplyRefusal(result);
    expect(fx.sent).toHaveLength(1);
  });

  test("replyTo refuses the reply to alias displayed on a taken message", async () => {
    const fx = await listedFixture();
    fx.inbox.push(question);
    const taken = await takeFirst(fx);
    fx.inbox.push({
      ...question,
      message: {
        ...question.message,
        id: "f".repeat(32),
        kind: "reply",
        replyTo: { sender: self, messageId: question.message.id },
      },
    });
    const { replyTo } = await takeFirst(fx);
    expect(replyTo).toMatch(/^m-/u);
    expect(replyTo).not.toBe(taken.id);
    const result = await fx.call("peers_send", {
      to: handle,
      kind: "reply",
      content: "x",
      replyTo,
    });
    expectReplyRefusal(result);
    expect(fx.sent).toHaveLength(0);
  });
});

async function refusedFixture() {
  const fx = fixture([
    { peer: beta, label: "Pi" },
    { peer: neighbour, label: "Next" },
  ]);

  await fx.call("peers_list");
  fx.inbox.push(question);
  const { id } = await takeFirst(fx);

  return {
    ...fx,
    send: async ({ quotes, ...args }: ToolArguments & { quotes?: boolean }) => {
      const params = { content: "x", ...args };
      if (quotes === true) {
        Object.assign(params, { replyTo: id });
      }
      return fx.call("peers_send", params);
    },
  };
}

describe("a forbidden peers_send says which rule refused it", () => {
  test.each([
    [
      "a new message to another machine",
      { to: handle, kind: "request" },
      /^Not delivered\. beta refused it: the tailnet policy does not grant this machine `push` on beta in scope team, so at most a reply /u,
    ],
    [
      "a request that quotes a message is still a new message",
      { to: handle, kind: "request", quotes: true },
      /^Not delivered\. beta refused it: the tailnet policy does not grant this machine `push` on beta in scope team, so at most a reply /u,
    ],
    [
      "a reply to another machine",
      { to: handle, kind: "reply", quotes: true },
      /^Not delivered\. beta refused it: the tailnet policy does not grant this machine `push` on beta in scope team, and either does not grant `reply` or /u,
    ],
    [
      "an update that answers a message from another machine",
      { to: handle, kind: "update", quotes: true },
      /^Not delivered\. beta refused it: the tailnet policy does not grant this machine `push` on beta in scope team, and either does not grant `reply` or /u,
    ],
    [
      "a message to a session on this machine",
      { to: local, kind: "update" },
      /^Not delivered\. This machine's peers configuration does not grant `push` in scope team\. /u,
    ],
  ])("%s", async (_name, args, note) => {
    const fx = await refusedFixture();
    fx.outcomes.push("forbidden");
    const result = await fx.send(args);
    expect(result).toMatchObject({
      isError: true,
      details: { value: { outcome: { tag: "not_admitted", code: "forbidden" } } },
    });
    expect(textOf(result)).toMatch(note);
    expect(textOf(result)).toMatch(/\nid m-[0-9a-f]{4}$/u);
    expect(textOf(result)).not.toContain("The peers configuration does not allow this");
  });
  test("a refused request names the grant after a different send ended unknown", async () => {
    const fx = await refusedFixture();
    const args = { to: handle, kind: "request" };
    fx.outcomes.push("unknown", "forbidden");
    await fx.call("peers_send", { ...args, content: "x" });
    const refused = await fx.call("peers_send", { ...args, content: "another request" });
    expect(textOf(refused)).toMatch(
      /^Not delivered\. beta refused it: .* `push` on beta in scope team/u,
    );
  });
});

describe("peers_take", () => {
  test("prose has a header per message and assigns handles to unlisted senders", async () => {
    const fx = fixture([]);
    const empty = await fx.call("peers_take");
    expect(empty.content[0]?.text).toBe("No messages.");
    fx.inbox.push(
      {
        from: beta,
        to: self,
        scopeId: "team",
        message: { id: "1".repeat(32), kind: "request", content: "first", format: "text" },
      },
      {
        from: beta,
        to: self,
        scopeId: "team",
        message: {
          id: "2".repeat(32),
          kind: "reply",
          content: "second",
          format: "text",
          status: "completed",
          replyTo: { sender: self, messageId: "3".repeat(32) },
        },
      },
    );
    const result = await fx.call("peers_take");
    expect(result.content[0]?.text).toBe(
      [
        `from ${handle} on machine beta (remote) · request · id m-1111`,
        "first",
        "",
        `from ${handle} on machine beta (remote) · reply · id m-2222 · reply to m-3333 · status completed`,
        "second",
      ].join("\n"),
    );
    const sent = await fx.call("peers_send", { to: handle, kind: "update", content: "ok" });
    expect(sent.isError).toBeUndefined();
    expect(fx.sent[0]?.to).toStrictEqual(beta);
  });
  test("resolves unknown sender labels via discover, caches them, and passes toLabel on replies", async () => {
    const fx = fixture([
      { peer: neighbour, label: "feat-model-routing" },
      { peer: beta, label: "fix-auth" },
    ]);

    fx.inbox.push(
      {
        from: neighbour,
        to: self,
        scopeId: "team",
        message: { id: "1".repeat(32), kind: "request", content: "local check", format: "text" },
      },
      {
        from: beta,
        to: self,
        scopeId: "team",
        message: { id: "2".repeat(32), kind: "update", content: "remote check", format: "text" },
      },
    );

    const first = await fx.call("peers_take");
    expect(fx.discoverCalls()).toBe(1);
    expect(first.content[0]?.text).toBe(
      [
        `from ${readable("feat-model-routing", local)} · label: feat-model-routing · request · id m-1111`,
        "local check",
        "",
        `from ${readable("fix-auth", handle)} on machine beta (remote) · label: fix-auth · update · id m-2222`,
        "remote check",
      ].join("\n"),
    );
    expect(first.details.value).toMatchObject({
      messages: [{ fromLabel: "feat-model-routing" }, { fromLabel: "fix-auth" }],
    });

    fx.inbox.push({
      from: neighbour,
      to: self,
      scopeId: "team",
      message: { id: "3".repeat(32), kind: "update", content: "cached", format: "text" },
    });
    const second = await fx.call("peers_take");
    expect(fx.discoverCalls()).toBe(1);
    expect(second.content[0]?.text).toBe(
      `from ${readable("feat-model-routing", local)} · label: feat-model-routing · update · id m-3333\ncached`,
    );

    const reply = await fx.call("peers_send", { to: handle, kind: "update", content: "ack" });
    expect(reply.details.value).toMatchObject({ to: handle, toLabel: "fix-auth" });
  });
  test("skips label lookup when disconnected and still returns messages if discover fails", async () => {
    const fx = fixture([{ peer: neighbour, label: "feat-model-routing" }]);
    fx.setConnected(false);
    fx.inbox.push({
      from: neighbour,
      to: self,
      scopeId: "team",
      message: { id: "1".repeat(32), kind: "update", content: "offline", format: "text" },
    });
    const offline = await fx.call("peers_take");
    expect(fx.discoverCalls()).toBe(0);
    expect(offline.content[0]?.text).toBe(`from ${local} · update · id m-1111\noffline`);

    fx.setConnected(true);
    fx.setDiscoverError(new Error("gateway failed"));
    fx.inbox.push({
      from: neighbour,
      to: self,
      scopeId: "team",
      message: { id: "2".repeat(32), kind: "update", content: "still returned", format: "text" },
    });
    const degraded = await fx.call("peers_take");
    expect(fx.discoverCalls()).toBe(1);
    expect(degraded.isError).toBeUndefined();
    expect(degraded.content[0]?.text).toBe(`from ${local} · update · id m-2222\nstill returned`);
  });
});

describe("peers_take waitSeconds", () => {
  test("waits only when asked, capped by maxWaitSeconds, and says how long it waited", async () => {
    const fx = fixture([], 60);
    await expect(fx.call("peers_take")).resolves.toMatchObject({
      content: [{ text: "No messages." }],
    });
    expect(fx.waits).toStrictEqual([]);
    const result = await fx.call("peers_take", { waitSeconds: 300 });
    expect(fx.waits).toStrictEqual([60]);
    expect(textOf(result)).toBe("No messages arrived within 60 seconds.");
    expect(result.isError).toBeUndefined();
  });
  test.each([
    ["busy", "overloaded", /already waiting/u],
    ["disconnected", "unavailable", /no message can arrive/u],
    ["cancelled", "cancelled", /cancelled/u],
  ] as const)("a %s wait is an error with its own note", async (waited, code, note) => {
    const fx = fixture([]);
    fx.setWaited(waited);
    const result = await fx.call("peers_take", { waitSeconds: 30 });
    expect(result.isError).toBe(true);
    expect(result.details.value).toMatchObject({ code });
    expect(textOf(result)).toMatch(note);
  });
  test("a wait that ends with a message returns it", async () => {
    const fx = fixture([]);
    fx.setWaited("message");
    fx.inbox.push({
      from: beta,
      to: self,
      scopeId: "team",
      message: { id: "1".repeat(32), kind: "update", content: "done", format: "text" },
    });
    const result = await fx.call("peers_take", { waitSeconds: 30 });
    expect(textOf(result)).toBe(
      `from ${handle} on machine beta (remote) · update · id m-1111\ndone`,
    );
  });
});
