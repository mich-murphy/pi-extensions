import { describe, expect, test, vi } from "vitest";
import type { EnsureGateway } from "../adapter/client.js";
import { statusSummary } from "../adapter/presentation.js";
import { adapterSession } from "./support/adapter-session.js";
import { testClock } from "./support/clock.js";
import { config, frameBytes, peer } from "./support/frames.js";
import { journal } from "./support/journal.js";
import { sandbox } from "./support/sandbox.js";
import { wirePeer } from "./support/unix-gateway.js";

const A = "a".repeat(64);
const B = "b".repeat(64);
const mismatch = { tag: "error", code: "config_mismatch" } as const;
const team = { tag: "ok", value: { peer: peer(), scopeIds: ["team"] } } as const;
const retryDelays = [100, 200, 400, 800, 1600];

function observe<T extends Promise<unknown>>(work: T) {
  void work.catch(() => undefined);
  return { done: work };
}

async function fixture(ensureGateway?: EnsureGateway) {
  const box = await sandbox();
  const gateway = await wirePeer(box);
  const clock = testClock();
  const delays = journal<number>();
  const host = adapterSession({
    config: config({ socketPath: gateway.socketPath }),
    ensureGateway,
    delay: async (ms, signal) => {
      delays.record(ms);
      return clock.delay(ms, signal);
    },
  });
  return { ...host, gateway, clock, delays };
}

function registerTrace(gateway: Awaited<ReturnType<typeof wirePeer>>) {
  return gateway.frames.map(({ frame: { rid, ...shape } }) => {
    expect(rid).toMatch(/^[0-9a-f]{32}$/u);
    return shape;
  });
}

const registration = {
  v: 2,
  op: "register",
  sessionId: "me",
  runtimeNonce: "a".repeat(32),
  label: "Pi",
  scopeIds: ["team"],
};

const guarded = (expectedConfigSha256: string) => ({ ...registration, expectedConfigSha256 });

async function advanceRetry(f: Awaited<ReturnType<typeof fixture>>, i: number, ms: number) {
  await expect(f.delays.at(i)).resolves.toBe(ms);
  const count = f.gateway.connections.length;
  await f.clock.advance(ms - 1);
  expect(f.gateway.connections).toHaveLength(count);
  await f.clock.advance(1);
}

function expectOffline(session: ReturnType<typeof adapterSession>["session"], status: string) {
  expect(session.status()).toMatchObject({ status, connected: false, scopes: [] });
  expect([...session.client.effectiveScopes()]).toStrictEqual([]);
  expect(session.client.registeredConfigSha256()).toBeUndefined();
}

describe("registration and retry policy", () => {
  test("manual registration omits the managed digest", async () => {
    const { session, gateway, statuses } = await fixture();
    const pending = observe(session.reconnect()).done;
    const register = await gateway.registration(0);
    expect(registerTrace(gateway)).toStrictEqual([registration]);
    expectOffline(session, "disconnected");
    register.reply(team);
    await expect(pending).resolves.toBeUndefined();
    expect(session.status()).toMatchObject({ connected: true, scopes: ["team"], operations: 0 });
    expect(session.client.registeredConfigSha256()).toBeUndefined();
    expect(statuses.items).toStrictEqual(["peers ✓"]);
  });

  test("never publishes a closed registration and reconnects after a coalesced bad frame", async () => {
    const f = await fixture(async () => ({ gatewaySha256: A }));
    const pending = observe(f.session.reconnect()).done;
    const first = await f.gateway.registration(0);
    first.connection.feed(
      Buffer.concat([
        frameBytes({ v: 2, op: "result", rid: first.frame.rid, forOp: "register", outcome: team }),
        frameBytes('{"v":2,"op":"invalid"}'),
      ]),
    );
    await first.connection.closed;
    expect(f.statuses.items).not.toContain("peers ✓");
    expect(f.session.status()).toMatchObject({ connected: false, scopes: [] });
    await advanceRetry(f, 0, 100);
    const next = await f.gateway.registration(1);
    next.reply(team);
    await pending;
    expect(f.statuses.items.at(-1)).toBe("peers ✓");
    expect(f.session.client.connectionWitness()?.()).toBe(true);
  });

  test.each([
    ["undefined", undefined],
    ["null", null],
    ["empty", {}],
    ["missing hash", { gatewaySha256: undefined }],
    ["uppercase", { gatewaySha256: "A".repeat(64) }],
    ["short", { gatewaySha256: "a".repeat(63) }],
    ["overlong prefix", { gatewaySha256: `x${A}` }],
    ["overlong suffix", { gatewaySha256: `${A}x` }],
    ["numeric", { gatewaySha256: 123 }],
  ] as const)("refuses %s managed metadata before opening a socket", async (_label, snapshot) => {
    const ensure = vi.fn<EnsureGateway>().mockResolvedValue(snapshot);
    const { session, gateway, statuses, delays } = await fixture(ensure);
    await expect(session.reconnect()).rejects.toMatchObject({
      code: "protocol_error",
      possible: false,
    });
    expectOffline(session, "activation_unconfirmed");
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(gateway.connections).toStrictEqual([]);
    expect(gateway.frames).toStrictEqual([]);
    expect(delays.items).toStrictEqual([]);
    expect(statuses.items).toStrictEqual(["peers ! activation pending"]);
  });

  test("rereads managed metadata on mismatch and publishes scopes only after the latest admission", async () => {
    const ensure = vi
      .fn<EnsureGateway>()
      .mockResolvedValueOnce({ gatewaySha256: A })
      .mockResolvedValueOnce({ gatewaySha256: B });
    const f = await fixture(ensure);
    const pending = observe(f.session.reconnect()).done;
    const first = await f.gateway.registration(0);
    expectOffline(f.session, "disconnected");
    first.reply(mismatch);
    await advanceRetry(f, 0, 100);
    const second = await f.gateway.registration(1);
    expectOffline(f.session, "activation_pending");
    expect(f.statuses.items).not.toContain("peers ✓");
    expect(registerTrace(f.gateway)).toStrictEqual([guarded(A), guarded(B)]);
    expect(second.frame.rid).not.toBe(first.frame.rid);
    second.reply(team);
    await expect(pending).resolves.toBeUndefined();
    expect(f.session.client.registeredConfigSha256()).toBe(B);
    expect(f.session.status()).toMatchObject({
      status: "connected",
      connected: true,
      scopes: ["team"],
      operations: 0,
    });
    expect(ensure.mock.calls.map(([deadline]) => deadline)).toStrictEqual([6000, 6100]);
    expect(f.statuses.items.at(-1)).toBe("peers ✓");
  });

  test.each([
    {
      kind: "ordinary without prior admission",
      prepare: async (
        _f: Awaited<ReturnType<typeof fixture>>,
        _ensure: ReturnType<typeof vi.fn<EnsureGateway>>,
      ) => ({ offset: 0, trace: [], fresh: false }),
    },
    {
      kind: "fresh after prior admission",
      prepare: async (
        f: Awaited<ReturnType<typeof fixture>>,
        ensure: ReturnType<typeof vi.fn<EnsureGateway>>,
      ) => {
        ensure.mockResolvedValueOnce({ gatewaySha256: B });
        const opening = observe(f.session.reconnect()).done;
        const first = await f.gateway.registration(0);
        first.reply(team);
        await opening;
        expect(f.session.client.registeredConfigSha256()).toBe(B);
        return { offset: 1, trace: [guarded(B)], fresh: true };
      },
    },
  ])("six persistent mismatches end an unpinned episode that starts $kind", async ({ prepare }) => {
    const ensure = vi.fn<EnsureGateway>().mockResolvedValue({ gatewaySha256: A });
    const f = await fixture(ensure);
    const { offset, trace, fresh } = await prepare(f, ensure);
    const statusStart = f.statuses.items.length;
    const pending = observe(f.session.reconnect(fresh)).done;
    for (const [i, ms] of retryDelays.entries()) {
      const register = await f.gateway.registration(offset + i);
      expect(register.frame.expectedConfigSha256).toBe(A);
      register.reply(mismatch);
      await advanceRetry(f, i, ms);
    }
    const last = await f.gateway.registration(offset + 5);
    last.reply(mismatch);
    await expect(pending).rejects.toMatchObject({ code: "unavailable", possible: false });
    expectOffline(f.session, "activation_pending");
    expect(registerTrace(f.gateway)).toStrictEqual([
      ...trace,
      ...Array.from({ length: 6 }, () => guarded(A)),
    ]);
    expect(f.gateway.connections).toHaveLength(offset + 6);
    expect(ensure).toHaveBeenCalledTimes(offset + 6);
    expect(ensure.mock.calls.slice(offset).map(([deadline]) => deadline)).toStrictEqual([
      6000, 6100, 6300, 6700, 7500, 9100,
    ]);
    expect(f.delays.items).toStrictEqual(retryDelays);
    expect(f.statuses.items.slice(statusStart)).not.toContain("peers ✓");
  });

  test("a reviewed mismatch does not retry the saved digest or reuse previous admission", async () => {
    const ensure = vi.fn<EnsureGateway>().mockResolvedValue({ gatewaySha256: B });
    const { session, gateway, delays } = await fixture(ensure);
    const initial = observe(session.reconnect()).done;
    const first = await gateway.registration(0);
    first.reply(team);
    await initial;
    expect(session.client.registeredConfigSha256()).toBe(B);
    const reviewed = observe(session.reconnect(true, A)).done;
    const rejected = await gateway.registration(1);
    rejected.reply(mismatch);
    await expect(reviewed).rejects.toMatchObject({ code: "unavailable", possible: false });
    expectOffline(session, "activation_pending");
    expect(registerTrace(gateway)).toStrictEqual([guarded(B), guarded(A)]);
    expect(ensure).toHaveBeenCalledTimes(2);
    expect(delays.items).toStrictEqual([]);
  });

  test("a silent registration expires at five seconds and reconnect stops after its episode deadline", async () => {
    const ensure = vi.fn<EnsureGateway>().mockResolvedValue({ gatewaySha256: A });
    const f = await fixture(ensure);
    const pending = observe(f.session.reconnect()).done;
    const first = await f.gateway.registration(0);
    await f.clock.advance(4999);
    expect(f.delays.items).toStrictEqual([]);
    await f.clock.advance(1);
    await expect(f.delays.at(0)).resolves.toBe(100);
    await first.connection.closed;
    await f.clock.advance(100);
    const second = await f.gateway.registration(1);
    f.clock.jumpMonotonic(55_000);
    second.reply({ tag: "error", code: "unavailable" });
    await expect(pending).rejects.toMatchObject({ code: "unavailable", possible: false });
    expect(registerTrace(f.gateway)).toStrictEqual([guarded(A), guarded(A)]);
    expect(f.delays.items).toStrictEqual([100]);
  });

  test("an old gateway closing on registration exhausts only guarded attempts", async () => {
    const ensure = vi.fn<EnsureGateway>().mockResolvedValue({ gatewaySha256: A });
    const f = await fixture(ensure);
    const pending = observe(f.session.reconnect()).done;
    for (const [i, ms] of retryDelays.entries()) {
      const attempt = await f.gateway.registration(i);
      await attempt.connection.close();
      await advanceRetry(f, i, ms);
    }
    const last = await f.gateway.registration(5);
    await last.connection.close();
    await expect(pending).rejects.toThrow("Session communication unavailable");
    expectOffline(f.session, "gateway_outdated");
    expect(registerTrace(f.gateway)).toStrictEqual(Array.from({ length: 6 }, () => guarded(A)));
    expect(ensure).toHaveBeenCalledTimes(6);
  });

  test("a version-one registration result reports an old gateway without retrying", async () => {
    const { session, gateway, delays } = await fixture(async () => ({ gatewaySha256: A }));
    const pending = observe(session.reconnect()).done;
    const { frame, connection } = await gateway.registration(0);
    connection.feed(
      frameBytes(
        JSON.stringify({
          v: 1,
          op: "result",
          rid: frame.rid,
          forOp: "register",
          outcome: { tag: "error", code: "forbidden" },
        }),
      ),
    );
    await expect(pending).rejects.toThrow("Session communication protocol_error");
    expectOffline(session, "gateway_outdated");
    expect(statusSummary(session.status(), "enabled", { inMenu: true })).toMatchObject({
      headline: "The running gateway is an older version",
      next: "Choose Setup to restart it.",
    });
    expect(registerTrace(gateway)).toStrictEqual([guarded(A)]);
    expect(delays.items).toStrictEqual([]);
  });

  test("an absent listener is not reported as an older gateway", async () => {
    const f = await fixture(async () => ({ gatewaySha256: A }));
    await f.gateway.close();
    const pending = observe(f.session.reconnect()).done;
    for (const [i, ms] of retryDelays.entries()) {
      await advanceRetry(f, i, ms);
    }
    await expect(pending).rejects.toThrow("Session communication unavailable");
    expectOffline(f.session, "disconnected");
    expect(f.gateway.connections).toStrictEqual([]);
    expect(f.statuses.items).toStrictEqual([]);
  });
});
