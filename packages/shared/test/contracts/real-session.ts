import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  createAgentSession,
  initTheme,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type Step = () => Promise<Partial<AssistantMessage>> | Partial<AssistantMessage>;

export type Factory = (pi: ExtensionAPI) => void;

const MODEL = {
  id: "scripted",
  name: "Scripted",
  api: "scripted",
  provider: "scripted",
  baseUrl: "scripted://offline",
  reasoning: false,
  input: ["text" as const],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8192,
};

const USAGE = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export async function realSession(options: {
  readonly dir?: string;
  readonly factories: ReadonlyArray<Factory>;
  readonly steps: ReadonlyArray<Step>;
}) {
  initTheme(undefined, false);
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "contract-"));
  const contexts: Array<Context> = [];
  const errors: Array<unknown> = [];

  const settingsManager = SettingsManager.inMemory(
    { retry: { enabled: false }, compaction: { enabled: false } },
    { projectTrusted: true },
  );

  const scripted: Factory = (pi) => {
    pi.registerProvider("scripted", {
      api: "scripted",
      apiKey: "offline",
      baseUrl: "scripted://offline",
      models: [{ ...MODEL }],
      streamSimple: (model, context) => {
        const stream = createAssistantMessageEventStream();
        const step = options.steps[contexts.length];
        contexts.push(structuredClone(context));

        const respond = async (): Promise<void> => {
          const message: AssistantMessage = {
            role: "assistant",
            content: [{ type: "text", text: "done" }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: USAGE,
            stopReason: "stop",
            timestamp: Date.now(),
            ...(await step?.()),
          };

          if (message.stopReason === "error") {
            stream.push({ type: "error", reason: "error", error: message });
          } else {
            stream.push({ type: "done", reason: "stop", message });
          }

          stream.end(message);
        };

        respond().catch((error: unknown) => errors.push(error));

        return stream;
      },
    });
  };

  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    extensionFactories: [scripted, ...options.factories],
  });

  await resourceLoader.reload();
  const sessionManager = SessionManager.inMemory(dir);

  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    model: MODEL,
    resourceLoader,
    settingsManager,
    sessionManager,
  });

  await session.bindExtensions({ mode: "rpc", onError: (error) => errors.push(error) });

  return {
    session,
    sessionManager,
    contexts,
    errors,
    dispose: async () => {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();

      if (options.dir === undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
