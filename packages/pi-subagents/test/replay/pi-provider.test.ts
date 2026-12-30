import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeContext } from "@earendil-works/pi-ai";
import type { Model } from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader,
  ExtensionRunner,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";
import providerExtension from "../fixtures/replay-provider.ts";
import { marker, resultOf, scriptsKey } from "./script.ts";

const model: Model<string> = {
  api: "subagents-replay-script",
  provider: "fixture",
  id: "one",
  name: "Scripted",
  baseUrl: "scripted://offline",
  input: ["text"],
  reasoning: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8192,
};

const user = (id: number) => ({ role: "user" as const, content: marker(id), timestamp: 0 });

describe("the replay provider", () => {
  test("the starting prompt chooses the script even with a later user input in the first request", async () => {
    const dir = await mkdtemp(join(tmpdir(), "replay-provider-"));
    try {
      const script = join(dir, "script.json");
      await writeFile(
        script,
        JSON.stringify([{ id: 1, ms: 0, toolUses: 0, resultChars: 3, status: "completed" }]),
      );
      vi.stubEnv(scriptsKey, script);
      const loader = new DefaultResourceLoader({
        cwd: dir,
        agentDir: dir,
        settingsManager: SettingsManager.inMemory(),
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [providerExtension],
      });
      await loader.reload();
      const { extensions, runtime } = loader.getExtensions();
      const [registration] = runtime.pendingProviderRegistrations;
      const models = new ModelRegistry(
        await ModelRuntime.create({
          authPath: "/dev/null",
          modelsPath: null,
          refreshOnCreate: false,
          allowModelNetwork: false,
        }),
      );
      const runner = new ExtensionRunner(
        extensions,
        runtime,
        dir,
        SessionManager.inMemory(dir),
        models,
      );
      await runner.emitBeforeAgentStart({ messageType: "user", prompt: marker(1) }, { cwd: dir });
      const stream = registration?.config.streamSimple;
      expect.assert(stream !== undefined);
      await expect(
        stream(model, normalizeContext({ messages: [user(1), user(2)] })).result(),
      ).resolves.toMatchObject({
        content: [{ type: "text", text: resultOf(1, 3) }],
      });
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
