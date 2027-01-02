import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { createAdapterRuntime } from "../adapter/runtime.js";
import { accept, hostFor, offline } from "./onboarding/live-support.js";
import type { Socket } from "./onboarding/live-support.js";
import type { Sandbox } from "./onboarding/support.js";
import { config } from "./support/frames.js";
import { journal } from "./support/journal.js";
import { sandbox } from "./support/sandbox.js";
import { wirePeer } from "./support/unix-gateway.js";

const noOwner = {
  isError: true,
  details: {
    value: {
      tag: "error",
      code: "unavailable",
      note: "Peers is not set up or not running in this session. Ask the user to run `/peers status`.",
    },
  },
};

type Runtime = Awaited<ReturnType<typeof createAdapterRuntime>>;

function startupHost(box: Sandbox) {
  const runtimes = journal<Runtime>();
  const disposed = journal<Runtime["session"]>();
  const hold = Promise.withResolvers<undefined>();
  let blocked = false;
  const host = hostFor(box, {
    sessionId: "startup",
    setup: {
      backend: { acquire: offline },
      description: "Offline gateway",
      runtime: async (...args) => {
        const runtime = await createAdapterRuntime(...args);
        box.cleanup(runtime.dispose);
        runtimes.record(runtime);
        if (blocked) {
          await hold.promise;
        }
        return {
          session: runtime.session,
          dispose: async () => {
            await runtime.dispose();
            disposed.record(runtime.session);
          },
        };
      },
    },
  });
  const block = () => {
    blocked = true;
  };
  const release = () => {
    hold.resolve(undefined);
  };
  return { host, runtimes, disposed, block, release };
}

async function configure(box: Sandbox, socket: Socket) {
  await mkdir(box.agentDir, { recursive: true });
  await writeFile(
    join(box.agentDir, "pi-peers.json"),
    JSON.stringify(config({ socketPath: socket.socketPath })),
  );
}

async function accepted(socket: Socket, index: number, runtime: Runtime) {
  const registration = await socket.registration(index);
  const identity = accept(registration, "alpha");
  await runtime.session.reconnect();
  return { ...registration, identity };
}

async function shutDownDuringStart(
  setup: ReturnType<typeof startupHost>,
  socket: Socket,
  index: number,
  pending: Promise<void>,
) {
  const { host, release, runtimes, disposed } = setup;
  const before = [...host.statuses.items];
  try {
    const candidate = await runtimes.at(index);
    const register = await accepted(socket, index, candidate);
    const statusCount = before.length;
    expect(host.statuses.items).toStrictEqual(before);
    const previouslyDisposed = [...disposed.items];
    expect(register.identity).toStrictEqual(candidate.session.peer);
    expect(candidate.session.status()).toMatchObject({ connected: true, scopes: ["team"] });
    await expect(host.tools.run("peers_take")).resolves.toMatchObject(noOwner);
    expect(host.notifications.items).toStrictEqual([]);
    candidate.session.publishStatus();
    expect(host.statuses.items).toHaveLength(statusCount);
    await host.shutdown("reload");
    const cleared = { key: "peers", text: undefined };
    expect(host.statuses.items.slice(statusCount)).toStrictEqual([cleared]);
    await expect(host.tools.run("peers_take")).resolves.toMatchObject(noOwner);
    expect(disposed.items).toStrictEqual(previouslyDisposed);
    release();
    await pending;
    expect(disposed.items).toStrictEqual([...previouslyDisposed, candidate.session]);
    expect(candidate.session.client.isClosed()).toBe(true);
    await register.connection.closed;
    candidate.session.publishStatus();
    expect(host.statuses.items.slice(statusCount)).toStrictEqual([cleared]);
    expect(host.notifications.items).toStrictEqual([]);
    expect(host.reports.items).toStrictEqual([]);
    await expect(host.tools.run("peers_take")).resolves.toMatchObject(noOwner);
    expect(socket.frames.map(({ frame }) => frame.op)).toStrictEqual(
      Array.from({ length: index + 1 }, () => "register"),
    );
  } finally {
    release();
  }
}

describe("Peers ownership during startup", () => {
  test("a rejected startup does not overwrite the footer of the next generation", async () => {
    const box = await sandbox();
    const socket = await wirePeer(box);
    await configure(box, socket);
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const host = hostFor(box, {
      setup: {
        backend: { acquire: offline },
        description: "Offline gateway",
        runtime: async () => {
          entered.resolve(undefined);
          await release.promise;
          throw new Error("old startup failed");
        },
      },
    });
    const starting = host.start();
    await entered.promise;
    await host.shutdown("reload");
    await writeFile(join(box.agentDir, "pi-peers.json"), "invalid");
    await host.start();
    const footer = [...host.statuses.items];
    expect(footer).toStrictEqual([
      { key: "peers", text: undefined },
      { key: "peers", text: "peers ✕ setup failed" },
    ]);
    release.resolve(undefined);
    await starting;
    expect(host.statuses.items).toStrictEqual(footer);
    expect(socket.frames).toStrictEqual([]);
  });

  test("shutdown disposes a pending reconnect runtime when Pi had no prior owner", async () => {
    const box = await sandbox();
    const socket = await wirePeer(box);
    const setup = startupHost(box);
    await setup.host.start();
    await expect(setup.host.tools.run("peers_take")).resolves.toMatchObject(noOwner);
    expect(setup.runtimes.items).toStrictEqual([]);
    await configure(box, socket);
    setup.block();
    await shutDownDuringStart(setup, socket, 0, setup.host.command("reconnect"));
  });

  test("shutdown during reload startup closes the candidate after the previous owner ended", async () => {
    const box = await sandbox();
    const socket = await wirePeer(box);
    const setup = startupHost(box);
    await configure(box, socket);
    const initial = setup.host.start();
    const original = await setup.runtimes.at(0);
    const first = await accepted(socket, 0, original);
    await initial;
    expect(setup.host.statuses.items).toStrictEqual([{ key: "peers", text: "peers ✓" }]);
    await expect(setup.host.tools.run("peers_take")).resolves.toStrictEqual({
      details: { value: { messages: [] } },
      content: [{ type: "text", text: "No messages." }],
    });
    await setup.host.shutdown("reload");
    expect(setup.disposed.items).toStrictEqual([original.session]);
    expect(original.session.client.isClosed()).toBe(true);
    await first.connection.closed;
    setup.block();
    await shutDownDuringStart(setup, socket, 1, setup.host.start());
    expect(setup.runtimes.items[1]?.session.peer.runtimeNonce).not.toBe(
      first.identity.runtimeNonce,
    );
  });
});
