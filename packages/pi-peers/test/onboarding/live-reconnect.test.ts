import { chmod, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { setupPaths } from "../../onboarding/backend.js";
import { digest } from "../../onboarding/files.js";
import { outcomeLevel, outcomeText, storedOutcome } from "../../onboarding/menu/progress.js";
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
  edit,
} from "./live-support.js";
import type { Host, Seed } from "./live-support.js";
import { gatewayStub, terminalMenu, sandbox, seedManaged, wirePeer } from "./support.js";

const newSessionAdvice =
  "Peers settings changed after this Pi connected. Start a new Pi session to use the saved settings.";
const reconnectFailed = "Reconnect failed: settings saved · not yet confirmed by the gateway";
const genericReconnectAdvice = "Run /peers doctor to check the gateway.";
const genericToolAdvice =
  "Peers could not connect in this session. Ask the user to run `/peers status`.";

async function moveSavedSocket(seed: Seed, socketPath: string, gatewayPath: string) {
  const adapter = JSON.stringify({ ...seed.plan.adapter, socketPath });
  const gateway = JSON.stringify({ ...seed.plan.gateway, socketPath });
  await Promise.all([
    writeFile(seed.paths.adapter, adapter),
    writeFile(seed.paths.gateway, gateway),
    writeFile(
      seed.paths.metadata,
      JSON.stringify({
        ...seed.setup,
        socketPath,
        gatewayPath,
        adapterSha256: digest(adapter),
        gatewaySha256: digest(gateway),
      }),
    ),
  ]);
}

async function commandReconnect(host: Host) {
  await host.command("reconnect");
  return host.notifications.items.at(-1);
}

async function menuReconnect(host: Host, next: string) {
  const work = edit(host, ["Reconnect", "Reconnect"], "");
  await work.choose;
  await work.done;
  const result = required(storedOutcome(host.reports.items.at(-1)?.data));
  expect(result.next).toBe(next);
  expect(work.menu.screens.at(-1)?.title).toContain(next);
  return { message: outcomeText(result), level: outcomeLevel(result) };
}

async function movedSocketHost(invalid: boolean) {
  const box = await sandbox();
  const stub = await gatewayStub(box);
  const seed = await seedManaged(box, stub.executable);
  const wire = await wirePeer(box, seed.paths.socket);
  const host = hostFor(box);
  const old = await attach(host, wire, 0, seed);
  await moveSavedSocket(
    seed,
    join(box.root, "moved"),
    invalid ? `${seed.paths.gateway}.wrong` : seed.paths.gateway,
  );
  await old.connection.close();
  await host.statuses.matching(({ text }) => text === "peers ! activation pending");
  return { host, stub, wire };
}

describe("live gateway workflows", () => {
  test.each([
    ["/peers reconnect after a socket move", commandReconnect, false, newSessionAdvice],
    ["menu Reconnect after a socket move", menuReconnect, false, newSessionAdvice],
    ["/peers reconnect with an invalid record", commandReconnect, true, genericReconnectAdvice],
  ] as const)(
    "%s gives the next step without changing the failure status",
    async (_name, reconnect, invalid, next) => {
      const { host, stub, wire } = await movedSocketHost(invalid);
      await expect(reconnect(host, next)).resolves.toStrictEqual({
        level: "error",
        message: `${reconnectFailed}. ${next}`,
      });
      expect(host.statuses.items.at(-1)).toStrictEqual({
        key: "peers",
        text: "peers ! activation pending",
      });
      expect(stub.calls().filter(([arg]) => arg === "--managed")).toStrictEqual([]);
      expect(wire.frames).toHaveLength(1);
    },
  );

  test.each([
    ["after a socket move", false, `${newSessionAdvice} Ask the user to do this; do not retry.`],
    ["with an invalid record", true, genericToolAdvice],
  ] as const)("peers_list %s only shows actionable recovery text", async (_name, invalid, text) => {
    const { host, stub, wire } = await movedSocketHost(invalid);
    await expect(host.tools.run("peers_list", {})).resolves.toMatchObject({
      isError: true,
      content: [{ type: "text", text }],
      structuredContent: { ok: false, code: "unavailable" },
    });
    expect(stub.calls()).toStrictEqual([]);
    expect(wire.frames).toHaveLength(1);
  });

  test("/peers reconnect shows the launcher's unsafe-folder repair advice", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const seed = await seedManaged(box, stub.executable);
    const wire = await wirePeer(box, seed.paths.socket);
    const host = hostFor(box);
    const old = await attach(host, wire, 0, seed);
    await chmod(seed.paths.directory, 0o755);
    await unlink(seed.paths.socket);
    await old.connection.close();
    await host.statuses.matching(({ text }) => text === "peers ! activation pending");
    await expect(commandReconnect(host)).resolves.toStrictEqual({
      level: "error",
      message: `${reconnectFailed}. ${seed.paths.directory} is readable by other users. Run chmod 700 ${seed.paths.directory}, then try again.`,
    });
    expect(stub.calls().filter(([arg]) => arg === "--managed")).toStrictEqual([]);
  });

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
    const keep = ["Keep and reconnect", "Reconnect"];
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
    const abandoned = terminalMenu();
    await host.command("setup", abandoned);
    expect(abandoned.screens).toStrictEqual([]);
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
