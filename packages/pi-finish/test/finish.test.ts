import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  initTheme,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { AgentSession, BoundaryResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, assert, describe, expect, test, vi } from "vitest";
import { scriptedTurn } from "../../../test-support/scripted-turn";
import { registerFinish } from "../finish";

const ANNOUNCEMENT = "The parser is fixed.\n\nI'm now adding the regression test.";
const PUSH = "Automated check from the harness";
const PROBE = { calls: "probe" } as const;
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const cleanups: Array<() => Promise<void>> = [];

const scripted = {
  id: "scripted",
  name: "Scripted",
  reasoning: false,
  input: ["text" as const],
  cost,
  contextWindow: 200_000,
  maxTokens: 8192,
};

type CutOff = { readonly cutOff: string };

function cutOffTurn(model: Parameters<typeof scriptedTurn>[0], text: string) {
  const stream = createAssistantMessageEventStream();

  void (async () => {
    const message = await scriptedTurn(model, [], text).result();
    const partial = { ...message, stopReason: "length" as const };
    stream.push({ type: "start", partial });
    stream.push({ type: "done", reason: "length", message: partial });
    stream.end(partial);
  })();

  return stream;
}

async function start(
  turns: ReadonlyArray<string | typeof PROBE | CutOff>,
  {
    hasUI = true,
    awaitingSubagents = false,
    onRequest = [],
    compaction = { enabled: false },
    before = () => undefined,
  }: {
    readonly hasUI?: boolean;
    readonly awaitingSubagents?: boolean;
    readonly compaction?: {
      readonly enabled: boolean;
      readonly reserveTokens?: number;
      readonly keepRecentTokens?: number;
    };
    readonly before?: (pi: ExtensionAPI) => void;
    readonly onRequest?: ReadonlyArray<(session: AgentSession) => void>;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "pi-finish-"));
  const requests: Array<string> = [];
  const counts = { probes: 0 };
  const running: { session?: AgentSession } = {};
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: false },
    compaction,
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
        pi.registerProvider("finish-test", {
          name: "Offline scripted model",
          baseUrl: "scripted://offline",
          apiKey: "scripted-offline",
          api: "finish-scripted",
          models: [scripted],
          streamSimple: (model, context) => {
            const index = requests.length;
            const turn = turns[index];
            requests.push(JSON.stringify(context.messages.at(-1)));
            assert(turn !== undefined, "unexpected model request");
            assert(running.session !== undefined);
            onRequest[index]?.(running.session);

            if (typeof turn !== "string" && "cutOff" in turn) {
              return cutOffTurn(model, turn.cutOff);
            }

            return typeof turn === "string"
              ? scriptedTurn(model, [], turn)
              : scriptedTurn(
                  model,
                  [{ type: "toolCall", id: `probe-${index}`, name: "probe", arguments: {} }],
                  "",
                );
          },
        });
        pi.registerTool({
          name: "probe",
          label: "Probe",
          description: "Probe",
          parameters: Type.Object({}),
          async execute() {
            counts.probes += 1;

            return { content: [{ type: "text", text: "probed" }], details: undefined };
          },
        });
        before(pi);
        registerFinish(pi, { awaitingSubagents: () => awaitingSubagents });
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
    sessionManager: SessionManager.inMemory(directory),
    tools: ["probe"],
  });
  running.session = session;
  cleanups.push(async () => {
    session.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  initTheme();
  await session.bindExtensions(
    hasUI
      ? { uiContext: { ...session.extensionRunner.getUIContext(), notify: () => undefined } }
      : {},
  );

  return { session, requests, counts };
}

describe("automatic continue", () => {
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      await cleanup();
    }
  });

  test("continues a turn that announced work and made no tool call", async () => {
    const { session, requests, counts } = await start([ANNOUNCEMENT, PROBE, "Test added."]);
    await session.prompt("Fix the parser and test it");

    expect(counts.probes).toBe(1);
    expect(requests).toHaveLength(3);
    expect(requests[1]).toContain(PUSH);
  });

  test("continues again when the resumed work ends on another announcement", async () => {
    const { session, requests, counts } = await start([
      ANNOUNCEMENT,
      PROBE,
      ANNOUNCEMENT,
      PROBE,
      "Test added.",
    ]);
    await session.prompt("Fix the parser and test it");

    expect(counts.probes).toBe(2);
    expect(requests).toHaveLength(5);
  });

  test("stops when a push leads to no tool call", async () => {
    const { session, requests } = await start([ANNOUNCEMENT, ANNOUNCEMENT]);
    await session.prompt("Fix the parser and test it");

    expect(requests).toHaveLength(2);
  });

  test("stops pushing after three pushes for one prompt, and starts afresh on the next", async () => {
    const cycle = [ANNOUNCEMENT, PROBE];
    const { session, requests } = await start([
      ...Array.from({ length: 3 }, () => cycle).flat(),
      ANNOUNCEMENT,
      ANNOUNCEMENT,
      "Done.",
    ]);
    await session.prompt("Fix the parser and test it");
    expect(requests).toHaveLength(7);

    await session.prompt("Keep going");
    expect(requests).toHaveLength(9);
    expect(requests[8]).toContain(PUSH);
  });

  test.each([
    ["a finished report", "I fixed the parser and all tests pass."],
    ["a question", "Should I use the new parser?\n\nI'm leaning towards it, and drafting it now."],
    ["work that waits for the user", "I'm preparing the release once you approve it."],
    ["work that waits for a reviewer", "I'm merging it after the reviewers report."],
    ["a pause for approval", "I'm pausing here. Please approve the deployment."],
    ["a CI run being watched", "I'm watching CI, which is still pending."],
    ["standing by for a login", "I'm standing by for you to sign in."],
    ["work held for approval", "I'm running the migration as soon as you approve it."],
    ["work pending approval", "I'm proceeding with deployment pending approval from you."],
    ["doing nothing for now", "I'm doing nothing until CI passes."],
    ["a login being awaited", "I'm awaiting your login."],
    ["a statement of waiting", "I'm waiting for CI."],
    ["an announcement only inside code", "Here is the text:\n\n```\nI'm now running it.\n```"],
  ])("leaves %s alone", async (_name, reply) => {
    const { session, requests } = await start([reply]);
    await session.prompt("Fix the parser");

    expect(requests).toHaveLength(1);
  });

  test("leaves a reply that was cut off at the output limit alone", async () => {
    const { session, requests } = await start([{ cutOff: ANNOUNCEMENT }]);
    await session.prompt("Fix the parser");

    expect(requests).toHaveLength(1);
  });

  test("does nothing while a subagent is running", async () => {
    const { session, requests } = await start([ANNOUNCEMENT], { awaitingSubagents: true });
    await session.prompt("Fix the parser");

    expect(requests).toHaveLength(1);
  });

  test("does nothing in a session without a user interface", async () => {
    const { session, requests } = await start([ANNOUNCEMENT], { hasUI: false });
    await session.prompt("Fix the parser");

    expect(requests).toHaveLength(1);
  });

  test("does nothing after /finish off, and works again after /finish on", async () => {
    const { session, requests } = await start([ANNOUNCEMENT, ANNOUNCEMENT, "Done."]);
    await session.prompt("/finish off");
    await session.prompt("Fix the parser");
    expect(requests).toHaveLength(1);

    await session.prompt("/finish on");
    await session.prompt("Fix the parser");
    expect(requests).toHaveLength(3);
  });

  test("lets a queued user message go first", async () => {
    const { session, requests } = await start([ANNOUNCEMENT, "Stopped."], {
      onRequest: [(active) => void active.followUp("Stop there")],
    });
    await session.prompt("Fix the parser");

    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain("Stop there");
    expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(PUSH);
  });

  test("does not continue a turn that the user cancelled", async () => {
    const { session, requests } = await start([ANNOUNCEMENT], {
      onRequest: [(active) => void active.abort()],
    });
    await session.prompt("Fix the parser");

    expect(requests).toHaveLength(1);
  });

  test("does not continue after the user cancels automatic compaction", async () => {
    const cancelled: Array<string> = [];
    const { session, requests } = await start(["Noted.", ANNOUNCEMENT], {
      compaction: { enabled: true, reserveTokens: 199_999, keepRecentTokens: 1 },
      before: (pi) => {
        pi.on("session_before_compact", (event) => {
          cancelled.push(event.reason);

          return { cancel: true };
        });
      },
    });
    await session.prompt("Read the parser");
    await session.prompt("Fix the parser");

    expect(cancelled.length).toBeGreaterThan(0);
    expect(requests).toHaveLength(2);
  });

  test("does not continue after the user cancels compaction before the prompt starts", async () => {
    const cancelled: Array<string> = [];
    const { session, requests } = await start(["Noted.", ANNOUNCEMENT], {
      compaction: { enabled: true, reserveTokens: 199_999, keepRecentTokens: 1 },
      onRequest: [
        () => undefined,
        (active) => {
          active.setAutoCompactionEnabled(false);
        },
      ],
      before: (pi) => {
        pi.on("session_before_compact", (event) => {
          cancelled.push(event.reason);

          return { cancel: true };
        });
      },
    });
    await session.prompt("Read the parser");
    const beforePrompt = cancelled.length;
    await session.prompt("Fix the parser");

    expect(cancelled.length).toBeGreaterThan(beforePrompt);
    expect(requests).toHaveLength(2);
  });

  test("continues again after a prompt that failed to start following a cancelled compaction", async () => {
    const cancelled: Array<string> = [];
    const { session, requests } = await start(["Noted.", ANNOUNCEMENT, "Done."], {
      compaction: { enabled: true, reserveTokens: 199_999, keepRecentTokens: 1 },
      before: (pi) => {
        const breakSecondPrompt = vi
          .fn<(options: object) => void>()
          .mockImplementationOnce(() => undefined)
          .mockImplementationOnce((options) => {
            Reflect.deleteProperty(options, "selectedTools");
          });
        pi.on("session_before_compact", (event) => {
          cancelled.push(event.reason);

          return { cancel: true };
        });
        pi.on("before_agent_start", (event) => {
          breakSecondPrompt(event.systemPromptOptions);
        });
      },
    });
    await session.prompt("Read the parser");
    const beforePrompt = cancelled.length;
    await expect(session.prompt("Fix the parser")).rejects.toThrow(
      "Cannot read properties of undefined",
    );
    expect(cancelled.length).toBeGreaterThan(beforePrompt);

    session.setAutoCompactionEnabled(false);
    await session.prompt("Fix the parser");

    expect(requests).toHaveLength(3);
    expect(requests[2]).toContain(PUSH);
  });

  test("keeps a cancelled compaction in mind when a message is refused during the turn", async () => {
    const refused: Array<Promise<Array<PromiseSettledResult<unknown>>>> = [];
    const { session, requests } = await start(["Noted.", ANNOUNCEMENT], {
      compaction: { enabled: true, reserveTokens: 199_999, keepRecentTokens: 1 },
      onRequest: [
        () => undefined,
        (active) => {
          active.setAutoCompactionEnabled(false);
          refused.push(Promise.allSettled([active.prompt("Stop")]));
        },
      ],
      before: (pi) => {
        pi.on("session_before_compact", () => ({ cancel: true }));
      },
    });
    await session.prompt("Read the parser");
    await session.prompt("Fix the parser");

    await expect(refused[0]).resolves.toMatchObject([{ status: "rejected" }]);
    expect(requests).toHaveLength(2);
  });

  test("does not continue a run that no user prompt started", async () => {
    const { session, requests } = await start([ANNOUNCEMENT]);
    await session.sendCustomMessage(
      { customType: "wake", content: "Wake up", display: true },
      { triggerTurn: true },
    );

    expect(requests).toHaveLength(1);
  });

  test("lets a message queued by another extension at the end of the turn go first", async () => {
    const { requests, session } = await start([ANNOUNCEMENT, "Stopped."], {
      before: (pi) => {
        const queueOnce = vi.fn<() => undefined>().mockImplementationOnce(() => {
          pi.sendMessage(
            { customType: "wake", content: "Stop there", display: true },
            { deliverAs: "followUp" },
          );
        });
        pi.on("agent_before_settle", () => {
          queueOnce();
        });
      },
    });
    await session.prompt("Fix the parser");

    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain("Stop there");
    expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(PUSH);
  });

  test("leaves a turn that another extension already continues", async () => {
    const { requests, session } = await start([ANNOUNCEMENT, "Stopped."], {
      before: (pi) => {
        const continueOnce = vi.fn<() => BoundaryResult | undefined>().mockReturnValueOnce({
          entries: [
            { type: "custom_message", customType: "wake", content: "Wake up", display: true },
          ],
          continue: true,
        });
        pi.on("agent_before_settle", () => continueOnce());
      },
    });
    await session.prompt("Fix the parser");

    expect(requests).toHaveLength(2);
    expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(PUSH);
  });

  test("adds nothing when another extension asks to continue without a message", async () => {
    const { requests, session } = await start([ANNOUNCEMENT], {
      before: (pi) => {
        const continueOnce = vi.fn<() => BoundaryResult | undefined>().mockReturnValueOnce({
          entries: [{ type: "custom", customType: "note", data: {} }],
          continue: true,
        });
        pi.on("agent_before_settle", () => continueOnce());
      },
    });
    await session.prompt("Fix the parser");

    expect(requests).toHaveLength(1);
    expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(PUSH);
  });

  test("stops when a push after earlier tool use leads to no tool call", async () => {
    const { requests, session } = await start([PROBE, ANNOUNCEMENT, ANNOUNCEMENT]);
    await session.prompt("Fix the parser");

    expect(requests).toHaveLength(3);
  });
});
