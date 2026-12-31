import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, test, vi } from "vitest";
import { ConnectionFailureError } from "../../adapter/transport.js";
import { extensionHost, sandbox } from "../onboarding/support.js";
import { adapterSession, memoryAdapterSession } from "./adapter-session.js";
import { testClock } from "./clock.js";
import {
  admitted,
  config,
  frameBytes,
  hexId,
  message,
  peer,
  remotePeer,
  result,
  sendFrame,
  wireDelivery,
} from "./frames.js";
import { extensionFixture } from "./host.js";
import { memoryTransport } from "./memory-transport.js";
import { offlinePeersSession } from "./sdk-session.js";
import { toolSession } from "./tool-session.js";
import { wirePeer } from "./unix-gateway.js";

const ID = "00000000000000000000000000000001";

function closeFrame() {
  return { v: 2, op: "close", rid: ID } as const;
}

describe("shared Peers support", () => {
  test("records the extension command and rejects calls to an unknown tool", async () => {
    const box = await sandbox();
    const host = extensionHost(box, { mode: "print" });
    await host.start();
    expect([...host.commands.keys()]).toStrictEqual(["peers"]);
    await host.command("status");
    expect(host.notifications.items[0]?.message).toContain("Peers is not set up");
    await expect(host.tools.run("missing")).rejects.toThrow("Tool not registered: missing");
    await expect(extensionFixture().command("missing", "", host.context)).rejects.toThrow(
      "Command not registered: missing",
    );
  });

  test("lets real tools consume fake input and surfaces discovery failure", async () => {
    const tools = toolSession();
    tools.client.status.mockReturnValue({ connected: false });
    const input = wireDelivery(1, { message: message({ content: "fixture payload" }) });
    tools.inbox.push({ ...input, key: "fixture-1" });
    await expect(tools.run("peers_take")).resolves.toMatchObject({
      details: { value: { messages: [{ messageId: ID, content: "fixture payload" }] } },
    });
    expect(tools.client.discover).not.toHaveBeenCalled();
    tools.client.discover.mockRejectedValueOnce(new ConnectionFailureError("cancelled", false));
    await expect(tools.run("peers_list")).resolves.toMatchObject({
      isError: true,
      structuredContent: { ok: false, code: "cancelled", note: "The request was cancelled." },
    });
  });

  test("registers a session without a socket and records its notices and refusals", async () => {
    const host = memoryAdapterSession();
    host.activity.idle = false;
    await host.register();
    const waiting = host.session.waitForMessage(1);
    expect(host.statuses.items.at(-1)).toBe("peers ✓ waiting…");
    expect(host.deliver(wireDelivery()).outcome).toStrictEqual({
      tag: "admitted",
      messageId: ID,
      correlation: "none",
      durable: false,
    });
    await expect(waiting).resolves.toBe("message");
    expect(host.pumps.items).toHaveLength(1);
    host.session.pumpIdle();
    expect(host.notices.items).toHaveLength(0);
    host.activity.idle = true;
    host.session.pumpIdle();
    expect(host.notices.items[0]?.[0]).toMatchObject({ customType: "peers-wake", display: false });
    host.disconnect();
    expect(host.deliver(wireDelivery(2)).outcome).toStrictEqual({
      tag: "not_admitted",
      messageId: "00000000000000000000000000000002",
      code: "forbidden",
    });
    expect(host.session.take(8).messages.map((delivery) => delivery.message.id)).toStrictEqual([
      ID,
    ]);
  });

  test("holds a framed request pending, separates write completion from its reply and drops cleanly", async () => {
    const clock = testClock();
    const io = memoryTransport();
    const opening = io.open(2000);
    const socket = await io.sockets.at(0);
    socket.accept();
    const connection = await opening;
    socket.blockWrites = true;
    const response = connection.request(closeFrame(), 1050);
    const settled = vi.fn<() => void>();
    void response.then(settled, settled);
    const written = await socket.writes.at(0);
    expect(written.frame).toStrictEqual({ v: 2, op: "close", rid: ID });
    socket.complete(0);
    await clock.advance(49);
    const bytes = frameBytes(result("close", ID, { tag: "ok", value: {} }));
    socket.feed(bytes.subarray(0, 2));
    expect(settled).not.toHaveBeenCalled();
    expect(connection.pendingCount()).toBe(1);
    socket.feed(bytes.subarray(2));
    await expect(response).resolves.toStrictEqual({
      v: 2,
      op: "result",
      forOp: "close",
      rid: ID,
      outcome: { tag: "ok", value: {} },
    });
    const lost = connection.request(sendFrame(), 2000);
    socket.endReadable();
    await expect(lost).rejects.toMatchObject({ code: "unavailable", possible: true });
    expect(io.disconnected.items).toStrictEqual(["unavailable"]);
    expect(clock.timerCount()).toBe(0);
  });

  test("separates elapsed monotonic time from firing an injected backoff", async () => {
    const clock = testClock();
    const reached = vi.fn<() => void>();
    const delayed = clock.delay(100).then(reached);
    clock.jumpMonotonic(20);
    expect(clock.now()).toBe(1020);
    await clock.advance(99);
    expect(reached).not.toHaveBeenCalled();
    await clock.advance(1);
    await delayed;
    expect(clock.now()).toBe(1120);
    expect(reached).toHaveBeenCalledTimes(1);
  });

  test("holds and answers real client registration on a private Unix socket", async () => {
    const box = await sandbox();
    const gateway = await wirePeer(box);
    const host = adapterSession({ config: config({ socketPath: gateway.socketPath }) });
    const opened = host.session.reconnect();
    void opened.catch(() => undefined);
    const registration = await gateway.registration(0);
    expect(host.session.status().connected).toBe(false);
    expect(gateway.frames.map(({ frame }) => frame.op)).toStrictEqual(["register"]);
    registration.reply({ tag: "ok", value: { peer: peer(), scopeIds: ["team"] } });
    await opened;
    expect(host.statuses.items.at(-1)).toBe("peers ✓");
    await registration.connection.close();
    await expect(host.statuses.matching((text) => text === "peers ✕ offline")).resolves.toBe(
      "peers ✕ offline",
    );
  });

  test("advances the real client's retry delay without waiting for wall time", async () => {
    const box = await sandbox();
    const gateway = await wirePeer(box);
    const clock = testClock();
    const host = adapterSession({ config: config({ socketPath: gateway.socketPath }) });
    const opened = host.session.reconnect();
    void opened.catch(() => undefined);
    const initial = await gateway.registration(0);
    initial.reply({ tag: "ok", value: { peer: peer(), scopeIds: ["team"] } });
    await opened;
    const sending = host.session.send(remotePeer(), "team", message());
    const first = await gateway.frame(1);
    await first.connection.close();
    await host.statuses.matching((text) => text === "peers ✕ offline");
    expect(gateway.connections).toHaveLength(1);
    await clock.advance(150);
    const retry = await gateway.registration(1);
    retry.reply({ tag: "ok", value: { peer: peer(), scopeIds: ["team"] } });
    const second = await gateway.frame(3);
    expect(second.frame).toMatchObject({ op: "send", message: { id: ID } });
    second.connection.send(result("send", second.frame.rid, admitted(ID)));
    await expect(sending).resolves.toStrictEqual({
      tag: "admitted",
      messageId: ID,
      correlation: "none",
      durable: false,
    });
  });

  test("runs real Pi with restricted tools, returns the delivery receipt and preserves the transcript", async () => {
    const host = await offlinePeersSession({ mode: "print", tools: ["read"] });
    host.faux.setResponses([fauxAssistantMessage("Offline answer")]);
    await host.session.prompt("Question");
    await expect(host.deliver("4", { scopeId: "other" })).resolves.toStrictEqual({
      tag: "not_admitted",
      messageId: "4".repeat(32),
      code: "forbidden",
    });
    await expect(
      host.deliver("5", { from: remotePeer({ sessionId: "writer" }), rid: hexId(9) }),
    ).resolves.toStrictEqual({
      tag: "admitted",
      messageId: "5".repeat(32),
      correlation: "none",
      durable: false,
    });
    await host.session.waitForIdle();
    expect(host.faux.state.callCount).toBe(1);
    expect(host.notices()).toStrictEqual([]);
    expect(host.errors).toStrictEqual([]);
    expect(host.session.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Offline answer" }],
    });
  });
});
