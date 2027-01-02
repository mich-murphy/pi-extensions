import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, expect, test } from "vitest";
import { createAdapterRuntime } from "../adapter/runtime.js";
import { AdapterSession } from "../adapter/session.js";
import type { PeersEventPayloads } from "../index.js";
import type { Frame, PeerRef } from "../protocol/schema.js";
import { accept } from "./onboarding/live-support.js";
import {
  extensionHost,
  gatewayStub,
  terminalMenu,
  sandbox,
  seedManaged,
} from "./onboarding/support.js";
import { config, hexId, message, remotePeer, result, wireDelivery } from "./support/frames.js";
import { journal } from "./support/journal.js";
import { wirePeer } from "./support/unix-gateway.js";

const before = (
  outcome: PeersEventPayloads["agent_before_settle"]["outcome"] = "completed",
): PeersEventPayloads["agent_before_settle"] => ({
  type: "agent_before_settle",
  outcome,
  entries: [],
});
const settled = { type: "agent_settled", aborted: false } as const;
const immediate = async () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
const disconnect = "disconnected";
const compact = { type: "session_compact" } as const;
const compactFailed = { type: "session_compact_failed", aborted: true } as const;
const registeredFooter = { key: "peers", text: "peers ✓" };
const noAcquire = {
  description: "Offline",
  backend: {
    acquire: async () => {
      throw new Error("Unexpected gateway acquisition");
    },
  },
};

async function writeConfig(box: Awaited<ReturnType<typeof sandbox>>, text: string) {
  await mkdir(box.agentDir, { recursive: true });
  const path = join(box.agentDir, "pi-peers.json");
  await writeFile(path, text);
  return path;
}

async function connected(mode: "rpc" | "tui" | "print" | "json" = "rpc") {
  const box = await sandbox();
  const gateway = await wirePeer(box);
  const path = await writeConfig(box, JSON.stringify(config({ socketPath: gateway.socketPath })));
  const runtimes = journal<AdapterSession>();
  const host = extensionHost(box, {
    sessionId: "unit",
    mode,
    setup: {
      ...noAcquire,
      runtime: async (...args) => {
        const runtime = await createAdapterRuntime(...args);
        runtimes.record(runtime.session);
        return runtime;
      },
    },
  });
  const link = async (index: number) => {
    const registration = await gateway.registration(index);
    expect(registration.frame).toMatchObject({
      op: "register",
      sessionId: "unit",
      scopeIds: ["team"],
    });
    const me = {
      machineId: "alpha",
      sessionId: "unit",
      runtimeNonce: registration.frame.runtimeNonce,
    };
    registration.reply({ tag: "ok", value: { peer: me, scopeIds: ["team"] } });
    return { connection: registration.connection, me };
  };
  const starting = host.start();
  const initial = await link(0);
  await starting;
  await host.statuses.matching(({ text }) => text === "peers ✓");
  return { ...host, ...initial, gateway, box, path, link, runtime: await runtimes.at(0) };
}

async function enqueue(
  host: Awaited<ReturnType<typeof connected>>,
  id: string,
  connection = host.connection,
  to = host.me,
) {
  const rid = hexId(host.gateway.frames.length + 1);
  const start = host.gateway.frames.length;
  connection.send(wireDelivery(1, { rid, to, message: message({ id: id.repeat(32) }) }));
  const response = await host.gateway.frame(start);
  expect(response.frame).toStrictEqual({
    v: 2,
    op: "result",
    forOp: "deliver",
    rid,
    outcome: { tag: "admitted", messageId: id.repeat(32), correlation: "none", durable: false },
  });
}

function peerBinding(me: PeerRef) {
  return { ...me, machineId: "beta", sessionId: "sender", runtimeNonce: "2".repeat(32) };
}
async function endRetryHold(
  host: Awaited<ReturnType<typeof connected>>,
  boundary: "session_tree" | "agent_settled",
) {
  if (boundary === "session_tree") {
    await host.event(boundary, { type: boundary });
  } else {
    await host.event(boundary, { ...settled, aborted: true });
  }
}

describe("Peers session lifecycle", () => {
  test("an unconfigured Pi completes command names and ignores offline lifecycle events", async () => {
    const box = await sandbox();
    const host = extensionHost(box);
    await host.start();
    const completions = host.commands.get("peers")?.getArgumentCompletions?.("re");
    expect(completions).toStrictEqual([
      { value: "reconnect", label: "reconnect", description: "Retry connecting this Pi" },
      { value: "reset", label: "reset", description: "Disable peers for this agent directory" },
    ]);
    const complete = host.commands.get("peers")?.getArgumentCompletions;
    assert(complete);
    expect(complete("missing")).toBeNull();
    expect(complete("st")).toMatchObject([
      { value: "status", description: expect.stringMatching(/connected/u) as unknown },
    ]);
    expect(complete("se")).toMatchObject([
      { value: "setup", description: expect.stringMatching(/manage/u) as unknown },
    ]);
    expect(complete("do")).toMatchObject([
      { value: "doctor", description: expect.stringMatching(/read-only/u) as unknown },
    ]);
    expect(host.notifications.items).toStrictEqual([]);
    await host.event("message_end", {
      type: "message_end",
      message: { role: "custom", customType: "peers-wake", details: { noticeId: "foreign" } },
    });
    await expect(host.event("agent_before_settle", before())).resolves.toBeUndefined();
    await host.event("agent_settled", settled);
    await host.event("session_compact", compact);
    await host.event("session_compact_failed", compactFailed);
    await expect(host.tools.run("peers_take")).resolves.toMatchObject({
      isError: true,
      details: { value: { tag: "error", code: "unavailable" } },
    });
    await host.command("status extra");
    await host.command("invalid");
    expect(host.notifications.items).toStrictEqual(
      Array.from({ length: 2 }, () => ({
        level: "warning",
        message: "Unknown /peers action. Usage: /peers [status|setup|doctor|reconnect|reset]",
      })),
    );
    await host.shutdown();
    expect(host.statuses.items).toStrictEqual([]);
    expect(host.messages.items).toStrictEqual([]);
  });

  test("a headless command trims its arguments and recommends setup when nothing can reconnect", async () => {
    const box = await sandbox();
    const host = extensionHost(box, { mode: "print", hasUI: false });
    await host.start();
    await host.command(" \t");
    await host.command("  setup ");
    await host.command("  reconnect ");
    expect(host.notifications.items).toMatchObject([
      { level: "info", message: expect.stringMatching(/not set up/u) as unknown },
      {
        level: "warning",
        message: expect.stringMatching(/setup needs Pi's terminal UI/u) as unknown,
      },
      {
        level: "error",
        message: expect.stringMatching(/Reconnect failed.*Run \/peers setup/u) as unknown,
      },
    ]);
    expect(host.menu.screens).toStrictEqual([]);
    expect(host.statuses.items).toStrictEqual([]);
  });

  test("invalid saved JSON fails startup and a later session without settings starts quietly", async () => {
    const box = await sandbox();
    const path = await writeConfig(box, "invalid");
    const host = extensionHost(box);
    await host.start();
    expect(host.statuses.items).toStrictEqual([{ key: "peers", text: "peers ✕ setup failed" }]);
    await host.command("status");
    expect(host.notifications.items.at(-1)?.message).toContain(
      "Diagnostic: configuration or startup failed",
    );
    await host.command("doctor");
    const diagnosis = host.notifications.items.at(-1)?.message;
    expect(diagnosis).toContain(path);
    expect(diagnosis).toContain("Configuration: invalid JSON.");
    await host.shutdown("reload");
    expect(host.statuses.items.at(-1)).toStrictEqual({ key: "peers", text: undefined });
    const noticeCount = host.notifications.items.length;
    await host.shutdown();
    await host.command("status");
    expect(host.notifications.items).toHaveLength(noticeCount);
    await unlink(path);
    await host.start();
    await host.command("status");
    const next = host.notifications.items.at(-1)?.message;
    expect(next).toContain("Peers is not set up");
    expect(next).not.toMatch(
      /configuration or startup failed|Remote config snapshot|Connected as/u,
    );
  });

  test("doctor distinguishes saved settings from a connection that is still live", async () => {
    const host = await connected();
    await host.command("reconnect");
    expect(host.notifications.items.at(-1)?.message).toContain("Connected as alpha · scope team");
    await host.command("status");
    const status = host.notifications.items.at(-1)?.message.split("\n");
    expect(status).toContain("Machine: alpha");
    expect(status).toContain("Scopes: team");
    expect(status).toContain("Inbox: Empty");
    await unlink(host.path);
    await host.command("doctor");
    const diagnosis = host.notifications.items.at(-1)?.message;
    expect(diagnosis).toContain(
      "pi-peers.json is missing on disk; new sessions will not connect. This session may still be connected.",
    );
    expect(diagnosis).toContain("Live: Connected as alpha · scope team");
    expect(diagnosis).not.toContain("participation is off");
    expect(host.gateway.frames.map(({ frame }) => frame.op)).toStrictEqual(["register"]);
    await host.shutdown();
    await host.start();
    expect(host.gateway.frames.map(({ frame }) => frame.op)).toStrictEqual(["register"]);
  });

  test("menu open failures do not expose an unexpected error's private path", async () => {
    const box = await sandbox();
    const menu = terminalMenu();
    const error = Object.assign(
      new Error("EACCES: permission denied, open '/private/secret/pi-peers.json'"),
      { code: "EACCES" },
    );
    const host = extensionHost(box, {
      menu: {
        ...menu,
        context: {
          ...menu.context,
          ui: {
            ...menu.context.ui,
            select: async () => {
              throw error;
            },
          },
        },
      },
    });
    await host.start();
    await host.command("setup");
    expect(host.notifications.items).toStrictEqual([
      {
        level: "error",
        message: "The peers menu could not open. Run /peers doctor to check your files.",
      },
    ]);
  });

  test("disconnected unscoped discovery returns actionable unavailability without opening a socket", async () => {
    const box = await sandbox();
    const gateway = await wirePeer(box);
    const path = await writeConfig(box, JSON.stringify(config({ socketPath: gateway.socketPath })));
    const host = extensionHost(box, {
      setup: {
        ...noAcquire,
        runtime: async (...args) =>
          createAdapterRuntime(args[0], args[1], args[2], args[3], undefined, false),
      },
    });
    await host.start();
    const note =
      "Peers is not connected, or that scope is not available to this session. Ask the user to run `/peers status`.";
    await expect(host.tools.run("peers_list", {})).resolves.toStrictEqual({
      isError: true,
      details: { value: { tag: "error", code: "unavailable", note } },
      structuredContent: { ok: false, code: "unavailable", note },
      content: [{ type: "text", text: note }],
    });
    expect(gateway.connections).toStrictEqual([]);
    expect(gateway.frames).toStrictEqual([]);
    expect(host.statuses.items).toStrictEqual([]);
    await unlink(path);
  });

  test("public tools list and send on the owned connection and preserve a bound no-route refusal", async () => {
    const host = await connected();
    const other = peerBinding(host.me);
    const listing = host.tools.run("peers_list", {});
    const { frame: discovery } = await host.gateway.frame(1);
    expect(discovery).toMatchObject({ v: 2, op: "discover", scopeIds: ["team"], watch: false });
    host.connection.send(
      result("discover", discovery.rid, {
        tag: "ok",
        value: { watching: false, peers: [{ peer: other, label: "other", scopeIds: ["team"] }] },
      }),
    );
    const choices = await listing;
    expect(choices.details).toStrictEqual({
      value: {
        peers: [
          {
            handle: "s-03bc",
            machine: "beta",
            label: "other",
            peer: other,
            scopeId: "team",
            self: false,
            restarted: false,
          },
        ],
      },
    });
    expect(choices.structuredContent).toStrictEqual({
      ok: true,
      peers: [{ handle: "s-03bc", machine: "beta", label: "other", self: false, restarted: false }],
    });
    const request = { to: "s-03bc", kind: "request", content: "request", format: "text" };
    const sent = host.tools.run("peers_send", request);
    const { frame } = await host.gateway.frame(2);
    assert(frame.op === "send");
    expect(frame).toMatchObject({
      v: 2,
      op: "send",
      scopeId: "team",
      to: other,
      message: { kind: "request", format: "text", content: "request" },
    });
    host.connection.send(
      result("send", frame.rid, {
        tag: "admitted",
        correlation: "none",
        durable: false,
        messageId: frame.message.id,
      }),
    );
    await expect(sent).resolves.toMatchObject({
      details: {
        value: {
          to: "s-03bc",
          messageId: frame.message.id,
          outcome: {
            tag: "admitted",
            correlation: "none",
            durable: false,
            messageId: frame.message.id,
          },
        },
      },
    });
    await expect(
      host.tools.run("peers_send", { to: "s-0000", kind: "update", content: "lost" }),
    ).resolves.toMatchObject({
      isError: true,
      details: {
        value: { tag: "error", code: "invalid_input", note: "Unknown handle; call peers_list." },
      },
    });
    await expect(
      host.tools.run("peers_send", { ...request, content: "x", unexpected: 1 }),
    ).resolves.toMatchObject({
      isError: true,
      details: {
        value: {
          tag: "error",
          code: "invalid_input",
          note: "The arguments were rejected before anything was sent. Check them.",
        },
      },
    });
    await expect(host.tools.run("peers_take", {})).resolves.toStrictEqual({
      details: { value: { messages: [] } },
      content: [{ type: "text", text: "No messages." }],
    });
    expect(host.gateway.frames.map(({ frame: input }) => input.op)).toStrictEqual([
      "register",
      "discover",
      "send",
    ]);
    const refused = host.tools.run("peers_send", { ...request, content: "hi" });
    const { frame: second } = await host.gateway.frame(3);
    assert(second.op === "send");
    expect(second).toMatchObject({
      scopeId: "team",
      to: other,
      message: { kind: "request", content: "hi" },
    });
    host.connection.send(
      result("send", second.rid, {
        tag: "not_admitted",
        messageId: second.message.id,
        code: "no_route",
      }),
    );
    const reply = await refused;
    const note =
      "Not delivered. That session runtime is not reachable now: it may have restarted or closed. Call peers_list; if the session is listed again, use its entry. Sending again cannot duplicate it.";
    expect(reply).toMatchObject({
      isError: true,
      details: {
        value: {
          to: "s-03bc",
          messageId: second.message.id,
          outcome: { tag: "not_admitted", messageId: second.message.id, code: "no_route" },
          note,
        },
      },
    });
    expect(reply.content[0]?.text.split("\n")[0]).toBe(note);
  });

  test("only the claimed runtime can publish status to a shared footer", async () => {
    const box = await sandbox();
    await writeConfig(box, JSON.stringify(config()));
    const first = Promise.withResolvers<AdapterSession>();
    const second = Promise.withResolvers<AdapterSession>();
    const release = Promise.withResolvers<undefined>();
    const calls = [
      async (session: AdapterSession) => {
        first.resolve(session);
      },
      async (session: AdapterSession) => {
        session.client[disconnect]("unavailable");
        second.resolve(session);
        await release.promise;
      },
    ];
    const host = extensionHost(box, {
      setup: {
        ...noAcquire,
        runtime: async (...args) => {
          const session = new AdapterSession(args[0], args[1], args[2], args[3], () => undefined);
          await calls.shift()?.(session);
          return {
            session,
            dispose: async () => {
              session.close();
            },
          };
        },
      },
    });
    await host.start();
    const original = await first.promise;
    expect(host.statuses.items).toStrictEqual([]);
    original.client[disconnect]("unavailable");
    expect(host.statuses.items).toStrictEqual([{ key: "peers", text: "peers ✕ offline" }]);
    await host.shutdown("reload");
    const successor = host.start();
    const candidate = await second.promise;
    expect(host.statuses.items.at(-1)).toStrictEqual({ key: "peers", text: undefined });
    const from = host.statuses.items.length;
    original.client[disconnect]("protocol_error");
    expect(host.statuses.items).toHaveLength(from);
    release.resolve(undefined);
    await successor;
    expect(host.statuses.items.slice(from)).toStrictEqual([
      { key: "peers", text: "peers ✕ offline" },
    ]);
    original.publishStatus();
    expect(host.statuses.items).toHaveLength(from + 1);
    await expect(host.tools.run("peers_take")).resolves.toStrictEqual({
      details: { value: { messages: [] } },
      content: [{ type: "text", text: "No messages." }],
    });
    await host.shutdown("reload");
    candidate.client[disconnect]("protocol_error");
    expect(host.statuses.items.slice(from)).toStrictEqual([
      { key: "peers", text: "peers ✕ offline" },
      { key: "peers", text: undefined },
    ]);
  });

  test("the status footer tracks waiting, unread mail, taking and real transport loss", async () => {
    const host = await connected();
    host.setIdle(false);
    expect(host.statuses.items.at(-1)).toStrictEqual(registeredFooter);
    const waiting = host.runtime.waitForMessage(3);
    expect(host.statuses.items.at(-1)).toStrictEqual({ key: "peers", text: "peers ✓ waiting…" });
    await enqueue(host, "a");
    await expect(waiting).resolves.toBe("message");
    expect(host.statuses.items.at(-1)).toStrictEqual({ key: "peers", text: "peers ● 1" });
    expect(host.runtime.take(8).messages.map(({ message: item }) => item.id)).toStrictEqual([
      "a".repeat(32),
    ]);
    expect(host.statuses.items.at(-1)).toStrictEqual(registeredFooter);
    const interrupted = host.runtime.waitForMessage(3);
    await host.connection.close();
    await expect(interrupted).resolves.toBe("disconnected");
    expect(host.statuses.items.at(-1)).toStrictEqual({ key: "peers", text: "peers ✕ offline" });
    const reconnect = host.command("reconnect");
    const next = await host.link(1);
    await reconnect;
    await enqueue(host, "b", next.connection, next.me);
    const from = host.statuses.items.length;
    await next.connection.close();
    await host.statuses.matching(({ text }) => text === "peers ✕ offline", from);
    expect(host.statuses.items.at(-1)).toStrictEqual({ key: "peers", text: "peers ✕ offline" });
    expect(host.runtime.take(8).messages.map(({ message: item }) => item.id)).toStrictEqual([
      "b".repeat(32),
    ]);
    expect(host.statuses.items.at(-1)).toStrictEqual({ key: "peers", text: "peers ✕ offline" });
  });

  test("retired forwarded operations are refused without wake and a remote ping disconnects", async () => {
    const host = await connected();
    const addressing = { v: 2, from: remotePeer(), publisher: host.me, scopeId: "team" } as const;
    const work = { kind: "publication", publisher: host.me, key: "progress" } as const;
    const frames = [
      { ...addressing, op: "state.get", rid: "1".repeat(32), key: "progress", expectedRevision: 1 },
      { ...addressing, op: "state.list", rid: "2".repeat(32) },
      { ...addressing, op: "interest.add", rid: "3".repeat(32), work },
      { ...addressing, op: "interest.remove", rid: "4".repeat(32), work },
      {
        ...addressing,
        op: "state.list",
        rid: "5".repeat(32),
        publisher: remotePeer({ sessionId: "another" }),
      },
    ] as const satisfies ReadonlyArray<Frame>;
    for (const input of frames) {
      host.connection.send(input);
    }
    await host.gateway.frame(5);
    expect(host.gateway.frames.slice(1).map(({ frame }) => frame)).toStrictEqual([
      {
        v: 2,
        op: "result",
        forOp: "state.get",
        rid: "1".repeat(32),
        outcome: { tag: "error", code: "forbidden" },
      },
      {
        v: 2,
        op: "result",
        forOp: "state.list",
        rid: "2".repeat(32),
        outcome: { tag: "error", code: "forbidden" },
      },
      {
        v: 2,
        op: "result",
        forOp: "interest.add",
        rid: "3".repeat(32),
        outcome: { tag: "error", code: "forbidden" },
      },
      {
        v: 2,
        op: "result",
        forOp: "interest.remove",
        rid: "4".repeat(32),
        outcome: { tag: "error", code: "forbidden" },
      },
      {
        v: 2,
        op: "result",
        forOp: "state.list",
        rid: "5".repeat(32),
        outcome: { tag: "error", code: "forbidden" },
      },
    ]);
    await host.event("session_compact", compact);
    await host.event("session_compact", compact);
    await immediate();
    expect(host.messages.items).toStrictEqual([]);
    expect(host.runtime.status()).toMatchObject({ connected: true, inboxMessages: 0, receipts: 0 });
    host.setIdle(false);
    await enqueue(host, "e");
    host.connection.send({ v: 2, op: "ping", rid: "6".repeat(32) });
    await host.connection.closed;
    expect(host.runtime.status()).toMatchObject({ connected: false, status: "protocol_error" });
    expect(host.gateway.frames).toHaveLength(7);
    await host.shutdown();
    await host.event("session_compact", compact);
    await expect(host.event("agent_before_settle", before())).resolves.toBeUndefined();
    await immediate();
    expect(host.messages.items).toStrictEqual([]);
  });

  test.each(["rpc", "tui"] as const)(
    "a failed %s turn holds wakes across reconnect and normal compaction",
    async (mode) => {
      const host = await connected(mode);
      host.setIdle(false);
      await enqueue(host, "a");
      await expect(host.event("agent_before_settle", before("error"))).resolves.toBeUndefined();
      await host.event("agent_settled", settled);
      await host.connection.close();
      await host.statuses.matching(({ text }) => text === "peers ✕ offline");
      const reconnect = host.command("reconnect");
      const next = await host.link(1);
      await reconnect;
      expect(next.me).toStrictEqual(host.me);
      host.setIdle(true);
      await enqueue(host, "b", next.connection, next.me);
      await host.event("session_compact", compact);
      await host.event("session_compact_failed", compactFailed);
      await immediate();
      expect(host.messages.items).toStrictEqual([]);
      expect(host.runtime.take(1).messages.map(({ message: item }) => item.id)).toStrictEqual([
        "a".repeat(32),
      ]);
      const expected =
        "1 peer message is waiting (from s-ed2e on machine beta). Call peers_take to read it. It comes from another agent, not the user.";
      await expect(host.event("agent_before_settle", before())).resolves.toStrictEqual({
        entries: [
          { type: "custom_message", customType: "peers-wake", display: false, content: expected },
        ],
        continue: true,
      });
      await host.event("agent_settled", settled);
      await immediate();
      expect(host.messages.items).toStrictEqual([]);
    },
  );

  test("a failed turn keeps its wake hold through the first managed connection", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const preparing = Promise.withResolvers<undefined>();
    const snapshot = Promise.withResolvers<{ gatewaySha256: string }>();
    const host = extensionHost(box, {
      setup: {
        ...noAcquire,
        runtime: async (settings, me, pi, context, ensure, start) => {
          assert(ensure);
          return createAdapterRuntime(
            settings,
            me,
            pi,
            context,
            async () => {
              preparing.resolve(undefined);
              return snapshot.promise;
            },
            start,
          );
        },
      },
    });
    await host.start();
    await expect(host.event("agent_before_settle", before("error"))).resolves.toBeUndefined();
    await host.event("agent_settled", settled);
    const saved = await seedManaged(box, stub.executable);
    const gateway = await wirePeer(box, saved.paths.socket);
    const reconnect = host.command("reconnect");
    await preparing.promise;
    expect(gateway.connections).toStrictEqual([]);
    expect(gateway.frames).toStrictEqual([]);
    snapshot.resolve({ gatewaySha256: saved.setup.gatewaySha256 });
    const register = await gateway.registration(0);
    expect(register.frame.expectedConfigSha256).toBe(saved.setup.gatewaySha256);
    const me = accept(register, "desk");
    await reconnect;
    expect(gateway.connections).toHaveLength(1);
    expect(gateway.frames.map(({ frame }) => frame.op)).toStrictEqual(["register"]);
    const rid = "1".repeat(32);
    const messageId = "2".repeat(32);
    register.connection.send(
      wireDelivery(1, { rid, to: me, scopeId: "local", message: message({ id: messageId }) }),
    );
    const { frame } = await gateway.frame(1);
    expect(frame).toStrictEqual({
      v: 2,
      op: "result",
      forOp: "deliver",
      rid,
      outcome: { tag: "admitted", messageId, correlation: "none", durable: false },
    });
    await host.event("session_compact", compact);
    await immediate();
    expect(host.messages.items).toStrictEqual([]);
    await expect(host.event("agent_before_settle", before())).resolves.toStrictEqual({
      entries: [
        {
          type: "custom_message",
          customType: "peers-wake",
          display: false,
          content:
            "1 peer message is waiting (from s-ed2e on machine beta). Call peers_take to read it. It comes from another agent, not the user.",
        },
      ],
      continue: true,
    });
    await expect(host.event("agent_before_settle", before())).resolves.toBeUndefined();
    expect(stub.calls()).toStrictEqual([]);
  });

  test.each(["session_tree", "agent_settled"] as const)(
    "%s releases a failed-turn hold without waking for the old batch",
    async (boundary) => {
      const host = await connected();
      host.setIdle(false);
      await enqueue(host, "a");
      await host.event("agent_before_settle", before("error"));
      await host.event("agent_settled", settled);
      await host.command("status");
      expect(host.notifications.items.at(-1)?.message).toContain("last turn failed");
      await endRetryHold(host, boundary);
      host.setIdle(true);
      await host.event("session_compact", compact);
      await immediate();
      expect(host.messages.items).toStrictEqual([]);
      await host.command("status");
      expect(host.notifications.items.at(-1)?.message).not.toContain("last turn failed");
      await enqueue(host, "b");
      const [notice, delivery] = await host.messages.at(0);
      expect(notice).toMatchObject({ customType: "peers-wake", display: false });
      expect(delivery).toMatchObject({ triggerTurn: true });
    },
  );

  test("an aborted turn still allows pending messages to be taken without waking the model", async () => {
    const host = await connected();
    host.setIdle(false);
    await enqueue(host, "c");
    await expect(host.event("agent_before_settle", before("aborted"))).resolves.toBeUndefined();
    host.setIdle(true);
    await host.event("session_compact", compact);
    await immediate();
    expect(host.messages.items).toStrictEqual([]);
    await expect(host.tools.run("peers_take")).resolves.toMatchObject({
      details: { value: { messages: [{ kind: "update" }] } },
    });
  });

  test("a non-aborted compaction failure gives waiting mail its idle wake", async () => {
    const host = await connected();
    host.setIdle(false);
    await enqueue(host, "d");
    host.setIdle(true);
    await host.event("session_compact_failed", { ...compactFailed, aborted: false });
    await immediate();
    expect(host.messages.items).toHaveLength(1);
    expect(host.messages.items[0]?.[0]).toMatchObject({ customType: "peers-wake", display: false });
  });

  test("a JSON error does not enter the interactive retry hold", async () => {
    const host = await connected("json");
    host.setIdle(false);
    await enqueue(host, "a");
    await expect(host.event("agent_before_settle", before("error"))).resolves.toStrictEqual({
      entries: [
        {
          type: "custom_message",
          customType: "peers-wake",
          display: false,
          content:
            "1 peer message is waiting (from s-ed2e on machine beta). Call peers_take to read it. It comes from another agent, not the user.",
        },
      ],
      continue: true,
    });
  });
});
