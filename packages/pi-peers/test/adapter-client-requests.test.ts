import assert from "node:assert/strict";
import type { Socket } from "node:net";
import { Schema } from "effect";
import { afterEach, describe, expect, test, vi } from "vitest";
import { GatewayClient } from "../adapter/client.js";
import type { EnsureGateway } from "../adapter/client.js";
import type { Configuration } from "../adapter/config.js";
import { connectTransport } from "../adapter/transport.js";
import type { Reply, Request } from "../adapter/transport.js";
import {
  authored,
  cleanups,
  discoveryReply,
  gateway,
  other,
  peer,
  runCleanups,
} from "./adapter-gateway-fixture.js";

function lostThenDenied() {
  let sends = 0;

  return (request: Request, socket: Socket): Reply | undefined => {
    if (request.op !== "send") {
      return undefined;
    }

    sends += 1;

    if (sends === 1) {
      socket.destroy();

      return undefined;
    }

    return {
      v: 2,
      op: "result",
      rid: request.rid,
      forOp: "send",
      outcome: {
        tag: "not_admitted",
        messageId: request.message.id,
        code: "forbidden",
      },
    };
  };
}

function misbound(request: Request): Reply | undefined {
  if (request.op !== "send") {
    return undefined;
  }

  return {
    v: 2,
    op: "result",
    rid: request.rid,
    forOp: "send",
    outcome: {
      tag: "admitted",
      messageId: "f".repeat(32),
      correlation: "none",
      durable: false,
    },
  };
}

function releaseRegistration(fixture: Awaited<ReturnType<typeof gateway>>): void {
  const request = fixture.requests.find((item) => item.op === "register");
  assert(request?.op === "register");
  fixture.sendFrame({
    v: 2,
    op: "result",
    rid: request.rid,
    forOp: "register",
    outcome: { tag: "ok", value: { peer, scopeIds: ["team"] } },
  });
}

async function resultOf<A>(promise: Promise<A>): Promise<A | string> {
  try {
    return await promise;
  } catch (error) {
    return error instanceof Error ? error.message : "failure";
  }
}

function makeClient(config: Configuration): GatewayClient {
  return new GatewayClient({
    config,
    peer,
    incoming: () => {
      throw new Error("Unexpected inbound");
    },
    statusChanged: () => undefined,
  });
}

describe("public adapter transport and notice accounting", () => {
  afterEach(runCleanups);
  test("shared registration survives initiating caller cancellation", async () => {
    const fixture = await gateway(discoveryReply, true);
    const client = makeClient(fixture.config);
    cleanups.push(async () => {
      client.close();
    });
    const abort = new AbortController();

    const first = resultOf(
      client.request(
        {
          v: 2,
          op: "discover",
          rid: "a".repeat(32),
          scopeIds: ["team"],
          watch: false,
        },
        abort.signal,
      ),
    );

    await expect.poll(() => fixture.requests.length).toBe(1);

    const second = resultOf(
      client.request({
        v: 2,
        op: "discover",
        rid: "b".repeat(32),
        scopeIds: ["team"],
        watch: false,
      }),
    );

    abort.abort();
    releaseRegistration(fixture);
    await expect(first).resolves.toContain("cancelled");
    await expect(second).resolves.toMatchObject({
      forOp: "discover",
      outcome: { tag: "ok" },
    });
  });
  test("managed send preflight bounds waiters and caller cancellation and expiry leave one shared recovery", async () => {
    const fixture = await gateway(discoveryReply, true);
    const ensureGateway = vi.fn<EnsureGateway>(async () => ({ gatewaySha256: "a".repeat(64) }));
    const client = new GatewayClient({
      config: fixture.config,
      peer,
      ensureGateway,
      incoming: () => {
        throw new Error("Unexpected inbound");
      },
      statusChanged: () => undefined,
    });
    cleanups.push(async () => {
      client.close();
    });
    const controller = new AbortController();
    const deadline = performance.now() + 15_000;
    const stopped = resultOf(client.recoverForTool({ deadline, signal: controller.signal }));
    const remaining = Array.from({ length: 22 }, async () =>
      resultOf(client.recoverForTool({ deadline })),
    );
    await expect(resultOf(client.recoverForTool({ deadline }))).resolves.toContain("overloaded");
    controller.abort();
    await expect(stopped).resolves.toContain("cancelled");
    await expect.poll(() => fixture.requests.filter(({ op }) => op === "register").length).toBe(1);
    await expect(
      resultOf(client.recoverForTool({ deadline: performance.now() + 20 })),
    ).resolves.toContain("unavailable");
    const replacement = resultOf(client.recoverForTool({ deadline }));
    expect(ensureGateway).toHaveBeenCalledTimes(1);
    releaseRegistration(fixture);
    await expect(Promise.all([...remaining, replacement])).resolves.toStrictEqual(
      Array.from({ length: 23 }, () => undefined),
    );
    expect(client.status()).toMatchObject({ connected: true, operations: 0 });
  });
  test("each connection waiter honors its own deadline without cancelling registration", async () => {
    const fixture = await gateway(discoveryReply, true);
    const client = makeClient(fixture.config);
    cleanups.push(async () => {
      client.close();
    });

    const first = resultOf(
      client.request({
        v: 2,
        op: "discover",
        rid: "a".repeat(32),
        scopeIds: ["team"],
        watch: false,
      }),
    );

    await expect.poll(() => fixture.requests.length).toBe(1);

    const short = resultOf(
      client.request(
        {
          v: 2,
          op: "discover",
          rid: "b".repeat(32),
          scopeIds: ["team"],
          watch: false,
        },
        undefined,
        performance.now() + 20,
      ),
    );

    const shortOutcome = await short;
    releaseRegistration(fixture);
    await first;
    expect(shortOutcome).toContain("unavailable");
  });
  test("an initializing watch never returns a premature cached snapshot or different scopes", async () => {
    const fixture = await gateway(() => undefined);
    const client = makeClient(fixture.config);
    cleanups.push(async () => {
      client.close();
    });
    const first = client.discover(["team"], true);
    await expect
      .poll(() => fixture.requests.filter((request) => request.op === "discover").length)
      .toBe(1);
    const same = await client.discover(["team"], true);
    const different = await client.discover(["other"], true);
    const request = fixture.requests.find((item) => item.op === "discover");
    assert(request);
    const reply = discoveryReply(request);
    assert(reply);
    fixture.sendFrame(reply);
    await first;
    expect(same).toMatchObject({
      outcome: { tag: "error", code: "overloaded", resource: "watch" },
    });
    expect(different).toMatchObject({
      outcome: { tag: "error", code: "overloaded", resource: "watch" },
    });
    const ready = await client.discover(["team"], true);
    expect(ready).toMatchObject({
      outcome: {
        tag: "ok",
        value: { peers: [{ peer: other }], watching: true },
      },
    });
    await expect(client.discover(["other"], true)).resolves.toMatchObject({
      outcome: { tag: "error", code: "overloaded", resource: "watch" },
    });
  });
  test("keeps message identity and uncertainty when a lost receipt is followed by denial", async () => {
    const fixture = await gateway(lostThenDenied());

    const client = new GatewayClient({
      config: fixture.config,
      peer,
      incoming: () => {
        throw new Error("Unexpected inbound");
      },
      statusChanged: () => undefined,
    });

    cleanups.push(async () => {
      client.close();
    });
    const result = await client.send(other, "team", authored());
    expect(result.tag).toBe("unknown");
    const attempts = fixture.requests.filter((request) => request.op === "send");
    expect(attempts).toHaveLength(2);
    expect(new Set(attempts.map((request) => request.message.id)).size).toBe(1);
    expect(new Set(attempts.map((request) => request.rid)).size).toBe(2);
  });
  test("rejects a misbound admitted receipt without retrying malformed protocol", async () => {
    const fixture = await gateway(misbound);

    const client = new GatewayClient({
      config: fixture.config,
      peer,
      incoming: () => {
        throw new Error("Unexpected inbound");
      },
      statusChanged: () => undefined,
    });

    cleanups.push(async () => {
      client.close();
    });
    const result = await client.send(other, "team", authored());
    expect(result).toMatchObject({ tag: "unknown", code: "protocol_error" });
    expect(fixture.requests.filter((request) => request.op === "send")).toHaveLength(1);
  });
  test("watch events update only the live scoped snapshot and invalidation permits a fresh watch", async () => {
    const fixture = await gateway(discoveryReply);
    const client = makeClient(fixture.config);
    cleanups.push(async () => {
      client.close();
    });
    await client.discover(["team"], true);
    const request = fixture.requests.find((item) => item.op === "discover");
    assert(request);
    fixture.sendFrame({
      v: 2,
      op: "roster.event",
      rid: "f".repeat(32),
      event: { tag: "remove", peer: other },
    });
    fixture.sendFrame({
      v: 2,
      op: "roster.event",
      rid: request.rid,
      event: { tag: "remove", peer: other },
    });
    await expect
      .poll(async () => client.discover(["team"], true))
      .toMatchObject({ outcome: { value: { peers: [] } } });
    fixture.sendFrame({
      v: 2,
      op: "roster.event",
      rid: request.rid,
      event: {
        tag: "upsert",
        peer: { peer: other, label: "changed", scopeIds: ["team"] },
      },
    });
    await expect
      .poll(async () => client.discover(["team"], true))
      .toMatchObject({ outcome: { value: { peers: [{ label: "changed" }] } } });
    fixture.sendFrame({
      v: 2,
      op: "roster.event",
      rid: request.rid,
      event: { tag: "invalidated", reason: "policy_changed" },
    });
    await expect.poll(() => client.status().watching).toBe(false);
    await client.discover(["team"], true);
    expect(fixture.requests.filter((item) => item.op === "discover")).toHaveLength(2);
    expect(client.status().operations).toBe(0);
    client.close();
    await expect(client.send(other, "team", authored())).resolves.toMatchObject({
      code: "cancelled",
    });
    await expect(
      client.request({
        v: 2,
        op: "discover",
        rid: "e".repeat(32),
        scopeIds: ["team"],
        watch: false,
      }),
    ).rejects.toMatchObject({ code: "cancelled" });
  });
  test("failed watches release ownership and malformed scope events close the connection", async () => {
    const fixture = await gateway(discoveryReply);
    const client = makeClient(fixture.config);
    cleanups.push(async () => {
      client.close();
    });
    await expect(client.discover(["team"], true, AbortSignal.abort())).rejects.toMatchObject({
      code: "cancelled",
    });
    expect(client.status().watching).toBe(false);
    await client.discover(["team"], true);
    const request = fixture.requests.find((item) => item.op === "discover");
    assert(request);
    fixture.sendFrame({
      v: 2,
      op: "roster.event",
      rid: request.rid,
      event: {
        tag: "upsert",
        peer: { peer: other, label: "bad scope", scopeIds: ["private"] },
      },
    });
    await expect.poll(() => client.status().status).toBe("protocol_error");
    await expect(
      client.request(
        {
          v: 2,
          op: "discover",
          rid: "e".repeat(32),
          scopeIds: ["team"],
          watch: false,
        },
        undefined,
        performance.now() - 1,
      ),
    ).rejects.toMatchObject({ code: "unavailable" });
  });
  test("transport bounds pending slots, aborts waits, discards stale results and fails malformed frames", async () => {
    const fixture = await gateway(() => undefined, true);
    const disconnected: Array<string> = [];

    const connection = await connectTransport({
      socketPath: fixture.config.socketPath,
      deadline: performance.now() + 60_000,
      incoming: () => {
        throw new Error("unsupported");
      },
      event: () => undefined,
      disconnected: (code) => {
        disconnected.push(code);
      },
      validateReply: () => undefined,
    });

    cleanups.push(async () => {
      connection.close();
    });
    const abort = new AbortController();

    const pending = Array.from({ length: 8 }, async (_, index) =>
      resultOf(
        connection.request(
          {
            v: 2,
            op: "discover",
            rid: index.toString(16).repeat(32),
            scopeIds: ["team"],
            watch: false,
          },
          performance.now() + 60_000,
          abort.signal,
        ),
      ),
    );

    expect(connection.pendingCount()).toBe(8);
    await expect(
      connection.request({ v: 2, op: "close", rid: "a".repeat(32) }, performance.now() + 60_000),
    ).rejects.toMatchObject({ code: "overloaded", possible: false });
    abort.abort();
    await expect(Promise.all(pending)).resolves.toStrictEqual(
      Array.from({ length: 8 }, () => "Session communication cancelled"),
    );
    expect(connection.pendingCount()).toBe(0);
    await expect(
      connection.request(
        { v: 2, op: "close", rid: "a".repeat(32) },
        performance.now() + 60_000,
        AbortSignal.abort(),
      ),
    ).rejects.toMatchObject({ code: "cancelled" });
    await expect(
      connection.request({ v: 2, op: "close", rid: "a".repeat(32) }, performance.now() - 1),
    ).rejects.toMatchObject({ code: "unavailable" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });

    try {
      const unanswered = connection
        .request({ v: 2, op: "close", rid: "b".repeat(32) }, performance.now() + 10)
        .then(() => undefined, Schema.decodeUnknownSync(Schema.instanceOf(Error)));

      await expect
        .poll(() => fixture.requests.some((item) => item.rid === "b".repeat(32)))
        .toBe(true);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      vi.advanceTimersByTime(10);
      await expect(unanswered).resolves.toMatchObject({
        code: "unavailable",
        possible: true,
      });
    } finally {
      vi.useRealTimers();
    }

    fixture.sendFrame({
      v: 2,
      op: "result",
      rid: "b".repeat(32),
      forOp: "close",
      outcome: { tag: "ok", value: {} },
    });
    fixture.raw(Buffer.from([0, 0, 0, 0]));
    await expect.poll(() => disconnected).toEqual(["protocol_error"]);
    await expect(
      connection.request({ v: 2, op: "close", rid: "c".repeat(32) }, performance.now() + 60_000),
    ).rejects.toMatchObject({ code: "unavailable" });
  });
});
