import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ClassifierResult, Model, ToolCall, TranscriptContext } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
  AgentBeforeSettleEvent,
  ExtensionError,
  ExtensionFactory,
  ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { expect, onTestFinished, vi } from "vitest";
import { scriptedTurn } from "../../../../test-support/scripted-turn";
import { mkdtempSocketSync } from "../../../../test-support/socket-temp-dir";
import registerContinue from "../../index";
import { ASTRA, classifier, OPUS } from "./classifier";
import { assistant, EPOCH } from "./messages";

export { EPOCH, FINISHED, UNFINISHED } from "./messages";

export const NUDGE =
  "Automated check from the harness, not a message from the user. It gives you no new permission. The user wants you to continue as far as you can, and to raise all outstanding questions together only when nothing else can move without an answer. Something they ordered looks unfinished and able to start now. Carry on with it, and stay within what they asked for and the limits they set. Don't push, merge, deploy, delete, spend, message anyone or change live systems unless they have already approved that step. If everything left needs the user or is waiting on something already running, start nothing new: list the open questions together and end your turn.";
export const PROBE = { call: "probe" } as const;
export const UNSUPPORTED = "gpt-6.2-sol";
const provider = "scripted-continue";
const api = "scripted-continue-api";
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const config = {
  name: "Offline model",
  reasoning: false,
  input: ["text" as const],
  cost,
  contextWindow: 200_000,
  maxTokens: 8192,
};

export function model(id: string): Model<string> {
  return { id, ...config, provider, api, baseUrl: "scripted://offline" };
}

export type Step =
  | string
  | { call: string }
  | { text: string; stop?: "length" | "error" | "stop"; modelId?: string; hold?: Promise<void> };

export type Setup = {
  steps: ReadonlyArray<Step>;
  answers?: ReadonlyArray<ClassifierResult | Promise<ClassifierResult>>;
  before?: ExtensionFactory;
  extension?: ExtensionFactory;
  active?: string;
  interactive?: boolean;
  manager?: (cwd: string) => SessionManager;
};

export async function sessionWith(setup: Setup) {
  const cwd = mkdtempSocketSync("pi-continue-");
  const agentDir = join(cwd, "agent");
  mkdirSync(agentDir);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(EPOCH);
  vi.stubEnv("HOME", cwd);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    throw new Error("Network forbidden in pi-continue tests");
  });
  vi.stubGlobal("fetch", fetch);
  onTestFinished(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(cwd, { recursive: true, force: true });
    expect(fetch).not.toHaveBeenCalled();
  });

  return {
    ...(await openSession(setup, cwd, agentDir)),
    reopen: async (path: string, next: Setup) =>
      openSession({ ...next, manager: () => SessionManager.open(path, cwd) }, cwd, agentDir),
  };
}

async function openSession(setup: Setup, cwd: string, agentDir: string) {
  const requests: Array<TranscriptContext["messages"]> = [];
  const probes = vi.fn<() => void>();
  const notices = vi.fn<ExtensionUIContext["notify"]>();
  const status = vi.fn<ExtensionUIContext["setStatus"]>();
  const errors = vi.fn<(error: ExtensionError) => void>();
  const settled = vi.fn<(aborted: boolean) => void>();
  const boundaries: Array<AgentBeforeSettleEvent> = [];
  const started = Promise.withResolvers<undefined>();
  const registry = classifier(...(setup.answers ?? []));
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: false },
    compaction: { enabled: false },
  });
  const manager = setup.manager?.(cwd) ?? SessionManager.inMemory(cwd);
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(agentDir, "catalog"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  onTestFinished(async () => {
    await runtime.dispose();
  });
  const offlineUI = Promise.withResolvers<ExtensionUIContext>();
  const offline: ExtensionFactory = (pi) => {
    pi.on("session_start", (_event, ctx) => {
      offlineUI.resolve(ctx.ui);
    });
    pi.registerTool({
      name: "probe",
      label: "Probe",
      description: "Return synthetic evidence",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => {
        probes();
        return { content: [{ type: "text", text: "removed output" }], details: {} };
      },
    });
    pi.registerProvider(provider, {
      name: "Offline provider",
      api,
      baseUrl: "scripted://offline",
      apiKey: "offline-placeholder",
      models: [OPUS, ASTRA, UNSUPPORTED].map((id) => ({ id, ...config })),
      streamSimple: (active, context, options) => {
        const index = requests.length;
        requests.push([...context.messages]);
        const step = setup.steps[index];
        if (step === undefined) {
          throw new Error(`Unexpected model request ${index + 1}`);
        }
        if (typeof step === "string") {
          return scriptedTurn(active, [], step);
        }
        if ("call" in step) {
          const call: ToolCall = {
            type: "toolCall",
            id: `call-${index}`,
            name: step.call,
            arguments: {},
          };
          return scriptedTurn(active, [call], "");
        }
        const stream = createAssistantMessageEventStream();
        started.resolve(undefined);
        void Promise.resolve(step.hold).then(() => {
          const stop = options?.signal?.aborted === true ? "aborted" : (step.stop ?? "stop");
          const message = assistant(
            step.modelId ?? active.id,
            [{ type: "text", text: step.text }],
            stop,
          );
          if (stop === "error" || stop === "aborted") {
            stream.push({ type: "error", reason: stop, error: message });
          } else {
            stream.push({ type: "done", reason: stop, message });
          }
          stream.end(message);
          return message;
        });
        return stream;
      },
    });
  };
  const observe: ExtensionFactory = (pi) => {
    pi.on("agent_before_settle", (event) => {
      boundaries.push(event);
    });
    pi.on("agent_settled", (event) => {
      settled(event.aborted);
    });
  };
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      offline,
      ...(setup.before === undefined ? [] : [setup.before]),
      setup.extension ?? registerContinue,
      observe,
    ],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    sessionManager: manager,
    modelRuntime: runtime,
    model: model(setup.active ?? OPUS),
    resourceLoader: loader,
    noTools: "builtin",
  });
  onTestFinished(() => {
    session.dispose();
    expect(errors).not.toHaveBeenCalled();
  });
  const classify = vi.spyOn(runtime, "classify").mockImplementation(registry.classify);
  const lookup = vi.spyOn(runtime, "getModelOfType").mockImplementation(registry.findOfType);
  onTestFinished(() => {
    classify.mockRestore();
    lookup.mockRestore();
  });
  await session.bindExtensions({ mode: "print", onError: errors });
  if (setup.interactive !== false) {
    const ui = await offlineUI.promise;
    await session.bindExtensions({
      mode: "tui",
      uiContext: { ...ui, notify: notices, setStatus: status },
    });
  }
  return {
    session,
    manager,
    requests,
    probes,
    notices,
    status,
    boundaries,
    settled,
    started: started.promise,
    asks: registry.classify,
    decisions: () =>
      manager
        .getBranch()
        .flatMap((entry) =>
          entry.type === "custom" && entry.customType === "pi-continue-decision"
            ? [entry.data]
            : [],
        ),
    nudges: () =>
      manager
        .getBranch()
        .filter((entry) => entry.type === "custom_message" && entry.customType === "pi-continue"),
    cancellations: () =>
      manager
        .getBranch()
        .filter((entry) => entry.type === "custom" && entry.customType === "pi-continue-cancelled"),
    sent: (index: number) =>
      requests[index]?.flatMap((message) =>
        typeof message.content === "string"
          ? [message.content]
          : message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
      ),
  };
}
