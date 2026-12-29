import { describe, expect, test, vi } from "vitest";
import { setupPaths } from "../../onboarding/backend.js";
import { defaultChoices, localPlan } from "../../onboarding/plan.js";
import type { Restart } from "../../onboarding/route.js";
import {
  offline,
  runtimeRecorder,
  hostFor,
  accept,
  attach,
  inOrder,
  waitFailure,
  required,
  action,
  settingsBytes,
  expectAdmission,
} from "./live-support.js";
import { gatewayStub, rpcMenu, sandbox, seedManaged, wirePeer } from "./support.js";

describe("live gateway workflows", () => {
  test("Keep and reconnect reuses an owned runtime or loads saved settings into a fresh Pi", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const seed = await seedManaged(box, stub.executable);
    const socket = await wirePeer(box, seed.paths.socket);
    const restart = vi.fn<Restart>();
    const setup = { backend: { acquire: offline }, description: "Sandbox", restart };
    const host = hostFor(box, { setup });
    const old = await attach(host, socket, 0, seed);
    const before = await settingsBytes(seed.paths);
    const keep = ["Keep and reconnect"];
    const reuse = await action(host, keep);
    await expect(reuse.outcome()).resolves.toMatchObject({
      ok: true,
      headline: "✓ Reconnected with this Pi’s current settings",
    });
    expect(socket.frames).toHaveLength(1);
    const fresh = hostFor(box, { setup });
    const work = await action(fresh, keep);
    const joining = await expectAdmission(socket, 1, work.done, { hash: seed.setup.gatewaySha256 });
    expect(joining.frame.runtimeNonce).not.toBe(old.peer.runtimeNonce);
    accept(joining, "desk");
    await expect(work.outcome()).resolves.toMatchObject({
      ok: true,
      headline: "✓ Connected with the saved settings",
    });
    await host.shutdown("reload");
    const notices = host.notifications.items.length;
    const abandoned = rpcMenu();
    await host.command("setup", abandoned);
    expect(abandoned.dialogs).toStrictEqual([]);
    expect(host.notifications.items).toHaveLength(notices);
    expect(socket.frames).toHaveLength(2);
    expect(restart).not.toHaveBeenCalled();
    await expect(settingsBytes(seed.paths)).resolves.toStrictEqual(before);
  });

  test("six unavailable registrations exhaust one reconnect and peers_list recovers on fresh demand", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const paths = setupPaths(box.agentDir);
    const seed = await seedManaged(box, stub.executable, {
      plan: localPlan(defaultChoices("native-host"), paths.socket),
    });
    const socket = await wirePeer(box, paths.socket);
    const runtimes = runtimeRecorder();
    const host = hostFor(box, {
      setup: { backend: { acquire: offline }, description: "Sandbox", runtime: runtimes.runtime },
    });
    await host.start();
    const session = required(runtimes.sessions[0]);
    const starting = waitFailure(session.reconnect());
    const refuseEpisode = async (offset: number) =>
      inOrder(
        Array.from({ length: 6 }, (_, i) => offset + i),
        async (i) => {
          const registration = await socket.registration(i);
          expect(registration.frame.expectedConfigSha256).toBe(seed.setup.gatewaySha256);
          registration.reply({ tag: "error", code: "unavailable" });
        },
      );
    await refuseEpisode(0);
    await expect(starting).resolves.toContain("unavailable");
    expect(runtimes.waits).toStrictEqual([100, 200, 400, 800, 1600]);
    expect(session.client.effectiveScopes().size).toBe(0);
    expect(socket.frames).toHaveLength(6);
    const failure = host.tools.run("peers_list", {});
    await refuseEpisode(6);
    await expect(failure).resolves.toMatchObject({
      structuredContent: { ok: false, code: "unavailable" },
    });
    expect(socket.frames).toHaveLength(12);
    expect(runtimes.waits).toStrictEqual([100, 200, 400, 800, 1600, 100, 200, 400, 800, 1600]);
    const recovery = host.tools.run("peers_list", {});
    const fresh = await socket.registration(12);
    const peer = accept(fresh, "native-host");
    const { frame: discovery } = await socket.frame(13);
    expect(discovery).toMatchObject({ op: "discover", scopeIds: ["local"] });
    fresh.connection.send({
      v: 2,
      op: "result",
      forOp: "discover",
      rid: discovery.rid,
      outcome: {
        tag: "ok",
        value: { peers: [{ peer, label: "Self", scopeIds: ["local"] }], watching: false },
      },
    });
    await expect(recovery).resolves.toMatchObject({
      structuredContent: { ok: true, peers: [{ self: true, machine: "native-host" }] },
    });
    expect([...session.client.effectiveScopes()]).toStrictEqual(["local"]);
    await expect(host.tools.run("peers_list", { scope: "not-joined" })).resolves.toMatchObject({
      structuredContent: { ok: false, code: "unavailable" },
    });
    expect(socket.frames).toHaveLength(14);
  });
});
