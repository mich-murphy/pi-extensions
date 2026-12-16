import assert from "node:assert/strict";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AdapterSession } from "../adapter/session.js";
import { registerTools } from "../adapter/tools.js";
import type { Reply, Request } from "../adapter/transport.js";
import {
  cleanups,
  discoveryReply,
  gateway,
  other,
  peer,
  runCleanups,
} from "./adapter-gateway-fixture.js";
import { toolRecorder } from "./adapter-tool-fixture.js";

type Send = Extract<Request, { op: "send" }>;

function admit(request: Send): Reply {
  return {
    v: 2,
    op: "result",
    rid: request.rid,
    forOp: "send",
    outcome: {
      tag: "admitted",
      messageId: request.message.id,
      correlation: "none",
      durable: false,
    },
  };
}

async function setup() {
  let holdList = false;
  const fixture = await gateway((request) => (holdList ? undefined : discoveryReply(request)));
  const session = new AdapterSession(
    fixture.config,
    peer,
    { getActiveTools: () => [], sendMessage: () => undefined },
    () => undefined,
    () => undefined,
  );
  cleanups.push(async () => {
    session.close();
  });
  await session.start();
  const tools = toolRecorder();
  registerTools(tools, () => session);
  const listed = await tools.run("peers_list", {});
  assert("peers" in listed.details.value);
  const [target] = listed.details.value.peers;
  assert(target);
  const send = async (content: string, signal?: AbortSignal) => {
    const result = await tools.run(
      "peers_send",
      { to: target.handle, kind: "request", content },
      signal,
    );
    assert("outcome" in result.details.value);
    return result.details.value.outcome;
  };
  return {
    fixture,
    session,
    send,
    list: async () => tools.run("peers_list", {}),
    holdList: () => {
      holdList = true;
    },
    sent: () => fixture.requests.filter((req) => req.op === "send"),
    release: (...requests: Array<Send>) => {
      for (const request of requests) {
        fixture.sendFrame(admit(request));
      }
    },
  };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

function batch(fx: Fixture, count: number, signal?: AbortSignal) {
  return Array.from({ length: count }, async (_, i) => fx.send(`request ${i}`, signal));
}

describe("peers sends waiting for shared adapter slots", () => {
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await runCleanups();
  });

  test("admits three waves from the original calls, retains FIFO order, and does not reserve the definite overflow", async () => {
    const fx = await setup();
    const pending = batch(fx, 24);
    await expect(fx.send("queue overflow")).resolves.toMatchObject({
      tag: "not_admitted",
      code: "overloaded",
      resource: "operations",
    });
    for (const [before, after] of [
      [0, 8],
      [8, 16],
      [16, 24],
    ] as const) {
      await expect.poll(() => fx.sent().length).toBe(after);
      expect(fx.session.status()).toMatchObject({ operations: after - before, relations: after });
      expect(
        fx
          .sent()
          .slice(before)
          .map((req) => req.message.content),
      ).toStrictEqual(Array.from({ length: after - before }, (_, i) => `request ${before + i}`));
      fx.release(...fx.sent().slice(before));
    }
    await expect(Promise.all(pending)).resolves.toStrictEqual(
      fx.sent().map(({ message }) => ({
        tag: "admitted",
        messageId: message.id,
        correlation: "none",
        durable: false,
      })),
    );
  });

  test("a discovery consumes a shared slot and its reply unblocks the next send with less wire budget", async () => {
    const fx = await setup();
    fx.holdList();
    const discovery = fx.list();
    const pending = batch(fx, 8);
    await expect.poll(() => fx.sent().length).toBe(7);
    expect(fx.session.status()).toMatchObject({ operations: 8, relations: 7 });
    const discover = fx.fixture.requests.findLast((request) => request.op === "discover");
    assert(discover);
    const response = discoveryReply(discover);
    assert(response);
    const monotonic = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => monotonic() + 3000);
    fx.fixture.sendFrame(response);
    const listed = await discovery;
    expect(listed.isError).not.toBe(true);
    await expect.poll(() => fx.sent().length).toBe(8);
    const last = fx.sent().at(-1);
    assert(last);
    expect(last.message.content).toBe("request 7");
    expect(last.budgetMs).toBeLessThanOrEqual(12_000);
    fx.release(...fx.sent());
    const outcomes = await Promise.all(pending);
    expect(outcomes.map(({ tag }) => tag)).toStrictEqual(
      Array.from({ length: 8 }, () => "admitted"),
    );
  });

  test.each([
    {
      action: "abort",
      stop: (_fx: Fixture, controller: AbortController) => {
        controller.abort();
      },
    },
    {
      action: "close",
      stop: (fx: Fixture, _controller: AbortController) => {
        fx.session.close();
      },
    },
  ])(
    "$action settles queued sends without wire or relations and keeps submitted uncertainty",
    async ({ stop }) => {
      const fx = await setup();
      const controller = new AbortController();
      const pending = batch(fx, 9, controller.signal);
      await expect.poll(() => fx.sent().length).toBe(8);
      stop(fx, controller);
      const outcomes = await Promise.all(pending);
      const [last, ...first] = outcomes.toReversed();
      expect(last).toMatchObject({ tag: "not_admitted", code: "cancelled" });
      expect(first).toStrictEqual(
        fx
          .sent()
          .toReversed()
          .map(({ message }) => ({ tag: "unknown", messageId: message.id, code: "cancelled" })),
      );
      expect(fx.sent()).toHaveLength(8);
      expect(fx.session.status()).toMatchObject({ operations: 0, relations: 8 });
    },
  );

  test("a waiter expires even when none of the eight occupied slots has been released", async () => {
    const fx = await setup();
    const active = batch(fx, 8);
    await expect.poll(() => fx.sent().length).toBe(8);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const queued = fx.send("expires independently");
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(queued).resolves.toMatchObject({ tag: "not_admitted", code: "expired" });
    expect(fx.session.status()).toMatchObject({ operations: 8, relations: 8 });
    vi.useRealTimers();
    fx.release(...fx.sent());
    await Promise.all(active);
    expect(fx.sent()).toHaveLength(8);
  });

  test("a waiter whose original deadline passed cannot jump onto a newly released slot", async () => {
    const fx = await setup();
    const active = batch(fx, 8);
    await expect.poll(() => fx.sent().length).toBe(8);
    const queued = fx.send("expires waiting");
    const monotonic = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => monotonic() + 15_000);
    fx.release(...fx.sent());
    await expect(queued).resolves.toMatchObject({ tag: "not_admitted", code: "expired" });
    await Promise.all(active);
    expect(fx.sent()).toHaveLength(8);
    expect(fx.session.status()).toMatchObject({ operations: 0, relations: 8 });
  });

  test("an early reply to the exact queued request still correlates before its send receipt", async () => {
    const fx = await setup();
    const pending = batch(fx, 9);
    await expect.poll(() => fx.sent().length).toBe(8);
    const [first] = fx.sent();
    assert(first);
    fx.release(first);
    await expect.poll(() => fx.sent().length).toBe(9);
    const queued = fx.sent().at(-1);
    assert(queued);
    expect(queued.message.content).toBe("request 8");
    const responseId = "a".repeat(32);
    fx.fixture.sendFrame({
      v: 2,
      op: "deliver",
      rid: responseId,
      from: other,
      to: peer,
      scopeId: "team",
      budgetMs: 10_000,
      message: {
        id: "b".repeat(32),
        kind: "reply",
        content: "A reply before the send receipt",
        format: "text",
        replyTo: { messageId: queued.message.id, sender: peer },
      },
    });
    await expect
      .poll(() => fx.fixture.replies.find((reply) => reply.rid === responseId)?.outcome)
      .toMatchObject({
        tag: "admitted",
        correlation: "verified",
      });
    fx.release(...fx.sent().slice(1));
    const outcomes = await Promise.all(pending);
    expect(outcomes.at(-1)).toMatchObject({ tag: "admitted", messageId: queued.message.id });
  });
});
