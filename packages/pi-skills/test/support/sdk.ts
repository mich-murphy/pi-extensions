import { join } from "node:path";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
  AgentSession,
  AgentSessionRuntime,
  ExtensionError,
  InlineExtension,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import piSkills from "../../index.ts";
import type { Workspace } from "./files.ts";
import { cleanEmptyRegistry } from "./registry.ts";
import {
  registerSkillsProvider,
  scriptedModelId,
  scriptedProviderId,
} from "./scripted-provider.ts";
import type { ProviderRequest, Script } from "./scripted-provider.ts";

export type SdkOptions = {
  cwd?: string;
  sessionManager?: SessionManager;
  settings?: NonNullable<Parameters<typeof SettingsManager.inMemory>[0]>;
  tools?: Array<string>;
  customTools?: Array<ToolDefinition>;
  beforeSkills?: Array<InlineExtension>;
  loader?: Pick<
    NonNullable<Parameters<typeof createAgentSessionServices>[0]["resourceLoaderOptions"]>,
    "additionalSkillPaths" | "skillsOverride" | "agentsFilesOverride"
  >;
  script?: Script;
};

export type ScriptedSdk = AsyncDisposable & {
  runtime: AgentSessionRuntime;
  session: AgentSession;
  requests: Array<ProviderRequest>;
  errors: Array<ExtensionError>;
};

export async function scriptedSdk(
  fixture: Workspace,
  options: SdkOptions = {},
): Promise<ScriptedSdk> {
  const { agentDir } = fixture;
  if (getAgentDir() !== agentDir) {
    throw new Error("Activate the test workspace before starting Pi");
  }
  const cwd = options.cwd ?? fixture.cwd;
  const sessionManager = options.sessionManager ?? SessionManager.inMemory(cwd);
  const requests: Array<ProviderRequest> = [];
  const errors: Array<ExtensionError> = [];
  const cleanupRegistry = cleanEmptyRegistry();
  const runtime = await createAgentSessionRuntime(
    async (target) => {
      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
        refreshOnCreate: false,
        allowModelNetwork: false,
      });
      try {
        const settingsManager = SettingsManager.inMemory(
          {
            cacheWarming: "off",
            retry: { enabled: false },
            ...options.settings,
          },
          { projectTrusted: true },
        );
        const services = await createAgentSessionServices({
          ...target,
          modelRuntime,
          settingsManager,
          resourceLoaderOptions: {
            noExtensions: true,
            noThemes: true,
            noPromptTemplates: true,
            ...options.loader,
            extensionFactories: [
              (pi) => {
                registerSkillsProvider(pi, (request, index) => {
                  requests.push(request);
                  return options.script?.(request, index) ?? [];
                });
              },
              ...(options.beforeSkills ?? []),
              piSkills,
            ],
          },
        });
        const model = modelRuntime.getModel(scriptedProviderId, scriptedModelId);
        if (!model) {
          throw new Error("Pi did not register the scripted model");
        }
        const result = await createAgentSessionFromServices({
          services,
          sessionManager: target.sessionManager,
          model,
          ...(target.sessionStartEvent ? { sessionStartEvent: target.sessionStartEvent } : null),
          ...(options.tools ? { tools: options.tools } : null),
          ...(options.customTools ? { customTools: options.customTools } : null),
        });
        return { ...result, services, diagnostics: services.diagnostics };
      } catch (error) {
        await modelRuntime.dispose();
        throw error;
      }
    },
    { cwd, agentDir, sessionManager },
  );
  const dispose = async () => {
    try {
      await runtime.dispose();
    } finally {
      try {
        await runtime.services.modelRuntime.dispose();
      } finally {
        cleanupRegistry();
      }
    }
  };
  try {
    await runtime.session.bindExtensions({
      mode: "rpc",
      onError: (error) => {
        errors.push(error);
      },
    });
    return {
      runtime,
      get session() {
        return runtime.session;
      },
      requests,
      errors,
      [Symbol.asyncDispose]: dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
