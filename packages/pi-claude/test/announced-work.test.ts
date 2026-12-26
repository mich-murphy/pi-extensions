import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  createAgentSession,
  DefaultResourceLoader,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import registerClaudeProvider from "../index";

const announcement = "The parser is fixed. I'm now adding the regression test.";
const question = "Did your last message say you were doing";
const cleanups: Array<() => Promise<void>> = [];

async function scriptedSession(
  replies: ReadonlyArray<string>,
  { provider = "claude", hasUI = true } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "announced-work-"));
  const faux = fauxProvider({ provider });
  const requests: Array<string> = [];
  faux.setResponses(
    replies.map((reply) => (context: Context) => {
      requests.push(JSON.stringify(context.messages));

      return fauxAssistantMessage(reply);
    }),
  );
  const modelRuntime = await ModelRuntime.create({
    authPath: join(directory, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey(provider, "offline");
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: false },
    compaction: { enabled: false },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    extensionFactories: [
      (pi) => {
        registerClaudeProvider({ ...pi, registerProvider: () => undefined });
      },
    ],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: directory,
    model: faux.getModel(),
    modelRuntime,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(directory),
    tools: [],
  });
  cleanups.push(async () => {
    session.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  initTheme();
  await session.bindExtensions(
    hasUI ? { uiContext: { ...session.extensionRunner.getUIContext() } } : {},
  );

  return { session, requests };
}

describe("announced work check", () => {
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      await cleanup();
    }
  });

  test("a reply that announces work and stops is asked once to start it", async () => {
    const { session, requests } = await scriptedSession([announcement, announcement, "unused"]);

    await session.prompt("Fix the parser and test it");

    expect(requests).toHaveLength(2);
    expect(requests[0]).not.toContain(question);
    expect(requests[1]).toContain(question);
  });

  test("a Done reply leaves the original answer last and is hidden from later requests", async () => {
    const { session, requests } = await scriptedSession([announcement, "Done.", "Next answer"]);

    await session.prompt("Fix the parser and test it");
    expect(session.getLastAssistantText()).toBe(announcement);

    await session.prompt("Thanks");
    expect(requests).toHaveLength(3);
    expect(requests[2]).toContain("adding the regression test");
    expect(requests[2]).not.toContain(question);
    expect(requests[2]).not.toContain("Done.");
  });

  test("a reply that carries on stays in the session", async () => {
    const { session } = await scriptedSession([announcement, "I added the regression test."]);

    await session.prompt("Fix the parser and test it");

    expect(session.getLastAssistantText()).toBe("I added the regression test.");
  });

  test("each prompt gets its own check", async () => {
    const { session, requests } = await scriptedSession([
      announcement,
      "Done.",
      announcement,
      "Done.",
    ]);

    await session.prompt("First");
    await session.prompt("Second");

    expect(requests).toHaveLength(4);
  });

  test.each([
    ["a finished answer", "The parser is fixed and tested."],
    ["a question", "I'm adding the regression test next. Should it cover Windows?"],
    ["waiting", "The build has started and I'm waiting for it."],
    ["an announcement in code", 'I changed the text to `I\'m now adding "x"`.'],
    ["an announcement far from the end", `${announcement} ${"All of it passed. ".repeat(60)}`],
  ])("%s is left alone", async (_name, reply) => {
    const { session, requests } = await scriptedSession([reply, "unused"]);

    await session.prompt("Fix the parser and test it");

    expect(requests).toHaveLength(1);
  });

  test.each([
    ["another provider", { provider: "openai" }],
    ["a session without a UI, such as a subagent", { hasUI: false }],
  ])("%s is left alone", async (_name, options) => {
    const { session, requests } = await scriptedSession([announcement, "unused"], options);

    await session.prompt("Fix the parser and test it");

    expect(requests).toHaveLength(1);
  });
});
