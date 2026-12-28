import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  initTheme,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { getSubagentsService } from "@gotgenes/pi-subagents";
import { afterEach, assert, describe, expect, test, vi } from "vitest";
import { scriptedTurn } from "../../../test-support/scripted-turn";
import finish from "../index";

const SUBAGENTS = fileURLToPath(
  new URL("../../../node_modules/@gotgenes/pi-subagents/src/index.ts", import.meta.url),
);
const PROMPT = "Fix the parser";
const ANNOUNCEMENT = "The parser is fixed.\n\nI'm now adding the regression test.";
const PUSH = "Automated check from the harness";
const cleanups: Array<() => Promise<void>> = [];

const scripted = {
  id: "scripted",
  name: "Scripted",
  reasoning: false,
  input: ["text" as const],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8192,
};

const spawn: ToolCall = {
  type: "toolCall",
  id: "spawn",
  name: "subagent",
  arguments: {
    subagent_type: "general-purpose",
    description: "Review it",
    prompt: "CHILD TASK",
    run_in_background: true,
  },
};

type Step = {
  readonly reply: string | ((transcript: string) => ToolCall);
  readonly after?: Promise<unknown>;
};

function agentId(transcript: string): string {
  return /Agent ID: (?<id>[\w-]+)/u.exec(transcript)?.groups?.id ?? "";
}

async function play(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  { reply, after }: Step,
  model: Parameters<typeof scriptedTurn>[0],
  transcript: string,
): Promise<void> {
  await after;
  const turn =
    typeof reply === "string"
      ? scriptedTurn(model, [], reply)
      : scriptedTurn(model, [reply(transcript)], "");

  for await (const event of turn) {
    stream.push(event);
  }

  stream.end(await turn.result());
}

async function start(
  steps: ReadonlyArray<Step>,
  child: Step,
  childAsked: () => void,
  childDone: () => void,
) {
  const directory = await mkdtemp(join(tmpdir(), "pi-finish-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", directory);
  await writeFile(join(directory, "settings.json"), JSON.stringify({ extensions: [SUBAGENTS] }));
  const requests: Array<string> = [];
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
    additionalExtensionPaths: [SUBAGENTS],
    extensionFactories: [
      (pi) => {
        pi.events.on("subagents:completed", childDone);
        pi.registerProvider("finish-test", {
          name: "Offline scripted model",
          baseUrl: "scripted://offline",
          apiKey: "scripted-offline",
          api: "finish-scripted",
          models: [scripted],
          streamSimple: (model, context) => {
            const transcript = JSON.stringify(context.messages);
            const isParent = transcript.includes(PROMPT);

            if (isParent) {
              requests.push(JSON.stringify(context.messages.at(-1)));
            } else {
              childAsked();
            }

            const step = isParent ? steps[requests.length - 1] : child;
            assert(step !== undefined, "unexpected model request");
            const stream = createAssistantMessageEventStream();
            void play(stream, step, model, transcript);

            return stream;
          },
        });
        finish(pi);
      },
    ],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: directory,
    model: {
      ...scripted,
      api: "finish-scripted",
      provider: "finish-test",
      baseUrl: "scripted://offline",
    },
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.create(directory, join(directory, "sessions")),
    tools: ["subagent", "get_subagent_result"],
  });
  cleanups.push(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  initTheme();
  await session.bindExtensions({
    uiContext: { ...session.extensionRunner.getUIContext(), notify: () => undefined },
  });

  return { requests, session };
}

describe("background subagents", () => {
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      await cleanup();
    }

    vi.unstubAllEnvs();
  });

  test("does not continue while a background subagent is still running", async () => {
    const asked = Promise.withResolvers<true>();
    const release = Promise.withResolvers<true>();
    const { requests, session } = await start(
      [
        { reply: () => spawn },
        { reply: ANNOUNCEMENT, after: asked.promise },
        { reply: "All done." },
      ],
      { reply: "Reviewed.", after: release.promise },
      () => {
        asked.resolve(true);
      },
      () => undefined,
    );
    await session.prompt(PROMPT);

    expect(requests).toHaveLength(2);
    release.resolve(true);
    await vi.waitFor(() => {
      expect(requests).toHaveLength(3);
    });
    await session.waitForIdle();
    expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(PUSH);
  });

  test("lets a result that arrived during the last reply go first", async () => {
    const done = Promise.withResolvers<true>();
    const { requests, session } = await start(
      [
        { reply: () => spawn },
        { reply: ANNOUNCEMENT, after: done.promise },
        { reply: "All done." },
      ],
      { reply: "Reviewed." },
      () => undefined,
      () => {
        done.resolve(true);
      },
    );
    await session.prompt(PROMPT);
    await vi.waitFor(() => {
      expect(requests).toHaveLength(3);
    });
    await session.waitForIdle();

    expect(requests[2]).toContain("Review it");
    expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(PUSH);
  });

  test("continues once the subagent's result has been collected", async () => {
    const { requests, session } = await start(
      [
        { reply: () => spawn },
        {
          reply: (transcript) => ({
            type: "toolCall",
            id: "collect",
            name: "get_subagent_result",
            arguments: { agent_id: agentId(transcript), wait: true },
          }),
        },
        { reply: ANNOUNCEMENT },
        { reply: "Done." },
      ],
      { reply: "Reviewed." },
      () => undefined,
      () => undefined,
    );
    await session.prompt(PROMPT);

    expect(requests).toHaveLength(4);
    expect(requests[3]).toContain(PUSH);
  });

  test("waits for every result when two arrive during the last reply", async () => {
    const first = Promise.withResolvers<true>();
    const second = Promise.withResolvers<true>();
    const waiting = [first, second];
    const { requests, session } = await start(
      [
        { reply: () => spawn },
        { reply: () => ({ ...spawn, id: "spawn-2" }) },
        { reply: ANNOUNCEMENT, after: Promise.all([first.promise, second.promise]) },
        { reply: ANNOUNCEMENT },
        { reply: "All done." },
      ],
      { reply: "Reviewed." },
      () => undefined,
      () => {
        waiting.shift()?.resolve(true);
      },
    );
    await session.prompt(PROMPT);
    await vi.waitFor(() => {
      expect(requests).toHaveLength(5);
    });
    await session.waitForIdle();

    expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(PUSH);
  });

  test("still waits for a result after a failed attempt to collect it", async () => {
    const done = Promise.withResolvers<true>();
    const { requests, session } = await start(
      [
        { reply: () => spawn },
        {
          after: done.promise,
          reply: (transcript) => ({
            type: "toolCall",
            id: "collect",
            name: "get_subagent_result",
            arguments: { agent_id: agentId(transcript), wait: true, timeout: 0 },
          }),
        },
        { reply: ANNOUNCEMENT },
        { reply: "All done." },
      ],
      { reply: "Reviewed." },
      () => undefined,
      () => {
        done.resolve(true);
      },
    );
    await session.prompt(PROMPT);
    await vi.waitFor(() => {
      expect(requests).toHaveLength(4);
    });
    await session.waitForIdle();

    expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(PUSH);
  });

  test("continues again after a subagent's result has been delivered", async () => {
    const done = Promise.withResolvers<true>();
    const { requests, session } = await start(
      [
        { reply: () => spawn },
        { reply: ANNOUNCEMENT, after: done.promise },
        { reply: ANNOUNCEMENT },
        { reply: "Done." },
      ],
      { reply: "Reviewed." },
      () => undefined,
      () => {
        done.resolve(true);
      },
    );
    await session.prompt(PROMPT);
    await vi.waitFor(() => {
      expect(requests).toHaveLength(4);
    });
    await session.waitForIdle();

    expect(requests[2]).toContain("Review it");
    expect(requests[3]).toContain(PUSH);
  });

  test("continues after a finished subagent was resumed in the foreground", async () => {
    const done = Promise.withResolvers<true>();
    const { requests, session } = await start(
      [
        { reply: () => spawn },
        {
          after: done.promise,
          reply: (transcript) => ({
            ...spawn,
            id: "resume",
            arguments: {
              ...spawn.arguments,
              prompt: "CHILD TASK again",
              resume: agentId(transcript),
              run_in_background: false,
            },
          }),
        },
        { reply: ANNOUNCEMENT },
        { reply: "Done." },
      ],
      { reply: "Reviewed." },
      () => undefined,
      () => {
        done.resolve(true);
      },
    );
    await session.prompt(PROMPT);

    expect(requests).toHaveLength(4);
    expect(requests[3]).toContain(PUSH);
  });

  test("continues on the next prompt when a result was claimed and never delivered", async () => {
    const { requests, session } = await start(
      [
        { reply: () => spawn },
        {
          reply: (transcript) => ({
            type: "toolCall",
            id: "collect",
            name: "get_subagent_result",
            arguments: { agent_id: agentId(transcript), wait: true },
          }),
        },
        { reply: "Noted." },
        { reply: ANNOUNCEMENT },
        { reply: "Done." },
      ],
      { reply: "Reviewed." },
      () => undefined,
      () => undefined,
    );
    const service = getSubagentsService();
    assert(service !== undefined);
    await session.prompt(PROMPT);
    const resumed = await service.resume(
      agentId(JSON.stringify(session.sessionManager.getEntries())),
      "CHILD TASK again",
      { claimOutcome: true },
    );
    expect(resumed.kind).toBe("resumed");
    await session.prompt("Carry on");

    expect(requests).toHaveLength(5);
    expect(requests[4]).toContain(PUSH);
  });

  test("still waits for a result when the user sends a message during the turn", async () => {
    const done = Promise.withResolvers<true>();
    const release = Promise.withResolvers<true>();
    const { requests, session } = await start(
      [
        { reply: () => spawn },
        { reply: "Noted.", after: release.promise },
        { reply: ANNOUNCEMENT },
        { reply: "All done." },
      ],
      { reply: "Reviewed." },
      () => undefined,
      () => {
        done.resolve(true);
      },
    );
    const running = session.prompt(PROMPT);
    await done.promise;
    await session.prompt("Also update the docs", { streamingBehavior: "followUp" });
    release.resolve(true);
    await running;
    await vi.waitFor(() => {
      expect(requests).toHaveLength(4);
    });
    await session.waitForIdle();

    expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(PUSH);
  });

  test("still waits for a result when another extension sends the next prompt", async () => {
    const { requests, session } = await start(
      [
        { reply: () => spawn },
        {
          reply: (transcript) => ({
            type: "toolCall",
            id: "collect",
            name: "get_subagent_result",
            arguments: { agent_id: agentId(transcript), wait: true },
          }),
        },
        { reply: "Noted." },
        { reply: ANNOUNCEMENT },
      ],
      { reply: "Reviewed." },
      () => undefined,
      () => undefined,
    );
    const service = getSubagentsService();
    assert(service !== undefined);
    await session.prompt(PROMPT);
    await service.resume(
      agentId(JSON.stringify(session.sessionManager.getEntries())),
      "CHILD TASK again",
      { claimOutcome: true },
    );
    await session.prompt("Carry on", { source: "extension" });

    expect(requests).toHaveLength(4);
  });
});
