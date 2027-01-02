import { join } from "node:path";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
  CreateAgentSessionOptions,
  CreateAgentSessionResult,
  ExtensionContext,
  ExtensionFactory,
  ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import registerClaudeProvider from "../../index";
import { assertInWorkspace } from "./workspace";
import type { Workspace } from "./workspace";

export type OfflineSessionOptions = Pick<
  CreateAgentSessionOptions,
  "model" | "tools" | "sessionManager"
> & {
  readonly mode?: ExtensionContext["mode"];
  readonly streamSimple: NonNullable<ProviderConfig["streamSimple"]>;
  readonly settings?: Parameters<typeof SettingsManager.inMemory>[0];
  readonly extensions?: Array<ExtensionFactory>;
};

export async function withOfflineSession<T>(
  workspace: Workspace,
  {
    sessionManager,
    mode,
    streamSimple,
    settings,
    extensions = [],
    ...sessionOptions
  }: OfflineSessionOptions,
  run: (session: CreateAgentSessionResult["session"]) => Promise<T>,
): Promise<T> {
  assertInWorkspace(workspace);
  const { cwd, agentDir } = workspace;
  const settingsManager = SettingsManager.inMemory({
    ...settings,
    retry: { ...settings?.retry, enabled: false },
    compaction: { ...settings?.compaction, enabled: false },
    cacheWarming: "off",
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    noThemes: true,
    extensionFactories: [
      (pi) => {
        registerClaudeProvider({
          ...pi,
          registerProvider(name, config) {
            pi.registerProvider(name, { ...config, streamSimple });
          },
        });
      },
      ...(settings?.codemode?.mode === undefined ? [] : [createCodemodeExtension()]),
      ...extensions,
    ],
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
  });
  try {
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      ...sessionOptions,
      modelRuntime,
      resourceLoader,
      settingsManager,
      sessionManager: sessionManager ?? SessionManager.inMemory(cwd),
    });
    try {
      const id = sessionOptions.model?.id ?? settings?.defaultModel ?? "claude-sonnet-5-6";
      const model = modelRuntime.getModel("claude", id);
      if (model === undefined) {
        throw new Error(`test setup: no registered offline Claude model ${id}`);
      }
      if (model !== session.model) {
        await session.setModel(model);
      }
      await session.bindExtensions(mode === undefined ? {} : { mode });
      return await run(session);
    } finally {
      try {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        session.dispose();
      }
    }
  } finally {
    await modelRuntime.dispose();
  }
}
