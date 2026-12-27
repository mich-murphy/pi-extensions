import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  createAgentSession,
  DefaultResourceLoader,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect } from "vitest";
import peers from "../index.js";
import { authored, cleanups, gateway, other, peer } from "./adapter-gateway-fixture.js";

export function restoreAgentDir(previous: string | undefined): void {
  if (previous === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
  } else {
    process.env.PI_CODING_AGENT_DIR = previous;
  }
}

export async function offlinePeersSession(
  options: {
    readonly tools?: Array<string>;
    readonly factories?: Array<ExtensionFactory>;
    readonly mode?: ExtensionContext["mode"];
    readonly configured?: boolean;
  } = {},
) {
  const { tools, factories = [peers], mode = "print", configured = true } = options;
  const fixture = await gateway(() => undefined);
  const directory = await mkdtemp(join(tmpdir(), "psc-sdk-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;
  cleanups.push(async () => {
    restoreAgentDir(previous);
    await rm(directory, { recursive: true, force: true });
  });
  const configure = async () =>
    writeFile(join(directory, "pi-peers.json"), JSON.stringify(fixture.config));
  const authPath = join(directory, "auth.json");
  await writeFile(authPath, JSON.stringify({ faux: { type: "api_key", key: "faux" } }));
  const faux = fauxProvider({ provider: "faux" });
  const modelRuntime = await ModelRuntime.create({
    authPath,
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: false },
    compaction: { enabled: false, keepRecentTokens: 1 },
  });
  settingsManager.setProjectTrusted(true);
  const resourceLoader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager,
    extensionFactories: factories,
  });
  await resourceLoader.reload();
  const manager = SessionManager.inMemory(directory);
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: directory,
    model: faux.getModel(),
    modelRuntime,
    settingsManager,
    resourceLoader,
    sessionManager: manager,
    ...(tools === undefined ? null : { tools }),
  });
  cleanups.push(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  });
  const errors: Array<string> = [];
  initTheme();

  if (configured) {
    await configure();
  }

  const notified: Array<string> = [];
  const uiContext = {
    ...session.extensionRunner.getUIContext(),
    notify: (message: string) => {
      notified.push(message);
    },
  };

  await session.bindExtensions({
    mode,
    ...(mode === "print" ? null : { uiContext }),
    onError: ({ error }) => {
      errors.push(error);
    },
  });

  const registration = () => fixture.requests.findLast((request) => request.op === "register");

  if (configured) {
    await expect.poll(registration).toBeDefined();
  }

  const deliver = async (key: string) => {
    const target = registration();
    assert(target?.op === "register");
    const rid = key.repeat(32);
    fixture.sendFrame({
      v: 2,
      op: "deliver",
      rid,
      from: other,
      to: { ...peer, sessionId: target.sessionId, runtimeNonce: target.runtimeNonce },
      scopeId: "team",
      budgetMs: 15_000,
      message: authored(rid),
    });
    await expect
      .poll(() => fixture.replies.find((reply) => reply.rid === rid)?.outcome)
      .toMatchObject({ tag: "admitted" });
  };
  const notices = () =>
    manager
      .getEntries()
      .filter((entry) => entry.type === "custom_message" && entry.customType === "peers-wake");

  const restart = async () => {
    const previousNonce = registration()?.runtimeNonce;
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "new" });
    await session.extensionRunner.emit({ type: "session_start", reason: "new" });
    await expect.poll(() => registration()?.runtimeNonce).not.toBe(previousNonce);
  };

  return { session, faux, configure, restart, deliver, notices, notified, errors };
}
