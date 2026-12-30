import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { createAdapterRuntime } from "../../adapter/runtime.js";
import { wireDelivery } from "../inbox-session-fixture.js";
import { extensionHost, sandbox, wirePeer } from "./support.js";

describe("Wake", () => {
  test("new wake notices require the current or legacy custom type to be acknowledged", async () => {
    const box = await sandbox();
    const peer = await wirePeer(box);
    await mkdir(box.agentDir);
    await writeFile(
      join(box.agentDir, "pi-peers.json"),
      JSON.stringify({
        machineId: "desk",
        socketPath: peer.socketPath,
        scopeIds: ["local"],
        label: "Desk",
        policies: [{ machineId: "desk", scopeId: "local", permissions: ["discover", "push"] }],
      }),
    );
    const created = Promise.withResolvers<Awaited<ReturnType<typeof createAdapterRuntime>>>();
    const host = extensionHost(box, {
      activeTools: () => ["peers_take"],
      setup: {
        backend: {
          acquire: async () => {
            throw new Error("Unexpected acquisition");
          },
        },
        description: "offline",
        runtime: async (...args) => {
          const runtime = await createAdapterRuntime(...args);
          created.resolve(runtime);
          return runtime;
        },
      },
    });
    await host.start();
    const { session } = await created.promise;
    const { frame, reply, connection } = await peer.registration(0);
    const identity = {
      machineId: "desk",
      sessionId: frame.sessionId,
      runtimeNonce: frame.runtimeNonce,
    };
    reply({ tag: "ok", value: { peer: identity, scopeIds: ["local"] } });
    await host.statuses.matching(({ text }) => text?.includes("✓") === true);
    const deliver = async (index: number) => {
      const delivery = wireDelivery(index + 1);
      connection.send({
        ...delivery,
        to: identity,
        scopeId: "local",
        from: { ...delivery.from, machineId: identity.machineId },
      });
      const { frame: outcome } = await peer.frame(index + 1);
      expect(outcome).toMatchObject({
        op: "result",
        forOp: "deliver",
        outcome: { tag: "admitted" },
      });
      const [notice] = await host.messages.at(index);
      expect(notice.customType).toBe("peers-wake");
      expect(session.status().notice).toBe("submitted_unobserved");
      return { role: "custom", details: notice.details };
    };
    const observed = async (message: Parameters<typeof session.observed>[0]) =>
      host.event("message_end", { type: "message_end", message });
    const current = await deliver(0);
    await observed(current);
    expect(session.status().notice).toBe("submitted_unobserved");
    await observed({ ...current, customType: "other" });
    expect(session.status().notice).toBe("submitted_unobserved");
    await observed({ ...current, customType: "peers-wake" });
    expect(session.status().notice).toBe("none");
    session.take(8);
    const old = await deliver(1);
    await observed({ ...old, customType: "session-communication-wake" });
    expect(session.status().notice).toBe("none");
  });
});
