import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import peers from "../../../pi-peers/index.js";
import { registerRetry } from "../../../pi-retry/retry";
import { fakeGateway } from "./fake-gateway";
import { realSession } from "./real-session";
import type { Factory } from "./real-session";

type Name = "retry" | "peers";

const cleanups: Array<() => void | Promise<void>> = [];

async function failedTurnWithPeerMessage(order: ReadonlyArray<Name>) {
  const gateway = await fakeGateway("alpha");
  const dir = mkdtempSync(join(tmpdir(), "contract-agent-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  writeFileSync(
    join(dir, "pi-peers.json"),
    JSON.stringify({
      machineId: "alpha",
      socketPath: gateway.socketPath,
      scopeIds: ["team"],
      label: "test",
      policies: [{ machineId: "beta", scopeId: "team", permissions: ["discover", "push"] }],
    }),
  );

  const ticks: Array<() => void> = [];
  let clock = 0;
  let pendingTimers = 0;

  const factories: Record<Name, Factory> = {
    retry: (pi) => {
      registerRetry(pi, {
        now: () => clock,
        every: (_interval, tick) => {
          pendingTimers += 1;
          ticks.push(tick);

          return () => {
            pendingTimers -= 1;
          };
        },
        monotonicNow: () => clock,
        random: () => 0.5,
        after: (delay, fire) => {
          pendingTimers += 1;
          ticks.push(() => {
            clock += delay;
            fire();
          });

          return () => {
            pendingTimers -= 1;
          };
        },
        formatTime: String,
        writeStderr: () => undefined,
      });
    },
    peers,
  };

  const deliverThenFail = async () => {
    const to = gateway.registered();

    if (to === undefined) {
      throw new Error("pi-peers did not register");
    }

    gateway.send({
      v: 2,
      op: "deliver",
      rid: "4".repeat(32),
      from: { machineId: "beta", sessionId: "sender", runtimeNonce: "2".repeat(32) },
      to,
      scopeId: "team",
      budgetMs: 15_000,
      message: { id: "3".repeat(32), kind: "update", content: "hello", format: "text" },
    });
    await vi.waitFor(() => {
      expect(gateway.admitted()).toBe(1);
    });

    return { stopReason: "error" as const, errorMessage: "overloaded", content: [] };
  };

  const host = await realSession({
    dir,
    factories: order.map((name) => factories[name]),
    steps: [deliverThenFail],
  });

  cleanups.push(async () => {
    await host.dispose();
    await gateway.close();

    if (previous === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previous;
    }

    rmSync(dir, { recursive: true, force: true });
  });
  await vi.waitFor(() => {
    expect(gateway.registered()).toBeDefined();
  });
  await host.session.prompt("go");

  const afterFailure = {
    modelCalls: host.contexts.length,
    pendingTimers,
    wakeNotices: wakeNotices(host),
  };

  const resume = async () => {
    ticks.at(-1)?.();
    await vi.waitFor(() => {
      expect(host.contexts.length).toBeGreaterThanOrEqual(3);
      expect(host.session.isIdle).toBe(true);
    });

    return {
      modelCalls: host.contexts.length,
      wakeNotices: wakeNotices(host),
      lastRequest: JSON.stringify(host.contexts.at(-1)?.messages),
    };
  };

  return { afterFailure, resume, errors: host.errors };
}

function wakeNotices(host: Awaited<ReturnType<typeof realSession>>): number {
  return host.sessionManager
    .getBranch()
    .filter((entry) => entry.type === "custom_message" && entry.customType === "peers-wake").length;
}

describe("agent_before_settle with pi-retry and pi-peers", () => {
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) {
      await cleanup();
    }
  });

  test.each<{ readonly order: ReadonlyArray<Name> }>([
    { order: ["retry", "peers"] },
    { order: ["peers", "retry"] },
  ])(
    "a peer message during a failed turn leaves the retry wait alone, loaded as $order",
    async ({ order }) => {
      const result = await failedTurnWithPeerMessage(order);

      expect(result.afterFailure).toStrictEqual({
        modelCalls: 1,
        pendingTimers: 1,
        wakeNotices: 0,
      });

      const afterResume = await result.resume();

      expect(afterResume.modelCalls).toBe(3);
      expect(afterResume.wakeNotices).toBe(1);
      expect(afterResume.lastRequest).toContain("1 peer message is waiting");
      expect(result.errors).toStrictEqual([]);
    },
    30_000,
  );
});
