import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, expect, test } from "vitest";
import { withSetupLock } from "../../onboarding/files.js";
import {
  gatewayVersion,
  managedLauncher,
  managedSnapshot,
  requestManagedRestart,
  validateExecutable,
} from "../../onboarding/managed.js";
import { storedOutcome } from "../../onboarding/menu/progress.js";
import {
  findTailscale,
  resolveHost,
  tailscaleSelf,
  whoisName,
} from "../../onboarding/tailscale.js";
import { decodeFrame } from "../../protocol/wire.js";
import { wireDelivery } from "../support/frames.js";
import {
  extensionHost,
  gatewayStub,
  sandbox,
  seedManaged,
  tailscaleStub,
  wirePeer,
} from "./support.js";

describe("onboarding support", () => {
  test("seeds private managed files and drives the program's control commands", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box, { version: { release: "0.2.3", hold: true } });
    const { setup, paths } = await seedManaged(box, stub.executable);
    expect(stub.calls()).toStrictEqual([]);
    const version = gatewayVersion(stub.executable);
    await expect(stub.called(0)).resolves.toStrictEqual(["--version", "--json"]);
    await stub.releaseVersion();
    await expect(version).resolves.toBe("0.2.3");
    await expect(managedSnapshot(setup)).resolves.toMatchObject({ state: "disabled" });
    await expect(requestManagedRestart(setup, box.signal)).resolves.toBe("acknowledged");
    await expect(
      withSetupLock(paths.lock, stub.executable, async (lock) => lock.aborted),
    ).resolves.toBe(false);
    expect(stub.calls()).toStrictEqual([
      ["--version", "--json"],
      ["--diagnose", paths.gateway],
      ["--request-restart", paths.gateway],
      ["--setup-lock", paths.lock],
    ]);
    const dirs = await Promise.all(
      [box.home, box.agentDir, paths.directory, dirname(setup.socketPath)].map(async (path) =>
        stat(path),
      ),
    );
    const files = await Promise.all(
      [paths.adapter, paths.gateway, paths.metadata, paths.installed].map(async (path) =>
        stat(path),
      ),
    );
    expect(dirs.map(({ mode }) => mode & 0o777)).toStrictEqual([0o700, 0o700, 0o700, 0o700]);
    expect(files.map(({ mode }) => mode & 0o777)).toStrictEqual([0o600, 0o600, 0o600, 0o600]);
    await stub.configure({});
    await expect(
      managedLauncher(setup)(Number.POSITIVE_INFINITY, box.signal),
    ).resolves.toStrictEqual({ gatewaySha256: setup.gatewaySha256 });
    await expect(stub.called(5)).resolves.toStrictEqual(["--managed", "--config", paths.gateway]);
    await stub.configure({ version: { capabilities: [] }, lock: { ready: "not locked\n" } });
    await expect(validateExecutable(stub.executable)).rejects.toThrow("out of date");
    await expect(
      withSetupLock(paths.lock, stub.executable, async () => {
        throw new Error("wrong ready line admitted");
      }),
    ).rejects.toThrow("another Pi is changing the setup");
  });

  test("answers the Tailscale discovery commands through a trusted shell wrapper", async () => {
    const box = await sandbox();
    const stub = await tailscaleStub(box);
    const command = await findTailscale([stub.executable]);
    await expect(tailscaleSelf(command)).resolves.toStrictEqual({
      name: "desk",
      addresses: ["100.64.0.1"],
    });
    await expect(resolveHost(command, "laptop.tail.ts.net")).resolves.toBe("100.64.0.2");
    await expect(whoisName(command, "100.64.0.2")).resolves.toBe("laptop");
    expect(stub.calls()).toStrictEqual([
      ["status", "--json", "--peers=false"],
      ["ip", "-1", "laptop.tail.ts.net."],
      ["whois", "--json", "100.64.0.2"],
    ]);
  });

  test("holds an attended menu open and only accepts displayed answers", async () => {
    const box = await sandbox();
    const host = extensionHost(box, {
      setup: {
        backend: {
          acquire: async () => {
            throw new Error("This menu must not acquire");
          },
        },
        description: "offline stand-in",
      },
    });
    await host.start();
    const command = host.command("");
    const dialog = await host.menu.screen(0);
    expect(dialog.title).toBe("Peers");
    expect(() => {
      dialog.answer("STATUS");
    }).toThrow(/not offered.*Options:.*Status/u);
    dialog.answer("Doctor");
    const doctor = await host.menu.screen(1);
    expect(doctor.title).toContain("Doctor");
    doctor.answer("Back");
    const root = await host.menu.screen(2);
    root.answer(undefined);
    await command;
    expect(host.consents.items).toStrictEqual([]);
  });

  test("hosts the extension on a managed socket and captures registration and delivery frames", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const { config } = await seedManaged(box, stub.executable);
    const socket = await wirePeer(box, config.socketPath);
    const host = extensionHost(box, {
      setup: {
        backend: {
          acquire: async () => {
            throw new Error("Reconnect must not acquire");
          },
        },
        description: "offline stand-in",
      },
    });
    await host.start();
    const registration = await socket.registration(0);
    const { frame, bytes, connection } = registration;
    expect(decodeFrame(bytes, "local-client")).toStrictEqual(frame);
    expect(frame.sessionId).toBe("onboarding");
    const identity = {
      machineId: config.machineId,
      sessionId: frame.sessionId,
      runtimeNonce: frame.runtimeNonce,
    };
    registration.reply({ tag: "ok", value: { peer: identity, scopeIds: config.scopeIds } });
    await host.statuses.matching(({ text }) => text?.includes("✓") === true);
    const delivery = wireDelivery(1);
    connection.send({
      ...delivery,
      from: { ...delivery.from, machineId: config.machineId },
      to: identity,
      scopeId: "local",
    });
    const reply = await socket.frame(1);
    expect(reply.frame).toMatchObject({
      op: "result",
      forOp: "deliver",
      outcome: { tag: "admitted" },
    });
    const [wake] = await host.messages.at(0);
    expect(wake).toMatchObject({ customType: "peers-wake" });
    await host.command("status");
    const notification = await host.notifications.at(0);
    expect(notification.message).toContain("Inbox: 1");
    const reconnect = host.command("");
    const root = await host.menu.screen(0);
    root.answer("Reconnect");
    const consent = await host.menu.screen(1);
    consent.answer("Reconnect");
    await expect(host.consents.at(0)).resolves.toBe("Reconnect");
    const report = await host.reports.at(0);
    expect(storedOutcome(report.data)?.ok).toBe(true);
    expect(storedOutcome(report.data)?.headline).toContain("Reconnected");
    await reconnect;
    await host.shutdown("reload");
    await connection.closed;
    expect(host.statuses.items.at(-1)).toStrictEqual({ key: "peers", text: undefined });
  });
});
