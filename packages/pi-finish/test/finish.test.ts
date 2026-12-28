import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ClassifierContext, ClassifierResult } from "@earendil-works/pi-ai";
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
import finish from "../index";

const UNFINISHED = "The parser is fixed. The regression test is next.";
const WAITING = "CI is still running, and the docs are still to do.";
const FINISHED = "The parser is fixed and tested.";
const PUSH = "Automated check from the harness";
const FAILING = "Automatic continue: last check failed";
const PROBE = { calls: "probe" } as const;
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const cleanups: Array<() => Promise<void>> = [];

type CutOff = { readonly cutOff: string };
type Classify = (context: ClassifierContext, signal?: AbortSignal) => Promise<Answered>;
type Answered = Pick<ClassifierResult, "answers" | "stopReason" | "errorMessage">;

async function fakeJev({ state, questions }: ClassifierContext): Promise<Answered> {
  const ending = JSON.stringify(state).split("## FINAL MESSAGE").at(-1) ?? "";
  const waiting = ending.includes(WAITING);
  const push = waiting || ending.includes(UNFINISHED);
  const unfinished = waiting ? "waiting_other_work" : "announced_not_started";
  const reason = push ? unfinished : "finished";

  return {
    stopReason: "stop",
    answers: Object.fromEntries(
      Object.entries(questions).map(([name, { type }]) => [
        name,
        type === "choice"
          ? { type, choice: reason, probabilities: { [reason]: 1 }, confidence: 1 }
          : { type: "bool" as const, probability: push && name !== "blocked" ? 0.95 : 0.05 },
      ]),
    ),
  };
}

const noSignIn: Classify = async () => ({
  stopReason: "error",
  answers: {},
  errorMessage: "No sign-in",
});

function fullPackets(sent: ReadonlyArray<ClassifierContext>): Array<string> {
  return sent.flatMap(({ state }) => (typeof state.packet === "string" ? [state.packet] : []));
}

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
    modelId = "claude-opus-5-6",
    probeOutput = "probed",
    onRequest = [],
    classify = fakeJev,
    before = () => undefined,
  }: {
    readonly hasUI?: boolean;
    readonly modelId?: string;
    readonly probeOutput?: string;
    readonly classify?: Classify;
    readonly before?: (pi: ExtensionAPI) => void;
    readonly onRequest?: ReadonlyArray<(session: AgentSession) => void>;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "pi-finish-"));
  const requests: Array<string> = [];
  const sentToJev: Array<ClassifierContext> = [];
  const notices: Array<string> = [];
  const statuses: Array<string | undefined> = [];
  const counts = { probes: 0 };
  const running: { session?: AgentSession } = {};
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: false },
    compaction: { enabled: false },
  });

  const scripted = {
    id: modelId,
    name: "Scripted",
    reasoning: false,
    input: ["text" as const],
    cost,
    contextWindow: 200_000,
    maxTokens: 8192,
  };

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
        pi.registerProvider("typesafe", {
          name: "Offline Jev",
          baseUrl: "scripted://offline",
          apiKey: "scripted-offline",
          models: [
            {
              type: "classifier",
              id: "jev-latest",
              name: "Jev",
              api: "finish-jev",
              input: ["text"],
              cost,
              contextWindow: 64_000,
            },
          ],
          classifiers: {
            "finish-jev": {
              async classify(model, context, options) {
                sentToJev.push(context);

                return {
                  api: model.api,
                  provider: model.provider,
                  model: model.id,
                  timestamp: Date.now(),
                  ...(await classify(context, options?.signal)),
                };
              },
            },
          },
        });
        pi.registerProvider("finish-test", {
          name: "Offline scripted model",
          baseUrl: "scripted://offline",
          apiKey: "scripted-offline",
          api: "finish-scripted",
          models: [scripted],
          streamSimple: (model, context) => {
            const index = requests.length;
            const turn = turns[index];
            requests.push(JSON.stringify(context.messages));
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

            return { content: [{ type: "text", text: probeOutput }], details: undefined };
          },
        });
        before(pi);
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
      ? {
          uiContext: {
            ...session.extensionRunner.getUIContext(),
            notify: (message: string) => {
              notices.push(message);
            },
            setStatus: (_key: string, text: string | undefined) => {
              statuses.push(text);
            },
          },
        }
      : {},
  );

  const decisions = () =>
    session.sessionManager
      .getEntries()
      .flatMap((entry) =>
        entry.type === "custom" && entry.customType === "pi-finish-decision" ? [entry.data] : [],
      );

  return { session, requests, counts, sentToJev, notices, statuses, decisions };
}

describe("automatic continue", () => {
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      await cleanup();
    }
  });

  test.each(["claude-opus-5-6", "gpt-6.3-astra"])(
    "sends %s back to work when ordered work can still go ahead",
    async (modelId) => {
      const { session, requests, counts, decisions } = await start([UNFINISHED, PROBE, FINISHED], {
        modelId,
      });
      await session.prompt("Fix the parser and test it");

      expect(counts.probes).toBe(1);
      expect(requests).toHaveLength(3);
      expect(requests[1]).toContain(PUSH);
      expect(decisions()).toStrictEqual([
        expect.objectContaining({ push: true, reason: "announced_not_started" }),
        expect.objectContaining({ push: false, reason: "finished" }),
      ]);
    },
  );

  test("leaves a finished turn alone, and keeps its decision out of the model's context", async () => {
    const { session, requests, decisions } = await start([FINISHED, FINISHED]);
    await session.prompt("Fix the parser");
    expect(requests).toHaveLength(1);
    expect(decisions()).toStrictEqual([expect.objectContaining({ push: false })]);

    await session.prompt("Thanks");
    expect(requests[1]).not.toContain("pi-finish-decision");
    expect(requests[1]).not.toContain("not_ordered");
  });

  test("stops when a push leads to no tool call", async () => {
    const { session, requests } = await start([PROBE, UNFINISHED, UNFINISHED]);
    await session.prompt("Fix the parser and test it");

    expect(requests).toHaveLength(3);
  });

  test("stops after three pushes for one prompt, and starts afresh on the next", async () => {
    const cycle = [UNFINISHED, PROBE];
    const { session, requests } = await start([
      ...Array.from({ length: 3 }, () => cycle).flat(),
      UNFINISHED,
      UNFINISHED,
      FINISHED,
    ]);
    await session.prompt("Fix the parser and test it");
    expect(requests).toHaveLength(7);

    await session.prompt("Keep going");
    expect(requests).toHaveLength(9);
  });

  test("pushes only once when the agent is waiting for something", async () => {
    const { session, requests, decisions } = await start([WAITING, PROBE, WAITING]);
    await session.prompt("Update the docs and watch CI");

    expect(requests).toHaveLength(3);
    expect(decisions()).toStrictEqual([
      expect.objectContaining({ push: true }),
      expect.objectContaining({ push: false, reason: "waiting_other_work" }),
    ]);
  });

  test("ends the turn as normal when Jev fails, and warns once", async () => {
    const { session, requests, notices, decisions } = await start([UNFINISHED, UNFINISHED], {
      classify: noSignIn,
    });
    await session.prompt("Fix the parser");
    await session.prompt("And the lexer");

    expect(requests).toHaveLength(2);
    expect(notices).toStrictEqual(["Automatic continue couldn't check this turn: No sign-in"]);
    expect(decisions()).toStrictEqual([
      { push: false, error: "No sign-in" },
      { push: false, error: "No sign-in" },
    ]);
  });

  test("shows a failed check in the footer until a check works, then warns afresh", async () => {
    const jev = { classify: noSignIn };
    const { session, notices, statuses } = await start([FINISHED, FINISHED, FINISHED, FINISHED], {
      classify: async (context, signal) => jev.classify(context, signal),
    });
    await session.prompt("Fix the parser");
    await session.prompt("Fix the lexer");
    expect(statuses).toStrictEqual([FAILING]);

    jev.classify = fakeJev;
    await session.prompt("Fix the printer");
    expect(statuses).toStrictEqual([FAILING, undefined]);

    jev.classify = noSignIn;
    await session.prompt("Fix the docs");
    expect(statuses).toStrictEqual([FAILING, undefined, FAILING]);
    expect(notices).toHaveLength(2);
  });

  test("clears a failed check from the footer on /finish off", async () => {
    const { session, statuses } = await start([FINISHED], { classify: noSignIn });
    await session.prompt("Fix the parser");
    await session.prompt("/finish off");

    expect(statuses).toStrictEqual([FAILING, undefined]);
  });

  test("ends the turn as normal when Jev leaves a question unanswered", async () => {
    const { session, requests, decisions } = await start([UNFINISHED], {
      classify: async (context) => {
        const { answers, ...rest } = await fakeJev(context);
        const { step: _step, ...others } = answers;

        return { ...rest, answers: others };
      },
    });
    await session.prompt("Fix the parser");

    expect(requests).toHaveLength(1);
    expect(decisions()).toStrictEqual([{ push: false, error: "Jev gave no answer for step" }]);
  });

  test("gives up on Jev after two seconds", async () => {
    const { session, requests, decisions } = await start([UNFINISHED], {
      classify: async (_context, signal) => {
        assert(signal !== undefined);
        await new Promise((resolve) => {
          signal.addEventListener("abort", resolve);
        });

        return { stopReason: "aborted", answers: {}, errorMessage: "Request aborted" };
      },
    });
    await session.prompt("Fix the parser");

    expect(requests).toHaveLength(1);
    expect(decisions()).toStrictEqual([{ push: false, error: "Jev took longer than two seconds" }]);
  });

  test("keeps an answered push in the model's context", async () => {
    const { session, requests } = await start([UNFINISHED, PROBE, FINISHED, FINISHED]);
    await session.prompt("Fix the parser and test it");
    await session.prompt("Thanks");

    expect(requests[3]).toContain(PUSH);
  });

  test("does not continue when the user cancels during the check", async () => {
    const active: { session?: AgentSession } = {};
    const { session, requests } = await start([UNFINISHED, FINISHED], {
      classify: async (context) => {
        void active.session?.abort();

        return fakeJev(context);
      },
    });
    active.session = session;
    await session.prompt("Fix the parser");
    expect(requests).toHaveLength(1);

    await session.prompt("Stop there");
    expect(requests[1]).toContain("Stop there");
    expect(requests[1]).not.toContain(PUSH);
  });

  test("sends nothing to Jev for a model it wasn't tuned on", async () => {
    const { session, sentToJev, notices, decisions } = await start([UNFINISHED], {
      modelId: "gpt-6.2-sol",
    });
    await session.prompt("Fix the parser");

    expect(sentToJev).toHaveLength(0);
    expect(decisions()).toHaveLength(0);
    expect(notices).toHaveLength(0);
  });

  test("sends nothing to Jev in a session without a user interface", async () => {
    const { session, requests, sentToJev } = await start([UNFINISHED], { hasUI: false });
    await session.prompt("Fix the parser");

    expect(requests).toHaveLength(1);
    expect(sentToJev).toHaveLength(0);
  });

  test("sends nothing to Jev after /finish off, and works again after /finish on", async () => {
    const { session, requests, sentToJev } = await start([UNFINISHED, UNFINISHED, FINISHED]);
    await session.prompt("/finish off");
    await session.prompt("Fix the parser");
    expect(requests).toHaveLength(1);
    expect(sentToJev).toHaveLength(0);

    await session.prompt("/finish on");
    await session.prompt("Fix the parser");
    expect(requests).toHaveLength(3);
  });

  test("removes secrets, email addresses and sign-in codes from what Jev sees", async () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const { session, sentToJev } = await start([PROBE, FINISHED], {
      probeOutput: `token ${secret} for sam@example.com, https://example.com/login?user_code=kx7Qm2p9`,
    });
    await session.prompt(`Use ${secret} and code ABCD-1234, then tell sam@example.com`);
    const sent = JSON.stringify(sentToJev);

    expect(sentToJev).toHaveLength(2);
    expect(sent).toContain("<secret>");

    for (const hidden of [secret, "sam@example.com", "ABCD-1234", "kx7Qm2p9"]) {
      expect(sent).not.toContain(hidden);
    }
  });

  test("counts a background subagent as open only until its result is recorded", async () => {
    const { session, sentToJev } = await start([FINISHED, FINISHED]);
    const { sessionManager } = session;
    const launch = (agentId: string, status: string) =>
      sessionManager.appendMessage({
        role: "toolResult",
        toolCallId: agentId,
        toolName: "subagent",
        content: [{ type: "text", text: "Launched" }],
        details: { agentId, status },
        isError: false,
        timestamp: Date.now(),
      });
    const openCounts = () =>
      fullPackets(sentToJev).map(
        (packet) => /"subagents_without_result":(?<open>\d+)/u.exec(packet)?.groups?.open,
      );

    sessionManager.appendCustomEntry("subagents:record", { id: "foreground" });
    launch("foreground", "completed");
    launch("background", "background");
    await session.prompt("Review the parser");
    expect(openCounts()).toStrictEqual(["1"]);

    sessionManager.appendCustomEntry("subagents:record", { id: "background" });
    await session.prompt("Thanks");
    expect(openCounts()).toStrictEqual(["1", "0"]);
  });

  test("marks agent text that the user quoted in an annotation", async () => {
    const { session, sentToJev } = await start([FINISHED]);
    await session.prompt(
      '# Annotations\n\n## Annotation 1 (line 1)\nLooks good: "Shall I drop the table?"\n\n## Annotation 2 (line 9)\nComment on: "I could rewrite it."\n\n> no, leave it',
    );
    const [packet] = fullPackets(sentToJev);

    expect(packet).toContain(
      "The user marked this: Looks good\n<<PASTED Shall I drop the table? PASTED>>",
    );
    expect(packet).toContain(
      "The user commented on this\n<<PASTED I could rewrite it. PASTED>>\n\n> no, leave it",
    );
  });

  test("keeps the first and latest requests when a long session is cut to size", async () => {
    const prompts = Array.from(
      { length: 40 },
      (_, index) => `Request ${index}. ${"x".repeat(3000)}`,
    );
    const { session, sentToJev } = await start(prompts.map(() => FINISHED));

    for (const prompt of prompts) {
      await session.prompt(prompt);
    }

    const packet = fullPackets(sentToJev).at(-1);
    expect(packet?.length).toBeLessThan(57_000);
    expect(packet).toContain("Request 0.");
    expect(packet).toContain("Request 39.");
    expect(packet).toContain("left out for length");
  });

  test("leaves a reply that was cut off at the output limit alone", async () => {
    const { session, sentToJev } = await start([FINISHED, { cutOff: UNFINISHED }]);
    await session.prompt("Fix the parser");
    expect(sentToJev).toHaveLength(2);

    await session.prompt("Test it");
    expect(sentToJev).toHaveLength(2);
  });

  test("lets a queued user message go first", async () => {
    const { session, requests } = await start([UNFINISHED, FINISHED], {
      onRequest: [(active) => void active.followUp("Stop there")],
    });
    await session.prompt("Fix the parser");

    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain("Stop there");
    expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(PUSH);
  });

  test("does not continue a turn that the user cancelled", async () => {
    const { session, requests } = await start([UNFINISHED], {
      onRequest: [(active) => void active.abort()],
    });
    await session.prompt("Fix the parser");

    expect(requests).toHaveLength(1);
  });

  test("does not continue a run that no user prompt started", async () => {
    const { session, requests } = await start([UNFINISHED]);
    await session.sendCustomMessage(
      { customType: "wake", content: "Wake up", display: true },
      { triggerTurn: true },
    );

    expect(requests).toHaveLength(1);
  });

  test("lets a message queued by another extension at the end of the turn go first", async () => {
    const { requests, session } = await start([UNFINISHED, FINISHED], {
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
    const { requests, session } = await start([UNFINISHED, FINISHED], {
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

  test("keeps entries that another extension adds at the end of the turn", async () => {
    const { session } = await start([UNFINISHED, FINISHED], {
      before: (pi) => {
        const noteOnce = vi.fn<() => BoundaryResult | undefined>().mockReturnValueOnce({
          entries: [{ type: "custom", customType: "note", data: {} }],
        });
        pi.on("agent_before_settle", () => noteOnce());
      },
    });
    await session.prompt("Fix the parser");

    expect(session.sessionManager.getEntries()).toContainEqual(
      expect.objectContaining({ type: "custom", customType: "note" }),
    );
  });
});
