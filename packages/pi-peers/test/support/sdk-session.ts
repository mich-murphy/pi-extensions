import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
  AgentSession,
  CreateAgentSessionRuntimeFactory,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import peers from "../../index.js";
import { config, hexId, message, result, wireDelivery } from "./frames.js";
import { journal } from "./journal.js";
import { sandbox } from "./sandbox.js";
import { wirePeer } from "./unix-gateway.js";

export async function offlinePeersSession(
  options: {
    readonly mode?: "print" | "json" | "rpc" | "tui";
    readonly configured?: boolean;
    readonly factories?: ReadonlyArray<ExtensionFactory>;
    readonly tools?: ReadonlyArray<string>;
  } = {},
) {
  const box = await sandbox();
  const statuses = journal<{ key: string; text: string | undefined }>();
  box.signal.addEventListener(
    "abort",
    () => {
      statuses.fail(new Error("Offline Pi sandbox ended"));
    },
    { once: true },
  );
  const notified: Array<string> = [];
  const errors: Array<unknown> = [];
  const socketPath = join(box.root, "s");
  const configuration = config({ socketPath });
  const gateway = await wirePeer(box, socketPath, ({ frame, connection }) => {
    if (frame.op === "register") {
      connection.send(
        result("register", frame.rid, {
          tag: "ok",
          value: {
            peer: {
              machineId: configuration.machineId,
              sessionId: frame.sessionId,
              runtimeNonce: frame.runtimeNonce,
            },
            scopeIds: frame.scopeIds,
          },
        }),
      );
    } else if (frame.op === "discover") {
      connection.send(
        result("discover", frame.rid, { tag: "ok", value: { peers: [], watching: false } }),
      );
    }
  });
  const configure = async () => {
    await mkdir(box.agentDir, { recursive: true });
    await writeFile(join(box.agentDir, "pi-peers.json"), JSON.stringify(configuration));
  };
  if (options.configured !== false) {
    await configure();
  }

  const faux = fauxProvider({ provider: "peers-faux" });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(box.agentDir, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(box.agentDir, "model-cache.json"),
    refreshOnCreate: false,
  });
  box.cleanup(async () => modelRuntime.dispose());
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: false },
    compaction: { keepRecentTokens: 1 },
  });
  settingsManager.setProjectTrusted(true);
  const create: CreateAgentSessionRuntimeFactory = async ({
    cwd,
    agentDir,
    sessionManager,
    sessionStartEvent,
  }) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      modelRuntime,
      settingsManager,
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noContextFiles: true,
        extensionFactories: [...(options.factories ?? [peers])],
      },
    });
    const created = await createAgentSessionFromServices({
      services,
      sessionManager,
      model: faux.getModel(),
      tools: [...(options.tools ?? ["peers_list", "peers_send", "peers_take"])],
      ...(sessionStartEvent === undefined ? null : { sessionStartEvent }),
    });
    return { ...created, services, diagnostics: services.diagnostics };
  };
  const manager = SessionManager.inMemory(box.root);
  const runtime = await createAgentSessionRuntime(create, {
    cwd: box.root,
    agentDir: box.agentDir,
    sessionManager: manager,
  });
  box.cleanup(async () => runtime.dispose());
  initTheme("dark");
  const mode = options.mode ?? "rpc";
  const bind = async (session: AgentSession) =>
    session.bindExtensions({
      mode,
      onError: (error) => {
        errors.push(error);
      },
      uiContext: {
        ...session.extensionRunner.getUIContext(),
        notify: (text) => {
          notified.push(text);
        },
        setStatus: (key, text) => {
          statuses.record({
            key,
            text: text === undefined ? undefined : stripVTControlCharacters(text),
          });
        },
      },
    });
  runtime.setRebindSession(bind);
  const ready = async (from = 0) =>
    statuses.matching(
      ({ key, text }) => key === "peers" && text?.startsWith("peers ✓") === true,
      from,
    );
  await bind(runtime.session);
  if (options.configured !== false) {
    await ready();
  }
  const deliver = async (digit: string, overrides: Parameters<typeof wireDelivery>[1] = {}) => {
    const registered = gateway.frames.findLast(({ frame }) => frame.op === "register");
    assert(registered?.frame.op === "register", "Offline gateway has not seen a registration");
    const { frame, connection } = registered;
    const delivery = wireDelivery(0, {
      rid: hexId(gateway.frames.length + 1),
      to: {
        machineId: configuration.machineId,
        sessionId: frame.sessionId,
        runtimeNonce: frame.runtimeNonce,
      },
      message: message({ id: digit.repeat(32), content: "bounded authored content" }),
      ...overrides,
    });
    const from = gateway.frames.length;
    connection.send(delivery);
    const reply = await gateway.matchingFrame(
      ({ frame: response }) =>
        response.op === "result" && response.forOp === "deliver" && response.rid === delivery.rid,
      from,
    );
    assert(reply.frame.op === "result" && reply.frame.forOp === "deliver");
    return reply.frame.outcome;
  };

  return {
    get session() {
      return runtime.session;
    },
    faux,
    box,
    gateway,
    configure,
    ready,
    deliver,
    errors,
    notified,
    statuses,
    notices: () =>
      runtime.session.sessionManager
        .getBranch()
        .filter((entry) => entry.type === "custom_message" && entry.customType === "peers-wake"),
    restart: async () => {
      const from = statuses.items.length;
      const replacement = await runtime.newSession();
      assert(!replacement.cancelled, "Offline session replacement was cancelled");
      await ready(from);
    },
  };
}
