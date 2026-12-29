import assert from "node:assert/strict";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join, resolve as absolute, sep } from "node:path";
import { onTestFinished } from "vitest";
import { mkdtempSocket } from "../../../../test-support/socket-temp-dir.js";
import { loadConfiguration } from "../../adapter/config.js";
import type { Reply } from "../../adapter/transport.js";
import registerPeers from "../../index.js";
import type { PeersContext, PeersEventPayloads, PeersHost } from "../../index.js";
import { executableDigest, readManaged, setupPaths } from "../../onboarding/backend.js";
import type { DialogContext } from "../../onboarding/dialog.js";
import { digest } from "../../onboarding/files.js";
import type { ManagedSetup } from "../../onboarding/managed.js";
import { defaultChoices, localPlan } from "../../onboarding/plan.js";
import type { LocalPlan } from "../../onboarding/plan.js";
import type { Frame } from "../../protocol/schema.js";
import { decodeFrame, encodeFrame, frameBodyLength } from "../../protocol/wire.js";
import { extensionFixture } from "../extension-fixture.js";

export { gatewayStub, tailscaleStub } from "./support-programs.js";

export type Cleanup = () => Promise<void>;

export type Sandbox = {
  readonly root: string;
  readonly home: string;
  readonly agentDir: string;
  readonly signal: AbortSignal;
  readonly setEnv: (name: string, value: string | undefined) => void;
  readonly cleanup: (run: Cleanup) => void;
  readonly close: Cleanup;
};

function changeEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    Reflect.deleteProperty(process.env, name);
  } else {
    process.env[name] = value;
  }
}

export async function sandbox(): Promise<Sandbox> {
  const root = await mkdtempSocket("po-", {
    suffixBytes: "h/.pi/pi-peers/0123456789abcdef/s".length,
  });
  const home = join(root, "h");
  const agentDir = join(root, "a");
  const original = new Map<string, string | undefined>();
  const cleanups: Array<Cleanup> = [];
  const lifetime = new AbortController();
  const close = async (): Promise<void> => {
    if (lifetime.signal.aborted) {
      return;
    }
    lifetime.abort();
    const failures: Array<unknown> = [];
    let done = Promise.resolve();
    for (const run of cleanups.toReversed()) {
      done = done.then(run).catch((error: unknown) => {
        failures.push(error);
      });
    }
    await done;
    for (const [name, value] of original) {
      changeEnv(name, value);
    }
    const retired = `${root}-retired`;
    await rename(root, retired);
    await rm(retired, { force: true, recursive: true });
    if (failures.length !== 0) {
      throw new AggregateError(failures, "Onboarding sandbox cleanup failed");
    }
  };
  onTestFinished(close);
  await mkdir(home, { mode: 0o700 });
  const setEnv = (name: string, value: string | undefined): void => {
    if (!original.has(name)) {
      original.set(name, process.env[name]);
    }
    changeEnv(name, value);
  };
  setEnv("HOME", home);
  setEnv("PI_CODING_AGENT_DIR", agentDir);

  return {
    root,
    home,
    agentDir,
    signal: lifetime.signal,
    setEnv,
    close,
    cleanup: (run) => {
      cleanups.push(run);
    },
  };
}

async function writePrivate(file: string, bytes: string | Buffer): Promise<void> {
  await writeFile(file, bytes, { mode: 0o600, flag: "wx" });
}

export async function seedManaged(
  box: Sandbox,
  executable: string,
  options: {
    readonly plan?: LocalPlan;
    readonly pairing?: string | Buffer;
    readonly agentDir?: string;
  } = {},
) {
  const agentDir = options.agentDir ?? box.agentDir;
  assert(
    absolute(agentDir).startsWith(box.root + sep),
    "Seed the agent directory inside the sandbox",
  );
  const paths = setupPaths(agentDir);
  const plan = options.plan ?? localPlan(defaultChoices("desk"), paths.socket);
  const socketParent = dirname(plan.adapter.socketPath);
  assert(
    absolute(plan.adapter.socketPath).startsWith(box.root + sep),
    "Seed the socket path inside the sandbox",
  );
  assert.equal(plan.gateway.socketPath, plan.adapter.socketPath);
  assert.equal(plan.gateway.machineId, plan.adapter.machineId);
  const pairing = options.pairing;
  const adapter = `${JSON.stringify(plan.adapter, null, 2)}\n`;
  const gateway = `${JSON.stringify(plan.gateway, null, 2)}\n`;
  const executableSha256 = await executableDigest(executable);
  const metadata: ManagedSetup = {
    version: 1,
    executable,
    executableSha256,
    adapterSha256: digest(adapter),
    gatewaySha256: digest(gateway),
    ...(pairing === undefined ? null : { pairingSha256: digest(pairing) }),
    gatewayPath: paths.gateway,
    socketPath: plan.adapter.socketPath,
  };
  await Promise.all([
    mkdir(paths.directory, { recursive: true, mode: 0o700 }),
    mkdir(socketParent, { recursive: true, mode: 0o700 }),
  ]);
  await Promise.all([
    writePrivate(paths.adapter, adapter),
    writePrivate(paths.gateway, gateway),
    writePrivate(paths.metadata, `${JSON.stringify(metadata, null, 2)}\n`),
    writePrivate(paths.installed, JSON.stringify({ executable, sha256: executableSha256 })),
    ...(pairing === undefined
      ? []
      : [writePrivate(join(paths.directory, "pairing.json"), pairing)]),
  ]);
  const config = await loadConfiguration(agentDir);
  assert(config, "Seeded adapter configuration did not load");
  const setup = await readManaged(agentDir, config);
  assert.deepEqual(setup, metadata);
  assert(setup !== undefined);

  return { paths, plan, config, setup };
}

function journal<T>() {
  const items: Array<T> = [];
  const waiting = new Map<number, PromiseWithResolvers<T>>();
  const filters = new Set<{
    readonly matches: (item: T) => boolean;
    readonly reply: PromiseWithResolvers<T>;
  }>();

  return {
    items: items as ReadonlyArray<T>,
    record: (item: T): void => {
      const index = items.length;
      items.push(item);
      waiting.get(index)?.resolve(item);
      waiting.delete(index);
      for (const filter of filters) {
        try {
          if (filter.matches(item)) {
            filters.delete(filter);
            filter.reply.resolve(item);
          }
        } catch (error) {
          filters.delete(filter);
          filter.reply.reject(error);
        }
      }
    },
    at: async (index: number): Promise<T> => {
      assert(Number.isSafeInteger(index) && index >= 0);
      const item = items[index];
      if (item !== undefined) {
        return item;
      }
      const pending = waiting.get(index) ?? Promise.withResolvers<T>();
      waiting.set(index, pending);

      return pending.promise;
    },
    matching: async (matches: (item: T) => boolean, from = 0): Promise<T> => {
      assert(Number.isSafeInteger(from) && from >= 0);
      const item = items.slice(from).find((candidate) => matches(candidate));
      if (item !== undefined) {
        return item;
      }
      const reply = Promise.withResolvers<T>();
      filters.add({ matches: (next) => items.length > from && matches(next), reply });

      return reply.promise;
    },
  };
}

type Answer = (value: string | undefined) => void;
type DialogRequest = {
  readonly title: string;
  readonly options: Parameters<DialogContext["ui"]["select"]>[2];
} & (
  | { readonly kind: "select"; readonly choices: ReadonlyArray<string> }
  | { readonly kind: "input"; readonly placeholder: string | undefined }
);
type Dialog = DialogRequest & { readonly answer: Answer };

export function rpcMenu(signal?: AbortSignal) {
  const dialogs = journal<Dialog>();
  const ask = async (dialog: DialogRequest): Promise<string | undefined> => {
    const reply = Promise.withResolvers<string | undefined>();
    let answered = false;
    dialogs.record({
      ...dialog,
      answer: (value) => {
        assert(!answered, `Already answered: ${dialog.title}`);
        if (dialog.kind === "select" && value !== undefined) {
          assert(
            dialog.choices.includes(value),
            `Answer ${JSON.stringify(value)} is not offered by ${dialog.title}. Options: ${JSON.stringify(dialog.choices)}`,
          );
        }
        answered = true;
        reply.resolve(value);
      },
    });

    return reply.promise;
  };
  const context: DialogContext = {
    mode: "rpc",
    hasUI: true,
    signal,
    ui: {
      select: async (title, choices, options) => ask({ kind: "select", title, choices, options }),
      input: async (title, placeholder, options) =>
        ask({ kind: "input", title, placeholder, options }),
      notify: () => undefined,
    },
  };

  return { context, dialogs: dialogs.items, dialog: dialogs.at };
}

export type HostOptions = {
  readonly menu?: ReturnType<typeof rpcMenu>;
  readonly mode?: PeersContext["mode"];
  readonly hasUI?: boolean;
  readonly sessionId?: string;
  readonly activeTools?: PeersHost["getActiveTools"];
  readonly setup?: NonNullable<Parameters<typeof registerPeers>[1]>;
};

type Level = Parameters<PeersContext["ui"]["notify"]>[1];
type Report = { readonly data: unknown };

export function extensionHost(box: Sandbox, options: HostOptions = {}) {
  const notifications = journal<{ readonly message: string; readonly level: Level }>();
  const statuses = journal<{ readonly key: string; readonly text: string | undefined }>();
  const reports = journal<Report>();
  const consents = journal<string>();
  const messages = journal<Parameters<PeersHost["sendMessage"]>>();
  const fixture = extensionFixture({
    appendEntry: (type, data) => {
      assert.equal(type, "peers-report");
      reports.record({ data });
    },
    sendMessage: (...args) => {
      messages.record(args);
    },
    ...(options.activeTools === undefined ? null : { getActiveTools: options.activeTools }),
  });
  const menu = options.menu ?? rpcMenu();
  let idle = true;
  let open = true;
  const contextFor = (dialog: ReturnType<typeof rpcMenu>): PeersContext => ({
    ...dialog.context,
    mode: options.mode ?? dialog.context.mode,
    hasUI: options.hasUI ?? dialog.context.hasUI,
    isIdle: () => idle,
    ui: {
      ...dialog.context.ui,
      notify: (message, level) => {
        notifications.record({ message, level });
      },
      setStatus: (key, text) => {
        statuses.record({ key, text });
      },
    },
    sessionManager: {
      getSessionId: () => options.sessionId ?? "onboarding",
      getSessionName: () => undefined,
      getHeader: () => null,
      getCwd: () => box.root,
    },
  });
  const context = contextFor(menu);
  const setup = options.setup;
  registerPeers(
    fixture.api,
    setup === undefined
      ? undefined
      : {
          ...setup,
          observe: {
            consented: (action) => {
              consents.record(action);
              setup.observe?.consented(action);
            },
          },
        },
  );
  const shutdown = async (
    reason?: PeersEventPayloads["session_shutdown"]["reason"],
  ): Promise<void> => {
    open = false;
    await fixture.event(
      "session_shutdown",
      { type: "session_shutdown", ...(reason === undefined ? null : { reason }) },
      context,
    );
  };
  box.cleanup(async () => {
    if (open) {
      await shutdown();
    }
  });

  const observe = <T>({ record: _record, ...history }: ReturnType<typeof journal<T>>) => history;

  return {
    menu,
    context,
    commands: fixture.commands,
    tools: fixture.tools,
    notifications: observe(notifications),
    statuses: observe(statuses),
    reports: observe(reports),
    consents: observe(consents),
    messages: observe(messages),
    setIdle: (value: boolean) => {
      idle = value;
    },
    command: async (args: string, dialog = menu) =>
      fixture.command("peers", args, dialog === menu ? context : contextFor(dialog)),
    event: async <
      Name extends Exclude<keyof PeersEventPayloads, "session_start" | "session_shutdown">,
    >(
      name: Name,
      payload: PeersEventPayloads[Name],
    ) => fixture.event(name, payload, context),
    start: async () => {
      open = true;
      await fixture.event("session_start", { type: "session_start" }, context);
    },
    shutdown,
  };
}

type Delivery =
  | Extract<Frame, { op: "deliver" | "roster.event" | "link.state" }>
  | Exclude<Reply, { forOp: "gateway.restart" }>;

type WireConnection = {
  readonly send: (frame: Delivery) => void;
  readonly close: () => Promise<void>;
  readonly closed: Promise<void>;
};
type Received<F extends Frame = Frame> = {
  readonly frame: F;
  readonly bytes: Buffer;
  readonly connection: WireConnection;
};
type Register = Extract<Frame, { op: "register" }>;
type Admission = Extract<Reply, { forOp: "register" }>["outcome"];

export async function wirePeer(box: Sandbox, socketPath = join(box.root, "s")) {
  assert(absolute(socketPath).startsWith(box.root + sep), "Listen inside the sandbox");
  const active = new Set<WireConnection>();
  const connections = journal<WireConnection>();
  const frames = journal<Received>();
  const registrations = journal<
    Received<Register> & { readonly reply: (outcome: Admission) => void }
  >();
  const server = createServer((socket) => {
    const closed = Promise.withResolvers<undefined>();
    const connection: WireConnection = {
      send: (frame) => {
        socket.write(encodeFrame(frame, "adapter-delivery"));
      },
      close: async () => {
        socket.destroy();
        await closed.promise;
      },
      closed: closed.promise,
    };
    active.add(connection);
    connections.record(connection);
    socket.once("close", () => {
      active.delete(connection);
      closed.resolve(undefined);
    });
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4) {
        const size = 4 + frameBodyLength(pending.subarray(0, 4));
        if (pending.length < size) {
          break;
        }
        const bytes = pending.subarray(0, size);
        pending = pending.subarray(size);
        const frame = decodeFrame(bytes, "local-client");
        frames.record({ frame, bytes, connection });
        if (frame.op === "register") {
          registrations.record({
            frame,
            bytes,
            connection,
            reply: (outcome) => {
              connection.send({ v: 2, op: "result", rid: frame.rid, forOp: "register", outcome });
            },
          });
        }
      }
    });
  });
  await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  const close = async (): Promise<void> => {
    if (server.listening) {
      await Promise.all([
        new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error === undefined) {
              resolve();
            } else {
              reject(error);
            }
          });
        }),
        ...[...active].map(async (connection) => connection.close()),
      ]);
    }
  };
  box.cleanup(close);

  return {
    socketPath,
    connections: connections.items,
    connection: connections.at,
    frames: frames.items,
    frame: frames.at,
    registration: registrations.at,
    close,
  };
}
