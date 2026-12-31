import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import type { SendOutcome } from "../adapter/send.js";
import { connectTransport, freshId } from "../adapter/transport.js";
import type { Connection, Request } from "../adapter/transport.js";
import type { Frame } from "../protocol/schema.js";
import { bounded, gatewayBinary, trackChildren } from "./onboarding/support.native.js";
import { adapterSession } from "./support/adapter-session.js";
import { testClock } from "./support/clock.js";
import { config } from "./support/frames.js";
import { journal } from "./support/journal.js";
import { sandbox } from "./support/sandbox.js";
import { wirePeer } from "./support/unix-gateway.js";

const from = { machineId: "alpha", sessionId: "sender", runtimeNonce: "a".repeat(32) };
const to = { machineId: "alpha", sessionId: "receiver", runtimeNonce: "b".repeat(32) };
const request = {
  id: "1".repeat(32),
  kind: "request",
  format: "text",
  content: "Explicitly authored native integration request",
} as const;
const lost = {
  id: "2".repeat(32),
  kind: "update",
  format: "text",
  content: "Lost receipt",
} as const;
const after = { ...lost, id: "3".repeat(32), content: "After the receiver closed" };
const policies = [
  { machineId: "alpha", scopeId: "team", permissions: ["discover", "push"] },
] as const;

async function firstGatewayLine(child: ChildProcess, exited: Promise<unknown>) {
  assert(child.stdout !== null && child.stderr !== null);
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const first = Promise.withResolvers<string>();
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
    const newline = stdout.indexOf("\n");
    if (newline !== -1) {
      first.resolve(stdout.slice(0, newline));
    }
  });
  return bounded(
    Promise.race([
      first.promise,
      exited.then((exit) => {
        throw new Error(`Gateway exited before ready: ${JSON.stringify(exit)} ${stderr}`);
      }),
    ]),
    "foreground readiness",
    3000,
  );
}

function assertRequest(frame: Frame): asserts frame is Request {
  assert(frame.op !== "result" && frame.op !== "link.state" && frame.op !== "roster.event");
}

function isLostSend(frame: Frame) {
  return frame.op === "send" && frame.message.id === lost.id;
}

async function receiptDroppingProxy(
  box: Awaited<ReturnType<typeof sandbox>>,
  proxyPath: string,
  socketPath: string,
  clock: ReturnType<typeof testClock>,
  receiver: ReturnType<typeof adapterSession>,
) {
  const lostReplies = journal<SendOutcome>();
  const openUpstream = async () =>
    connectTransport({
      socketPath,
      deadline: clock.now() + 4000,
      signal: box.signal,
      incoming: (frame) => {
        throw new Error(`Unexpected sender delivery: ${frame.op}`);
      },
      event: () => undefined,
      link: () => undefined,
      disconnected: () => undefined,
      validateReply: () => undefined,
    });
  type Downstream = Awaited<ReturnType<typeof wirePeer>>["connections"][number];
  const upstreams = new Map<Downstream, Promise<Connection>>();
  const proxy = await wirePeer(box, proxyPath, ({ frame, connection }) => {
    assertRequest(frame);
    const upstream = upstreams.get(connection) ?? openUpstream();
    upstreams.set(connection, upstream);
    void upstream
      .then(async (link) => {
        const reply = await link.request(frame, clock.now() + 4000, box.signal);
        const lostReply = isLostSend(frame) && reply.forOp === "send";
        if (lostReply) {
          lostReplies.record(reply.outcome);
        }
        if (lostReply && reply.outcome.tag === "admitted") {
          receiver.session.pumpIdle();
          const rid = freshId();
          const closed = await receiver.session.client.request({ v: 2, op: "close", rid });
          assert.deepStrictEqual(closed, {
            v: 2,
            op: "result",
            forOp: "close",
            rid,
            outcome: { tag: "ok", value: {} },
          });
          await connection.close();
          link.close();
        } else {
          connection.send(reply);
        }
        return undefined;
      })
      .catch(async (error: unknown) => {
        lostReplies.fail(new Error("Gateway proxy failed", { cause: error }));
        return connection.close();
      });
  });
  box.cleanup(async () => {
    const links = await Promise.allSettled(upstreams.values());
    for (const link of links) {
      if (link.status === "fulfilled") {
        link.value.close();
      }
    }
  });
  return { proxy, lostReplies };
}

describe("Foreground gateway consumer", () => {
  test("routes foreground gateway mail exactly once and reports an unconfirmed send after receipt loss", async () => {
    const box = await sandbox();
    onTestFinished(async () => {
      await box.close();
      await expect(lstat(box.root)).rejects.toMatchObject({ code: "ENOENT" });
    });
    const children = trackChildren(box);
    const socketDir = join(box.root, "socket");
    const socketPath = join(socketDir, "gateway");
    const conf = join(box.root, "gateway.json");
    await Promise.all([mkdir(socketDir, { mode: 0o700 }), mkdir(box.agentDir, { mode: 0o700 })]);
    await writeFile(
      conf,
      JSON.stringify({ machineId: "alpha", socketPath, scopeIds: ["team"], policies }),
      { mode: 0o600 },
    );
    const child = children.spawn(gatewayBinary, ["--config", conf], {
      cwd: box.root,
      env: {
        HOME: box.home,
        PI_CODING_AGENT_DIR: box.agentDir,
        TMPDIR: socketDir,
        PATH: "/usr/bin:/bin",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const [started] = children.starts;
    assert(started);
    const ready = await firstGatewayLine(child, started.exited);
    expect(JSON.parse(ready)).toStrictEqual({ event: "ready", socketPath, machineId: "alpha" });

    const clock = testClock();
    const receiver = adapterSession({
      peer: to,
      config: config({ socketPath, label: "Receiver", policies }),
    });
    const { proxy, lostReplies } = await receiptDroppingProxy(
      box,
      join(socketDir, "proxy"),
      socketPath,
      clock,
      receiver,
    );
    const sender = adapterSession({
      peer: from,
      config: config({ socketPath: proxy.socketPath, label: "Sender", policies }),
    });
    await Promise.all([sender.session.reconnect(), receiver.session.reconnect()]);
    const roster = await sender.session.client.discover(["team"]);
    expect(proxy.frames.map(({ frame }) => frame).at(-1)).toMatchObject({
      v: 2,
      op: "discover",
      scopeIds: ["team"],
      watch: false,
    });
    expect(roster).toMatchObject({
      forOp: "discover",
      outcome: { tag: "ok", value: { watching: false } },
    });
    assert.equal(roster.forOp, "discover");
    assert.equal(roster.outcome.tag, "ok");
    expect(
      roster.outcome.value.peers.find(({ peer }) => peer.sessionId === "receiver"),
    ).toStrictEqual({
      peer: { machineId: "alpha", sessionId: "receiver", runtimeNonce: "b".repeat(32) },
      scopeIds: ["team"],
      label: "Receiver",
    });

    const admitted = {
      tag: "admitted",
      messageId: "1".repeat(32),
      correlation: "none",
      durable: false,
    };
    await expect(sender.session.send(to, "team", request)).resolves.toStrictEqual(admitted);
    receiver.session.pumpIdle();
    const { inboxBytes } = receiver.session.status();
    expect(inboxBytes).toBeGreaterThan(0);
    expect(receiver.notices.items).toHaveLength(1);
    await expect(sender.session.send(to, "team", request)).resolves.toStrictEqual(admitted);
    await expect(
      sender.session.send(to, "team", { ...request, content: "Conflicting content" }),
    ).resolves.toStrictEqual({
      tag: "not_admitted",
      messageId: "1".repeat(32),
      code: "id_conflict",
    });
    receiver.session.pumpIdle();
    expect(receiver.session.status()).toMatchObject({
      inboxBytes,
      inboxMessages: 1,
      receipts: 1,
      notice: "submitted_unobserved",
    });
    expect(receiver.notices.items).toHaveLength(1);
    const { messages } = receiver.session.take(8);
    expect(
      messages.map(({ from: senderPeer, to: receiverPeer, scopeId, message }) => ({
        from: senderPeer,
        to: receiverPeer,
        scopeId,
        message,
      })),
    ).toStrictEqual([
      {
        from: { machineId: "alpha", sessionId: "sender", runtimeNonce: "a".repeat(32) },
        to: { machineId: "alpha", sessionId: "receiver", runtimeNonce: "b".repeat(32) },
        scopeId: "team",
        message: {
          id: "1".repeat(32),
          kind: "request",
          format: "text",
          content: "Explicitly authored native integration request",
        },
      },
    ]);
    const [notice] = await receiver.notices.at(0);
    expect(notice).toMatchObject({ customType: "peers-wake", display: false });
    receiver.session.observed({ ...notice, role: "custom" });
    expect(receiver.session.status()).toMatchObject({
      inboxBytes: 0,
      inboxMessages: 0,
      receipts: 1,
      notice: "none",
      operations: 0,
    });
    expect(sender.session.status().operations).toBe(0);

    const sending = sender.session.send(to, "team", lost);
    const actualReceipt = await bounded(lostReplies.at(0), "real lost admission", 3000);
    await bounded(
      sender.statuses.matching((text) => text === "peers ✕ offline"),
      "sender disconnect",
      3000,
    );
    await clock.advance(150);
    const outcome = await bounded(sending, "retry with no route", 3000);
    expect(actualReceipt).toStrictEqual({
      tag: "admitted",
      messageId: "2".repeat(32),
      correlation: "none",
      durable: false,
    });
    expect(outcome).toStrictEqual({
      tag: "unknown",
      messageId: "2".repeat(32),
      code: "unavailable",
    });
    expect(proxy.frames.filter(({ frame }) => isLostSend(frame))).toHaveLength(2);
    expect(lostReplies.items).toStrictEqual([
      actualReceipt,
      { tag: "not_admitted", messageId: "2".repeat(32), code: "no_route" },
    ]);
    expect(receiver.session.status()).toMatchObject({ inboxMessages: 1, receipts: 2 });
    receiver.session.close();
    await expect(sender.session.send(to, "team", after)).resolves.toStrictEqual({
      tag: "not_admitted",
      messageId: "3".repeat(32),
      code: "no_route",
    });
    expect(receiver.notices.items).toHaveLength(2);
    expect(sender.session.status().operations).toBe(0);
  });
});
