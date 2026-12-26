import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { EnsureGateway } from "../adapter/client.js";
import { sessionHandle } from "../adapter/handles.js";
import { AdapterSession } from "../adapter/session.js";
import { encodeFrame } from "../protocol/wire.js";
import {
  authored,
  cleanups,
  gateway,
  other,
  peer,
  runCleanups,
} from "./adapter-gateway-fixture.js";

type SentNotice = Parameters<ExtensionAPI["sendMessage"]>;

const NOTICE_TYPE = "peers-wake";

async function idleSessionWithMessage() {
  const fixture = await gateway(() => undefined);
  const notices: Array<SentNotice[0]> = [];

  const session = new AdapterSession(
    fixture.config,
    peer,
    {
      getActiveTools: () => ["peers_take"],
      sendMessage: (message) => {
        notices.push(message);
      },
    },
    () => ({ isIdle: () => true, ui: { setStatus: () => undefined } }),
    () => undefined,
  );

  cleanups.push(async () => {
    session.close();
  });
  await session.start();

  const deliver = async (digit: string, unread: number) => {
    fixture.sendFrame({
      v: 2,
      op: "deliver",
      rid: digit.repeat(32),
      from: other,
      to: peer,
      scopeId: "team",
      budgetMs: 15_000,
      message: authored(digit.repeat(32)),
    });
    await expect.poll(() => session.state.stats().inboxMessages).toBe(unread);
  };

  await deliver("4", 1);

  return { session, notices, deliver };
}

describe("public adapter transport and notice accounting", () => {
  afterEach(runCleanups);
  test("transfers FIFO payloads once, retains receipts, and retires only exact identified notices", async () => {
    const fixture = await gateway(() => undefined);
    const notices: Array<SentNotice[0]> = [];
    const wakes: Array<SentNotice[1]> = [];
    let idle = false;

    const session: AdapterSession = new AdapterSession(
      fixture.config,
      peer,
      {
        getActiveTools: () => ["peers_take"],
        sendMessage: (message, options) => {
          notices.push(message);
          wakes.push(options);
        },
      },
      () => ({ isIdle: () => idle, ui: { setStatus: () => undefined } }),
      () => {
        session.pumpIdle();
      },
    );

    cleanups.push(async () => {
      session.close();
    });
    await session.start();
    const message = authored();
    fixture.sendFrame({
      v: 2,
      op: "deliver",
      rid: "4".repeat(32),
      from: other,
      to: peer,
      scopeId: "team",
      budgetMs: 15_000,
      message,
    });
    await expect.poll(() => session.state.stats().inboxMessages).toBe(1);
    expect(notices).toHaveLength(0);
    const proposed = [
      { type: "custom" as const, customType: "other-owner", data: { count: 1 } },
      { type: "context_edit" as const, targetId: "failed", replacement: null },
    ];
    expect(session.beforeSettle({ entries: proposed, outcome: "completed" })).toMatchObject({
      entries: [...proposed, { type: "custom_message", customType: NOTICE_TYPE }],
      continue: true,
    });
    expect(session.beforeSettle({ entries: [], outcome: "completed" })).toBeUndefined();
    session.settled(false);
    idle = true;
    fixture.sendFrame({
      v: 2,
      op: "deliver",
      rid: "5".repeat(32),
      from: other,
      to: peer,
      scopeId: "team",
      budgetMs: 15_000,
      message: authored("6".repeat(32)),
    });
    await expect.poll(() => notices.length).toBe(1);
    expect(wakes).toStrictEqual([{ triggerTurn: true, deliverAs: "steer" }]);
    session.observed({
      role: "custom",
      customType: NOTICE_TYPE,
      details: { noticeId: "wrong" },
    });
    expect(session.status().notice).toBe("submitted_unobserved");
    const taken = session.take(8);
    expect(taken.messages.map((delivery) => delivery.message.id)).toStrictEqual([
      message.id,
      "6".repeat(32),
    ]);
    expect(session.take(8).messages).toHaveLength(0);
    expect(session.state.stats().receipts).toBe(2);
    expect(session.status().notice).toBe("submitted_unobserved");
    session.observed({
      role: "custom",
      customType: NOTICE_TYPE,
      details: notices[0]?.details,
    });
    expect(session.status().notice).toBe("none");
    fixture.sendFrame({
      v: 2,
      op: "deliver",
      rid: "7".repeat(32),
      from: other,
      to: peer,
      scopeId: "team",
      budgetMs: 15_000,
      message,
    });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(session.state.stats().inboxMessages).toBe(0);
    expect(notices).toHaveLength(1);
  });
  test("an unobserved wake notice is never replayed when more messages arrive", async () => {
    const fixture = await gateway(() => undefined);
    const notices: Array<SentNotice[0]> = [];

    const session: AdapterSession = new AdapterSession(
      fixture.config,
      peer,
      {
        getActiveTools: () => ["peers_take"],
        sendMessage: (message) => {
          notices.push(message);
        },
      },
      () => ({ isIdle: () => true, ui: { setStatus: () => undefined } }),
      () => {
        session.pumpIdle();
      },
    );

    cleanups.push(async () => {
      session.close();
    });
    await session.start();

    for (const [rid, id] of [
      ["4", "6"],
      ["5", "7"],
    ] as const) {
      fixture.sendFrame({
        v: 2,
        op: "deliver",
        rid: rid.repeat(32),
        from: other,
        to: peer,
        scopeId: "team",
        budgetMs: 15_000,
        message: authored(id.repeat(32)),
      });
    }

    await expect.poll(() => session.state.stats().inboxMessages).toBe(2);
    expect(notices).toHaveLength(1);
    expect(session.status().notice).toBe("submitted_unobserved");
  });
  test("a take that empties the inbox drops the pending wake, and a partial take keeps it", async () => {
    const fixture = await gateway(() => undefined);
    const notices: Array<SentNotice[0]> = [];
    let idle = false;

    const session: AdapterSession = new AdapterSession(
      fixture.config,
      peer,
      {
        getActiveTools: () => ["peers_take"],
        sendMessage: (message) => {
          notices.push(message);
        },
      },
      () => ({ isIdle: () => idle, ui: { setStatus: () => undefined } }),
      () => {
        session.pumpIdle();
      },
    );

    cleanups.push(async () => {
      session.close();
    });
    await session.start();

    const deliver = (rid: string, id: string) => {
      fixture.sendFrame({
        v: 2,
        op: "deliver",
        rid: rid.repeat(32),
        from: other,
        to: peer,
        scopeId: "team",
        budgetMs: 15_000,
        message: authored(id.repeat(32)),
      });
    };

    deliver("4", "a");
    deliver("5", "b");
    await expect.poll(() => session.state.stats().inboxMessages).toBe(2);
    expect(session.take(1).messages).toHaveLength(1);
    expect(session.beforeSettle({ entries: [], outcome: "completed" })?.continue).toBe(true);
    deliver("6", "c");
    await expect.poll(() => session.state.stats().inboxMessages).toBe(2);
    expect(session.take(8).messages).toHaveLength(2);
    expect(session.beforeSettle({ entries: [], outcome: "completed" })).toBeUndefined();
    idle = true;
    session.pumpIdle();
    expect(notices).toHaveLength(0);
  });
  test("a message that arrives after a failed turn does not wake the model", async () => {
    const { session, notices, deliver } = await idleSessionWithMessage();
    session.beforeSettle({ entries: [], outcome: "error" });
    session.settled(false);
    await deliver("5", 2);
    session.pumpIdle();
    expect(notices).toHaveLength(0);
  });
  test("a failed turn holds the wake until a turn completes", async () => {
    const { session, notices } = await idleSessionWithMessage();
    expect(session.beforeSettle({ entries: [], outcome: "error" })).toBeUndefined();
    session.settled(false);
    session.pumpIdle();
    expect(notices).toHaveLength(0);
    expect(session.beforeSettle({ entries: [], outcome: "completed" })).toMatchObject({
      entries: [{ type: "custom_message", customType: NOTICE_TYPE }],
      continue: true,
    });
  });
  test("aborting after a failed turn drops the held wake, and the next message wakes again", async () => {
    const { session, notices, deliver } = await idleSessionWithMessage();
    session.beforeSettle({ entries: [], outcome: "error" });
    session.settled(false);
    session.beforeSettle({ entries: [], outcome: "aborted" });
    session.settled(true);
    session.pumpIdle();
    expect(notices).toHaveLength(0);
    await deliver("5", 2);
    session.pumpIdle();
    expect(notices).toHaveLength(1);
  });
  test("the footer follows unread mail and waits: ● on arrival, ✓ after take, waiting… while waiting", async () => {
    const fixture = await gateway(() => undefined);
    const footers: Array<string | undefined> = [];

    const session = new AdapterSession(
      fixture.config,
      peer,
      { sendMessage: () => undefined, getActiveTools: () => ["peers_take"] },
      () => ({
        isIdle: () => false,
        ui: {
          setStatus: (_key: string, text: string | undefined) => {
            footers.push(text);
          },
        },
      }),
      () => undefined,
    );

    cleanups.push(async () => {
      session.close();
    });
    await session.start();
    await expect.poll(() => footers.at(-1)).toBe("peers ✓");
    const waiting = session.waitForMessage(60);
    expect(footers.at(-1)).toBe("peers ✓ waiting…");
    fixture.sendFrame({
      v: 2,
      op: "deliver",
      rid: "4".repeat(32),
      from: other,
      to: peer,
      scopeId: "team",
      budgetMs: 15_000,
      message: authored("a".repeat(32)),
    });
    await expect(waiting).resolves.toBe("message");
    expect(footers.at(-1)).toBe("peers ● 1");
    expect(session.take(8).messages).toHaveLength(1);
    expect(footers.at(-1)).toBe("peers ✓");
  });
  test("a wait returns on the first admission, allows one waiter, and ends on timeout or abort", async () => {
    const fixture = await gateway(() => undefined);

    const session = new AdapterSession(
      fixture.config,
      peer,
      { sendMessage: () => undefined, getActiveTools: () => ["peers_take"] },
      () => ({ isIdle: () => false, ui: { setStatus: () => undefined } }),
      () => undefined,
    );

    cleanups.push(async () => {
      session.close();
    });
    await session.start();
    await expect(session.waitForMessage(0.05)).resolves.toBe("timed_out");
    const controller = new AbortController();
    const aborted = session.waitForMessage(60, controller.signal);
    await expect(session.waitForMessage(60)).resolves.toBe("busy");
    controller.abort();
    await expect(aborted).resolves.toBe("cancelled");
    const waiting = session.waitForMessage(60);
    fixture.sendFrame({
      v: 2,
      op: "deliver",
      rid: "4".repeat(32),
      from: other,
      to: peer,
      scopeId: "team",
      budgetMs: 15_000,
      message: authored("a".repeat(32)),
    });
    await expect(waiting).resolves.toBe("message");
    await expect(session.waitForMessage(60)).resolves.toBe("message");

    const closing = new AdapterSession(
      fixture.config,
      { ...peer, runtimeNonce: "9".repeat(32) },
      { sendMessage: () => undefined, getActiveTools: () => ["peers_take"] },
      () => undefined,
      () => undefined,
    );

    await expect(closing.waitForMessage(60)).resolves.toBe("disconnected");
    closing.close();
    await expect(closing.waitForMessage(60)).resolves.toBe("closed");
  });
  test("the wake notice names the sender but never carries the message body", async () => {
    const fixture = await gateway(() => undefined);
    const notices: Array<SentNotice[0]> = [];

    const session: AdapterSession = new AdapterSession(
      fixture.config,
      peer,
      {
        getActiveTools: () => ["peers_take"],
        sendMessage: (message) => {
          notices.push(message);
        },
      },
      () => ({ isIdle: () => true, ui: { setStatus: () => undefined } }),
      () => {
        session.pumpIdle();
      },
    );

    cleanups.push(async () => {
      session.close();
    });
    await session.start();
    session.handles.rememberLabel(other, "feat-model-routing");
    fixture.sendFrame({
      v: 2,
      op: "deliver",
      rid: "4".repeat(32),
      from: other,
      to: peer,
      scopeId: "team",
      budgetMs: 15_000,
      message: authored("a".repeat(32)),
    });
    await expect.poll(() => notices.length).toBe(1);
    const notice = Schema.decodeUnknownSync(Schema.String)(notices[0]?.content);
    expect(notice).toContain(
      `${sessionHandle(other.machineId, other.sessionId)} (feat-model-routing)`,
    );
    expect(notice).toContain("peers_take");
    expect(notice).not.toContain(authored().content);
  });
  test("pushed link state updates the footer only on change and clears on disconnect", async () => {
    const fixture = await gateway(() => undefined);

    const ensureGateway = vi
      .fn<EnsureGateway>()
      .mockResolvedValue({ gatewaySha256: "a".repeat(64) });

    const setStatus = vi.fn<ExtensionContext["ui"]["setStatus"]>();
    const session = new AdapterSession(
      fixture.config,
      peer,
      { sendMessage: () => undefined, getActiveTools: () => ["peers_take"] },
      () => ({ isIdle: () => false, ui: { setStatus } }),
      () => undefined,
      ensureGateway,
    );

    cleanups.push(async () => {
      session.close();
    });
    await session.reconnect();
    setStatus.mockClear();
    const register = fixture.requests[0];
    assert(register?.op === "register");
    expect(register).not.toHaveProperty("linkEvents");
    const base = { v: 2, op: "link.state", rid: register.rid, machineId: "beta" } as const;

    const down = {
      ...base,
      state: "down",
      since: 1_700_000_000_000,
      nextProbe: 1_700_000_030_000,
    } as const;

    fixture.sendFrame(down);
    await vi.waitFor(() => {
      expect(setStatus).toHaveBeenLastCalledWith("peers", "peers ✓ ! beta down");
      expect(session.linkStates()).toStrictEqual([
        {
          machineId: "beta",
          state: "down",
          since: 1_700_000_000_000,
          nextProbe: 1_700_000_030_000,
        },
      ]);
    });
    expect(session.client.linkDown("beta")).toBe(true);
    expect(session.status().links).toHaveLength(1);
    fixture.sendFrame(down);
    fixture.sendFrame({ ...base, state: "up", since: 1_700_000_000_000 });
    await vi.waitFor(() => {
      expect(session.client.linkDown("beta")).toBe(false);
    });
    expect(setStatus.mock.calls).toStrictEqual([
      ["peers", "peers ✓ ! beta down"],
      ["peers", "peers ✓"],
    ]);
    setStatus.mockClear();
    fixture.drop();
    await vi.waitFor(() => {
      expect(session.linkStates()).toStrictEqual([]);
      expect(setStatus).toHaveBeenCalledWith("peers", "peers ✕ offline");
    });
  });
  test("a link state for another registration closes the connection", async () => {
    const fixture = await gateway(() => undefined);

    const session = new AdapterSession(
      fixture.config,
      peer,
      { sendMessage: () => undefined, getActiveTools: () => ["peers_take"] },
      () => undefined,
      () => undefined,
      vi.fn<EnsureGateway>().mockResolvedValue({ gatewaySha256: "a".repeat(64) }),
    );

    cleanups.push(async () => {
      session.close();
    });
    await session.reconnect();
    fixture.sendFrame({
      v: 2,
      op: "link.state",
      rid: "f".repeat(32),
      machineId: "beta",
      state: "down",
      since: 1,
    });
    await vi.waitFor(() => {
      expect(fixture.connections()).toBe(2);
    });
    expect(session.linkStates()).toStrictEqual([]);
  });
  test("a wait ends as disconnected when the gateway connection drops", async () => {
    const fixture = await gateway(() => undefined);

    const session = new AdapterSession(
      fixture.config,
      peer,
      { sendMessage: () => undefined, getActiveTools: () => ["peers_take"] },
      () => ({ isIdle: () => false, ui: { setStatus: () => undefined } }),
      () => undefined,
    );

    cleanups.push(async () => {
      session.close();
    });
    await session.start();
    const waiting = session.waitForMessage(60);
    fixture.drop();
    await expect(waiting).resolves.toBe("disconnected");
  });
  test("adapter answers forwarded state and interest requests with forbidden, without wakes", async () => {
    const fixture = await gateway(() => undefined);
    const notices: Array<SentNotice[0]> = [];

    const session = new AdapterSession(
      fixture.config,
      peer,
      {
        getActiveTools: () => ["peers_take"],
        sendMessage: (value) => {
          notices.push(value);
        },
      },
      () => ({ isIdle: () => true, ui: { setStatus: () => undefined } }),
      () => undefined,
    );

    cleanups.push(async () => {
      session.close();
    });
    await session.start();
    const work = { kind: "publication" as const, publisher: peer, key: "report" };
    fixture.sendFrame({
      v: 2,
      op: "state.get",
      rid: "a".repeat(32),
      from: other,
      publisher: peer,
      scopeId: "team",
      key: "report",
      expectedRevision: 1,
    });
    fixture.sendFrame({
      v: 2,
      op: "state.list",
      rid: "b".repeat(32),
      from: other,
      publisher: peer,
      scopeId: "team",
    });
    fixture.sendFrame({
      v: 2,
      op: "interest.add",
      rid: "c".repeat(32),
      from: other,
      publisher: peer,
      scopeId: "team",
      work,
    });
    fixture.sendFrame({
      v: 2,
      op: "interest.remove",
      rid: "d".repeat(32),
      from: other,
      publisher: peer,
      scopeId: "team",
      work,
    });
    fixture.sendFrame({
      v: 2,
      op: "state.list",
      rid: "e".repeat(32),
      from: other,
      publisher: other,
      scopeId: "team",
    });
    await expect.poll(() => fixture.replies.length).toBe(5);
    expect(fixture.replies.map((reply) => [reply.forOp, reply.outcome])).toStrictEqual(
      ["state.get", "state.list", "interest.add", "interest.remove", "state.list"].map((op) => [
        op,
        { tag: "error", code: "forbidden" },
      ]),
    );
    expect(notices).toHaveLength(0);
    session.afterCompaction(true);
    session.afterCompaction();
    session.afterCompaction();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(notices).toHaveLength(0);
    fixture.raw(Buffer.from(encodeFrame({ v: 2, op: "ping", rid: "f".repeat(32) }, "remote-link")));
    await expect.poll(() => session.client.status().connected).toBe(false);
    session.close();
    session.afterCompaction();
    expect(session.beforeSettle({ entries: [], outcome: "completed" })).toBeUndefined();
  });
});
