import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve as absolute, sep } from "node:path";
import { loadConfiguration } from "../../adapter/config.js";
import registerPeers from "../../index.js";
import type { PeersContext, PeersEventPayloads, PeersHost } from "../../index.js";
import { executableDigest, readManaged, setupPaths } from "../../onboarding/backend.js";
import type { DialogContext } from "../../onboarding/dialog.js";
import { digest } from "../../onboarding/files.js";
import type { ManagedSetup } from "../../onboarding/managed.js";
import { defaultChoices, localPlan } from "../../onboarding/plan.js";
import type { LocalPlan } from "../../onboarding/plan.js";
import { extensionFixture } from "../support/host.js";
import { journal } from "../support/journal.js";
import type { Sandbox } from "../support/sandbox.js";

export { sandbox } from "../support/sandbox.js";
export type { Sandbox } from "../support/sandbox.js";
export { wirePeer } from "../support/unix-gateway.js";

export { gatewayStub, tailscaleStub } from "./support-programs.js";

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

const observe = <T>({ record: _record, ...history }: ReturnType<typeof journal<T>>) => history;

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
