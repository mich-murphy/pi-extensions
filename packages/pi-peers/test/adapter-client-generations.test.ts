import assert from "node:assert/strict";
import { createConnection } from "node:net";
import type { Socket } from "node:net";
import { afterEach, describe, expect, test, vi } from "vitest";
import { GatewayClient } from "../adapter/client.js";
import type { EnsureGateway } from "../adapter/client.js";
import { statusSummary } from "../adapter/presentation.js";
import { AdapterSession } from "../adapter/session.js";
import { ConnectionFailureError } from "../adapter/transport.js";
import type { Reply, Request } from "../adapter/transport.js";
import { encodeFrame } from "../protocol/wire.js";
import {
  cleanups,
  discoveryReply,
  gateway,
  other,
  peer,
  runCleanups,
} from "./adapter-gateway-fixture.js";

async function acceptedProbe(fixture: Awaited<ReturnType<typeof gateway>>): Promise<void> {
  const before = fixture.connections();
  const probe = createConnection(fixture.config.socketPath);
  cleanups.push(async () => {
    probe.destroy();
  });
  await expect.poll(() => fixture.connections()).toBeGreaterThan(before);
}

function registerHash(request: Request) {
  assert.equal(request.op, "register");

  if (request.op !== "register") {
    throw new Error("Expected register");
  }

  return request.expectedConfigSha256;
}

function mismatchReply(request: Request): Reply {
  assert.equal(request.op, "register");

  return {
    v: 2,
    op: "result",
    rid: request.rid,
    forOp: "register",
    outcome: { tag: "error", code: "config_mismatch" },
  };
}

function generationReply(request: Request): Reply {
  if (request.op !== "register") {
    throw new Error("Expected register");
  }

  return request.expectedConfigSha256 === "a".repeat(64)
    ? mismatchReply(request)
    : {
        v: 2,
        op: "result",
        rid: request.rid,
        forOp: "register",
        outcome: { tag: "ok", value: { peer, scopeIds: request.scopeIds } },
      };
}

function olderGatewayClose(request: Request, socket: Socket) {
  assert.equal(request.op, "register");
  assert.equal(registerHash(request), "a".repeat(64));
  socket.destroy();

  return undefined;
}

function generationEnsure(hashes: Array<string>) {
  return vi.fn<NonNullable<ConstructorParameters<typeof GatewayClient>[0]["ensureGateway"]>>(
    async () => ({ gatewaySha256: hashes.shift() ?? "a".repeat(64) }),
  );
}

async function expectFailure<Value>(pending: Promise<Value>, message: string): Promise<void> {
  await expect(pending).rejects.toThrow(message);
}

async function expectPossibleFailure<Value>(pending: Promise<Value>): Promise<void> {
  await expect(pending).rejects.toMatchObject({ possible: true });
}

function holdRegister(
  first: () => void,
  second: (value: { request: Request; socket: Socket }) => void,
) {
  return (request: Request, socket: Socket): undefined => {
    if (registerHash(request) === "a".repeat(64)) {
      first();
    } else {
      second({ request, socket });
    }

    return undefined;
  };
}

function signalDiscover(received: () => void) {
  return (request: Request): undefined => {
    if (request.op === "discover") {
      received();
    }

    return undefined;
  };
}

const discover: Request = {
  v: 2,
  op: "discover",
  rid: "f".repeat(32),
  scopeIds: ["team"],
  watch: false,
};

const olderGatewayAnswers = [
  [
    "closes the connection",
    (_request: Request, socket: Socket) => {
      socket.destroy();
    },
    async () => undefined,
  ],
  [
    "answers in wire v1",
    (request: Request, socket: Socket) => {
      const body = Buffer.from(
        JSON.stringify({
          v: 1,
          op: "result",
          rid: request.rid,
          forOp: "register",
          outcome: { tag: "error", code: "forbidden" },
        }),
      );

      const prefix = Buffer.alloc(4);
      prefix.writeUInt32BE(body.length);
      socket.write(Buffer.concat([prefix, body]));
    },
    undefined,
  ],
] as const;

describe("an older gateway still running", () => {
  test.each(olderGatewayAnswers)(
    "a register it %s says the gateway is older and to restart it with Setup",
    async (_name, answer, backoff) => {
      const fixture = await gateway((request, socket) => {
        answer(request, socket);

        return undefined;
      }, true);

      const session = new AdapterSession(
        fixture.config,
        peer,
        { sendMessage: () => undefined, getActiveTools: () => ["peers_take"] },
        () => undefined,
        () => undefined,
        undefined,
        backoff,
      );

      cleanups.push(async () => {
        session.close();
      });
      await expect(session.reconnect()).rejects.toThrow("Session communication");
      expect(session.status().status).toBe("gateway_outdated");
      const summary = statusSummary(session.status(), "enabled", { inMenu: true });
      expect(summary.headline).toBe("The running gateway is an older version");
      expect(summary.next).toBe("Choose Setup to restart it.");
      expect(fixture.requests.filter((request) => request.op === "gateway.restart")).toHaveLength(
        0,
      );
    },
  );
});

describe("public adapter transport and notice accounting", () => {
  afterEach(runCleanups);
  test.each([
    ["undefined", undefined],
    ["null", null],
    ["an empty object", {}],
    ["an undefined digest", { gatewaySha256: undefined }],
    ["an uppercase digest", { gatewaySha256: "A".repeat(64) }],
    ["a short digest", { gatewaySha256: "a".repeat(63) }],
    ["a numeric digest", { gatewaySha256: 123 }],
  ] as const)(
    "a supplied ensure returning malformed snapshot (%s) fails before any connection or register",
    async (_label, value) => {
      const fixture = await gateway(() => undefined);

      const client = new GatewayClient({
        config: fixture.config,
        peer,
        ensureGateway: async () => value,
        incoming: () => {
          throw new Error("Unexpected request");
        },
        statusChanged: () => undefined,
      });

      try {
        await expect(client.reconnect()).rejects.toThrow("protocol_error");
        expect(fixture.connections()).toBe(0);
        expect(fixture.requests).toHaveLength(0);
        expect(client.status()).toMatchObject({
          connected: false,
          status: "activation_unconfirmed",
          scopes: [],
        });
      } finally {
        client.close();
      }
    },
  );
  test("reviewed-control fresh reconnect cannot return the still-open old registration and coalesces callers", async () => {
    const fixture = await gateway(() => undefined);
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<{ gatewaySha256: string }>();

    const ensureGateway = vi
      .fn<EnsureGateway>()
      .mockResolvedValueOnce({ gatewaySha256: "a".repeat(64) })
      .mockImplementation(async () => {
        entered.resolve(undefined);

        return release.promise;
      });

    const session = new AdapterSession(
      fixture.config,
      peer,
      { sendMessage: () => undefined, getActiveTools: () => ["peers_take"] },
      () => undefined,
      () => undefined,
      ensureGateway,
    );

    try {
      await session.reconnect();
      const state = session.state;
      expect(session.status().connected).toBe(true);
      let completed = false;

      const fresh = session.reconnect(true).then(() => {
        completed = true;

        return undefined;
      });

      await entered.promise;
      const concurrent = [session.reconnect(), session.reconnect(), session.reconnect()];
      expect(completed).toBe(false);
      expect(session.status()).toMatchObject({ connected: false, scopes: [] });
      expect(fixture.requests).toHaveLength(1);
      release.resolve({ gatewaySha256: "b".repeat(64) });
      await Promise.all([fresh, ...concurrent]);
      expect(ensureGateway).toHaveBeenCalledTimes(2);
      expect(fixture.connections()).toBe(2);
      expect(fixture.requests.map(registerHash)).toStrictEqual(["a".repeat(64), "b".repeat(64)]);
      expect(fixture.requests).toStrictEqual([
        expect.objectContaining({ runtimeNonce: peer.runtimeNonce, sessionId: peer.sessionId }),
        expect.objectContaining({ runtimeNonce: peer.runtimeNonce, sessionId: peer.sessionId }),
      ]);
      expect(session.state).toBe(state);
      await session.reconnect();
      expect(ensureGateway).toHaveBeenCalledTimes(2);
    } finally {
      session.close();
    }
  });
  test("a second explicit fresh boundary cancels the first fresh episode and requires its newer metadata", async () => {
    const fixture = await gateway(() => undefined);
    const firstFresh = Promise.withResolvers<{ gatewaySha256: string }>();
    const secondFresh = Promise.withResolvers<{ gatewaySha256: string }>();
    const entered = Promise.withResolvers<undefined>();

    const ensureGateway = vi
      .fn<EnsureGateway>()
      .mockResolvedValueOnce({ gatewaySha256: "a".repeat(64) })
      .mockImplementationOnce(async () => firstFresh.promise)
      .mockImplementation(async () => {
        entered.resolve(undefined);

        return secondFresh.promise;
      });

    const client = new GatewayClient({
      config: fixture.config,
      peer,
      ensureGateway,
      incoming: () => {
        throw new Error("Unexpected request");
      },
      statusChanged: () => undefined,
    });

    try {
      await client.reconnect();
      const superseded = expectFailure(client.reconnect(undefined, true), "cancelled");
      let completed = false;

      const latest = client.reconnect(undefined, true).then(() => {
        completed = true;

        return undefined;
      });

      await entered.promise;
      await superseded;
      firstFresh.resolve({ gatewaySha256: "b".repeat(64) });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(completed).toBe(false);
      expect(client.status()).toMatchObject({ connected: false, scopes: [] });
      expect(fixture.requests.map(registerHash)).toStrictEqual(["a".repeat(64)]);
      const passive = client.reconnect();
      secondFresh.resolve({ gatewaySha256: "c".repeat(64) });
      await Promise.all([latest, passive]);
      expect(fixture.requests.map(registerHash)).toStrictEqual(["a".repeat(64), "c".repeat(64)]);
      expect(ensureGateway).toHaveBeenCalledTimes(3);
      expect(client.status().connected).toBe(true);
    } finally {
      client.close();
    }
  });
  test("fresh registration mismatch stays pending after exactly six guarded attempts, never old success", async () => {
    const reply = vi
      .fn<(request: Request) => Reply | undefined>()
      .mockImplementationOnce(generationReply)
      .mockImplementation(mismatchReply);

    const fixture = await gateway(reply, true);

    const ensureGateway = generationEnsure([
      "b".repeat(64),
      ...Array.from({ length: 6 }, () => "a".repeat(64)),
    ]);

    const client = new GatewayClient({
      config: fixture.config,
      peer,
      ensureGateway,
      delay: async () => undefined,
      incoming: () => {
        throw new Error("Unexpected request");
      },
      statusChanged: () => undefined,
    });

    try {
      await client.reconnect();
      await expect(client.reconnect(undefined, true)).rejects.toThrow("unavailable");
      expect(ensureGateway).toHaveBeenCalledTimes(7);
      expect(fixture.requests.map(registerHash)).toStrictEqual([
        "b".repeat(64),
        ...Array.from({ length: 6 }, () => "a".repeat(64)),
      ]);
      expect(client.status()).toMatchObject({
        connected: false,
        scopes: [],
        status: "activation_pending",
      });
    } finally {
      client.close();
    }
  });
  test("fresh reconnect fences an in-flight ensure and its stale finally cannot clear the new attempt", async () => {
    const fixture = await gateway(() => undefined);
    const old = Promise.withResolvers<{ gatewaySha256: string }>();
    const next = Promise.withResolvers<{ gatewaySha256: string }>();
    const entered = Promise.withResolvers<undefined>();

    const ensureGateway = vi
      .fn<EnsureGateway>()
      .mockImplementationOnce(async () => old.promise)
      .mockImplementation(async () => {
        entered.resolve(undefined);

        return next.promise;
      });

    const statusChanged = vi.fn<() => void>();

    const client = new GatewayClient({
      config: fixture.config,
      peer,
      ensureGateway,
      incoming: () => {
        throw new Error("Unexpected request");
      },
      statusChanged,
    });

    try {
      const prior = expectFailure(client.reconnect(), "cancelled");
      const fresh = client.reconnect(undefined, true);
      await entered.promise;
      await prior;
      old.reject(new Error("stale metadata failure"));
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(statusChanged).toHaveBeenCalledTimes(1);

      const tool = client.request({
        v: 2,
        op: "discover",
        rid: "f".repeat(32),
        scopeIds: ["team"],
        watch: false,
      });

      const toolResult = expectFailure(tool, "cancelled");
      next.resolve({ gatewaySha256: "b".repeat(64) });
      await fresh;
      expect(ensureGateway).toHaveBeenCalledTimes(2);
      expect(
        fixture.requests
          .filter((request) => request.op === "register")
          .map((request) => registerHash(request)),
      ).toStrictEqual(["b".repeat(64)]);
      client.close();
      await toolResult;
      expect(client.status().connected).toBe(false);
    } finally {
      client.close();
    }
  });
  test("a waiting reconnect is joined, then cancelled by a reviewed one that no request can bypass", async () => {
    const fixture = await gateway(() => undefined);
    const waits: Array<() => void> = [];

    const ensureGateway = vi
      .fn<EnsureGateway>()
      .mockRejectedValueOnce(new ConnectionFailureError("unavailable", false))
      .mockRejectedValueOnce(new ConnectionFailureError("unavailable", false))
      .mockResolvedValue({ gatewaySha256: "b".repeat(64) });

    const client = new GatewayClient({
      config: fixture.config,
      peer,
      ensureGateway,
      delay: async (_milliseconds, signal) =>
        new Promise<void>((resolve, reject) => {
          waits.push(resolve);
          signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
      incoming: () => {
        throw new Error("Unexpected request");
      },
      statusChanged: () => undefined,
    });

    try {
      const prior = expectFailure(client.reconnect(), "cancelled");
      await expect.poll(() => waits.length).toBe(1);
      const joined = expectFailure(client.reconnect(), "cancelled");
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(ensureGateway).toHaveBeenCalledTimes(1);
      const reviewed = client.reconnect(undefined, true, "b".repeat(64));
      await Promise.all([prior, joined]);
      await expect.poll(() => waits.length).toBe(2);
      const tool = expectFailure(client.request(discover), "cancelled");
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(ensureGateway).toHaveBeenCalledTimes(2);
      waits.at(-1)?.();
      await reviewed;
      expect(client.status().connected).toBe(true);
      await expect.poll(() => fixture.requests.map(({ op }) => op)).toContain("discover");
      client.close();
      await tool;
    } finally {
      client.close();
    }
  });
  test("closing the client drops a connection still waiting for its register reply", async () => {
    const held = Promise.withResolvers<Socket>();

    const fixture = await gateway((_request, socket) => {
      held.resolve(socket);

      return undefined;
    }, true);

    const client = new GatewayClient({
      config: fixture.config,
      peer,
      incoming: () => {
        throw new Error("Unexpected request");
      },
      statusChanged: () => undefined,
    });

    try {
      const pending = expectFailure(client.reconnect(), "cancelled");
      const socket = await held.promise;
      client.close();
      await pending;
      await expect.poll(() => socket.destroyed).toBe(true);
    } finally {
      client.close();
    }
  });
  test("a fresh reconnect cancels a request still waiting for the setup it replaces", async () => {
    const fixture = await gateway(() => undefined);
    const stale = Promise.withResolvers<{ gatewaySha256: string }>();
    const held = Promise.withResolvers<{ gatewaySha256: string }>();

    const ensureGateway = vi
      .fn<EnsureGateway>()
      .mockImplementationOnce(async () => stale.promise)
      .mockImplementationOnce(async () => held.promise)
      .mockResolvedValue({ gatewaySha256: "b".repeat(64) });

    const client = new GatewayClient({
      config: fixture.config,
      peer,
      ensureGateway,
      incoming: () => {
        throw new Error("Unexpected request");
      },
      statusChanged: () => undefined,
    });

    try {
      const first = expectFailure(client.reconnect(), "cancelled");
      const second = expectFailure(client.reconnect(undefined, true), "cancelled");
      stale.reject(new Error("stale metadata failure"));
      await first;
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      const tool = expectFailure(client.request(discover), "cancelled");
      const latest = client.reconnect(undefined, true);
      await Promise.all([second, tool, latest]);
      expect(client.status().connected).toBe(true);
    } finally {
      client.close();
    }
  });
  test("fresh reconnect cancels a pending register and stale disconnect/finally cannot disturb its successor", async () => {
    const first = Promise.withResolvers<undefined>();
    const second = Promise.withResolvers<{ request: Request; socket: Socket }>();

    const fixture = await gateway(
      holdRegister(() => {
        first.resolve(undefined);
      }, second.resolve),
      true,
    );

    const ensureGateway = generationEnsure(["a".repeat(64), "b".repeat(64)]);

    const client = new GatewayClient({
      config: fixture.config,
      peer,
      ensureGateway,
      incoming: () => {
        throw new Error("Unexpected request");
      },
      statusChanged: () => undefined,
    });

    try {
      const prior = expectFailure(client.reconnect(), "cancelled");
      await first.promise;
      const fresh = client.reconnect(undefined, true);
      const registration = await second.promise;
      await prior;
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      const concurrent = client.reconnect();
      expect(client.status()).toMatchObject({
        connected: false,
        scopes: [],
        status: "disconnected",
      });
      const reply = generationReply(registration.request);
      assert.notEqual(reply, undefined);
      registration.socket.write(encodeFrame(reply, "adapter-delivery"));
      await Promise.all([fresh, concurrent]);
      expect(client.status()).toMatchObject({ connected: true, scopes: ["team"] });
      expect(ensureGateway).toHaveBeenCalledTimes(2);
      expect(fixture.requests.map(registerHash)).toStrictEqual(["a".repeat(64), "b".repeat(64)]);
    } finally {
      client.close();
    }
  });
  test.each([true, false])(
    "old discover failure (watch=%s) cannot clear a new generation's watch/cache",
    async (watch) => {
      const entered = Promise.withResolvers<undefined>();

      const handler = vi
        .fn<(request: Request) => Reply | undefined>()
        .mockImplementationOnce(() => {
          entered.resolve(undefined);

          return undefined;
        })
        .mockImplementation(discoveryReply);

      const fixture = await gateway(handler);
      const ensureGateway = generationEnsure(["a".repeat(64), "b".repeat(64)]);

      const client = new GatewayClient({
        config: fixture.config,
        peer,
        ensureGateway,
        incoming: () => {
          throw new Error("Unexpected request");
        },
        statusChanged: () => undefined,
      });

      try {
        await client.reconnect();
        const old = expectFailure(client.discover(["team"], watch), "cancelled");
        await entered.promise;
        const fresh = client.reconnect(undefined, true);
        const latest = client.discover(["team"], true);
        await old;
        await fresh;
        await expect(latest).resolves.toMatchObject({
          outcome: { tag: "ok", value: { peers: [{ peer: other }], watching: true } },
        });
        expect(client.status().watching).toBe(true);
        const requests = fixture.requests.length;
        await expect(client.discover(["team"], true)).resolves.toMatchObject({
          outcome: { tag: "ok", value: { peers: [{ peer: other }], watching: true } },
        });
        expect(fixture.requests).toHaveLength(requests);
        expect(ensureGateway).toHaveBeenCalledTimes(2);
      } finally {
        client.close();
      }
    },
  );
  test("a fresh fence publishes only disconnected: the old transport's synchronous disconnect callback is already stale", async () => {
    const fixture = await gateway(() => undefined);
    const held = Promise.withResolvers<{ gatewaySha256: string }>();

    const ensureGateway = vi
      .fn<EnsureGateway>()
      .mockResolvedValueOnce({ gatewaySha256: "a".repeat(64) })
      .mockImplementation(async () => held.promise);

    const published: Array<string> = [];

    const client: GatewayClient = new GatewayClient({
      config: fixture.config,
      peer,
      ensureGateway,
      incoming: () => {
        throw new Error("Unexpected request");
      },
      statusChanged: () => {
        published.push(client.status().status);
      },
    });

    try {
      await client.reconnect();
      published.length = 0;
      const fresh = expectFailure(client.reconnect(undefined, true), "cancelled");
      expect(published).toStrictEqual(["disconnected"]);
      client.close();
      await fresh;
    } finally {
      client.close();
    }
  });
  test("lifetime close fences a late successful ensure before any socket or status publication", async () => {
    const fixture = await gateway(() => undefined);
    const pending = Promise.withResolvers<{ gatewaySha256: string }>();
    const ensureGateway = vi.fn<EnsureGateway>(async () => pending.promise);
    const statusChanged = vi.fn<() => void>();

    const client = new GatewayClient({
      config: fixture.config,
      peer,
      ensureGateway,
      incoming: () => {
        throw new Error("Unexpected request");
      },
      statusChanged,
    });

    const result = expectFailure(client.reconnect(), "cancelled");
    client.close();
    const notifications = statusChanged.mock.calls.length;
    pending.resolve({ gatewaySha256: "a".repeat(64) });
    await result;
    await acceptedProbe(fixture);
    expect(fixture.connections()).toBe(1);
    expect(fixture.requests).toHaveLength(0);
    expect(statusChanged).toHaveBeenCalledTimes(notifications);
    expect(client.status()).toMatchObject({ connected: false, scopes: [] });
  });
  test("fresh metadata refusal disconnects old trust and does not replay uncertain application work", async () => {
    const received = Promise.withResolvers<undefined>();

    const fixture = await gateway(
      signalDiscover(() => {
        received.resolve(undefined);
      }),
    );

    const ensureGateway = vi
      .fn<EnsureGateway>()
      .mockResolvedValue({ gatewaySha256: "a".repeat(64) });

    const client = new GatewayClient({
      config: fixture.config,
      peer,
      ensureGateway,
      incoming: () => {
        throw new Error("Unexpected request");
      },
      statusChanged: () => undefined,
    });

    try {
      await client.reconnect();

      const work = expectPossibleFailure(
        client.request({
          v: 2,
          op: "discover",
          rid: "e".repeat(32),
          scopeIds: ["team"],
          watch: false,
        }),
      );

      await received.promise;
      ensureGateway.mockRejectedValue(new Error("narrowed grants incompatible"));
      await expect(client.reconnect(undefined, true)).rejects.toThrow(
        "narrowed grants incompatible",
      );
      await work;
      expect(client.status()).toMatchObject({
        connected: false,
        scopes: [],
        status: "activation_unconfirmed",
      });
      expect(fixture.requests.map((request) => request.op)).toStrictEqual(["register", "discover"]);
      expect(ensureGateway).toHaveBeenCalledTimes(2);
    } finally {
      client.close();
    }
  });
  test("manual registration omits a generation fingerprint", async () => {
    const fixture = await gateway(() => undefined);

    const client = new GatewayClient({
      config: fixture.config,
      peer,
      incoming: () => {
        throw new Error("Unexpected request");
      },
      statusChanged: () => undefined,
    });

    try {
      await client.reconnect();
      expect(fixture.requests).toHaveLength(1);
      expect(fixture.requests[0]).not.toHaveProperty("expectedConfigSha256");
    } finally {
      client.close();
    }
  });
  test("each bounded connection attempt uses only its own ensure snapshot hash", async () => {
    const hashes = ["a".repeat(64), "b".repeat(64)];
    const fixture = await gateway(generationReply, true);
    const ensureGateway = generationEnsure(hashes);

    const client = new GatewayClient({
      config: fixture.config,
      peer,
      ensureGateway,
      incoming: () => {
        throw new Error("Unexpected request");
      },
      statusChanged: () => undefined,
    });

    try {
      await client.reconnect();
      expect(ensureGateway).toHaveBeenCalledTimes(2);
      expect(fixture.requests.map(registerHash)).toStrictEqual(["a".repeat(64), "b".repeat(64)]);
      expect(client.status()).toMatchObject({
        connected: true,
        status: "connected",
        scopes: ["team"],
      });
    } finally {
      client.close();
    }
  });
  test("generation mismatch exhausts one bounded episode with distinct pending status and no control replay", async () => {
    const fixture = await gateway(mismatchReply, true);
    const ensureGateway = generationEnsure(["a".repeat(64)]);

    const client = new GatewayClient({
      config: fixture.config,
      peer,
      ensureGateway,
      delay: async () => undefined,
      incoming: () => {
        throw new Error("Unexpected request");
      },
      statusChanged: () => undefined,
    });

    try {
      await expect(client.reconnect()).rejects.toThrow("unavailable");
      expect(ensureGateway).toHaveBeenCalledTimes(6);
      expect(fixture.requests.map((request) => request.op)).toStrictEqual(
        Array.from({ length: 6 }, () => "register"),
      );
      expect(client.status()).toMatchObject({
        connected: false,
        status: "activation_pending",
        scopes: [],
      });
    } finally {
      client.close();
    }
  });
  test("an older gateway closing guarded register is reported as outdated and never triggers unguarded fallback or passive control", async () => {
    const fixture = await gateway(olderGatewayClose, true);
    const ensureGateway = generationEnsure(["a".repeat(64)]);

    const client = new GatewayClient({
      config: fixture.config,
      peer,
      ensureGateway,
      delay: async () => undefined,
      incoming: () => {
        throw new Error("Unexpected request");
      },
      statusChanged: () => undefined,
    });

    try {
      await expect(client.reconnect()).rejects.toThrow("unavailable");
      expect(ensureGateway).toHaveBeenCalledTimes(6);
      expect(fixture.requests.map(registerHash)).toStrictEqual(
        Array.from({ length: 6 }, () => "a".repeat(64)),
      );
      expect(client.status()).toMatchObject({
        connected: false,
        status: "gateway_outdated",
        scopes: [],
      });
    } finally {
      client.close();
    }
  });
});
