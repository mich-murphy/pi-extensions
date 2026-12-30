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
import { RUNNING_SUBAGENTS_CHANNEL } from "../../shared/running-subagents";
import registerContinue from "../index";

const UNFINISHED = "The parser is fixed. The regression test is next.";
const WAITING = "CI is still running, and the docs are still to do.";
const FINISHED = "The parser is fixed and tested.";
const PUSH = "Automated check from the harness";
const FAILING = "Automatic continue: last check failed";
const PROBE = { calls: "probe" } as const;
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const cleanups: Array<() => Promise<void>> = [];
const noAction = () => undefined;

type CutOff = { readonly cutOff: string };
type Classify = (
  context: ClassifierContext,
  signal?: AbortSignal,
  maxRetries?: number,
) => Promise<Answered>;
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

function withProbability(answered: Answered, name: string, probability: number): Answered {
  const answer = answered.answers[name];

  if (answer?.type === "bool") {
    return { ...answered, answers: { ...answered.answers, [name]: { ...answer, probability } } };
  }

  if (answer?.type === "choice") {
    const probabilities = { [answer.choice]: probability };

    return { ...answered, answers: { ...answered.answers, [name]: { ...answer, probabilities } } };
  }

  return answered;
}

const noSignIn: Classify = async () => ({
  stopReason: "error",
  answers: {},
  errorMessage: "No sign-in",
});

function fullPackets(sent: ReadonlyArray<ClassifierContext>): Array<string> {
  return sent.flatMap(({ state }) => (typeof state.packet === "string" ? [state.packet] : []));
}

function toolResultId({
  sessionManager,
}: {
  readonly sessionManager: Pick<SessionManager, "getEntries">;
}): string {
  const result = sessionManager
    .getEntries()
    .find((entry) => entry.type === "message" && entry.message.role === "toolResult");
  assert(result !== undefined);

  return result.id;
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
    turnedOn = true,
    modelId = "claude-opus-5-6",
    probeOutput = "probed",
    onRequest = [],
    classify = fakeJev,
    before = () => undefined,
  }: {
    readonly hasUI?: boolean;
    readonly turnedOn?: boolean;
    readonly modelId?: string;
    readonly probeOutput?: string;
    readonly classify?: Classify;
    readonly before?: (pi: ExtensionAPI) => void;
    readonly onRequest?: ReadonlyArray<(session: AgentSession) => void>;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "pi-continue-"));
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
        pi.registerProvider("radius", {
          name: "Offline Jev",
          baseUrl: "scripted://offline",
          apiKey: "scripted-offline",
          models: [
            {
              type: "classifier",
              id: "jev",
              name: "Jev",
              api: "continue-jev",
              input: ["text"],
              cost,
              contextWindow: 64_000,
            },
          ],
          classifiers: {
            "continue-jev": {
              async classify(model, context, options) {
                sentToJev.push(context);

                return {
                  api: model.api,
                  provider: model.provider,
                  model: model.id,
                  timestamp: Date.now(),
                  ...(await classify(context, options?.signal, options?.maxRetries)),
                };
              },
            },
          },
        });
        pi.registerProvider("continue-test", {
          name: "Offline scripted model",
          baseUrl: "scripted://offline",
          apiKey: "scripted-offline",
          api: "continue-scripted",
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
        registerContinue(pi);
      },
    ],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: directory,
    model: {
      ...scripted,
      api: "continue-scripted",
      provider: "continue-test",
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

  if (turnedOn) {
    await session.prompt("/continue on");
    notices.length = 0;
  }

  const decisions = () =>
    session.sessionManager
      .getEntries()
      .flatMap((entry) =>
        entry.type === "custom" && entry.customType === "pi-continue-decision" ? [entry.data] : [],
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

  test.each([
    ["claude-opus-5-6", true, 0.875, 0.84],
    ["gpt-6.3-astra", false, 0.8225, 0.84],
  ])("scores the same mixed answers by the formula for %s", async (modelId, push, score, cut) => {
    const closeToScore: unknown = expect.closeTo(score, 6);
    const mixed: ClassifierResult["answers"] = {
      push: { type: "bool", probability: 0.6 },
      reason: {
        type: "choice",
        choice: "gave_up_early",
        probabilities: { gave_up_early: 0.7, blocked_on_user: 0.1, finished: 0.2 },
        confidence: 0.7,
      },
      step: { type: "bool", probability: 0.98 },
      blocked: { type: "bool", probability: 0.1 },
    };
    const { session, decisions } = await start([UNFINISHED, FINISHED], {
      modelId,
      classify: async ({ questions }) => ({
        stopReason: "stop",
        answers: Object.fromEntries(Object.entries(mixed).filter(([name]) => name in questions)),
      }),
    });
    await session.prompt("Fix the parser and test it");

    expect(decisions()[0]).toMatchObject({ push, cut, score: closeToScore });
  });

  test("leaves a finished turn alone, and keeps its decision out of the model's context", async () => {
    const { session, requests, decisions } = await start([FINISHED, FINISHED]);
    await session.prompt("Fix the parser");
    expect(requests).toHaveLength(1);
    expect(decisions()).toStrictEqual([expect.objectContaining({ push: false })]);

    await session.prompt("Thanks");
    expect(requests[1]).not.toContain("pi-continue-decision");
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

  test("clears a failed check from the footer on /continue off", async () => {
    const { session, statuses } = await start([FINISHED], { classify: noSignIn });
    await session.prompt("Fix the parser");
    await session.prompt("/continue off");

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

  test.each([
    ["step", 1.5],
    ["blocked", -1],
    ["push", Number.NaN],
    ["reason", 2],
  ])("ends the turn as normal when Jev scores %s as %d", async (name, probability) => {
    const { session, requests, decisions } = await start([UNFINISHED], {
      classify: async (context) => withProbability(await fakeJev(context), name, probability),
    });
    await session.prompt("Fix the parser");

    expect(requests).toHaveLength(1);
    expect(decisions()).toStrictEqual([
      { push: false, error: "Jev gave a probability outside 0 to 1" },
    ]);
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

  test("asks Jev without retries", async () => {
    const retries: Array<number | undefined> = [];
    const { session } = await start([FINISHED], {
      classify: async (context, _signal, maxRetries) => {
        retries.push(maxRetries);

        return fakeJev(context);
      },
    });
    await session.prompt("Fix the parser");

    expect(retries).toStrictEqual([0, 0]);
  });

  test("keeps an answered push in the model's context after a later cancel", async () => {
    const { session, requests } = await start([UNFINISHED, PROBE, FINISHED, FINISHED, FINISHED], {
      onRequest: [noAction, noAction, noAction, (active) => void active.abort()],
    });
    await session.prompt("Fix the parser and test it");
    await session.prompt("Thanks");
    await session.prompt("Carry on");

    expect(requests[4]).toContain(PUSH);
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

  test.each<[string, (session: AgentSession) => Promise<void>]>([
    ["/continue off", async (session) => session.prompt("/continue off")],
    [
      "a queued message",
      async (session) => {
        await session.followUp("Stop there");
      },
    ],
    [
      "a model switch",
      async (session) => {
        assert(session.model !== undefined);
        await session.setModel({ ...session.model, id: "gpt-6.2-sol" });
      },
    ],
  ])("drops a decision overtaken by %s", async (_name, overtake) => {
    const active: { session?: AgentSession } = {};
    const overtakeOnce = vi
      .fn<(session: AgentSession) => Promise<void>>()
      .mockResolvedValue()
      .mockImplementationOnce(overtake);
    const { session } = await start([UNFINISHED, FINISHED], {
      classify: async (context) => {
        assert(active.session !== undefined);
        await overtakeOnce(active.session);

        return fakeJev(context);
      },
    });
    active.session = session;
    await session.prompt("Fix the parser");

    expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(PUSH);
  });

  test("shows no failure for a check that /continue off overtook", async () => {
    const active: { session?: AgentSession } = {};
    const { session, notices, statuses } = await start([UNFINISHED], {
      classify: async (context) => {
        await active.session?.prompt("/continue off");

        return noSignIn(context);
      },
    });
    active.session = session;
    await session.prompt("Fix the parser");

    expect(statuses).toStrictEqual([]);
    expect(notices.join(" ")).not.toContain("couldn't check");
  });

  test.each(["told_to_stop", "blocked_on_user"])(
    "never pushes when Jev's reason is %s, whatever the score",
    async (choice) => {
      const aboveCut: unknown = expect.closeTo(0.867, 3);
      const { session, requests, decisions } = await start([UNFINISHED], {
        classify: async (context) => {
          const { answers, ...rest } = await fakeJev(context);
          const probabilities = { [choice]: 0.3, gave_up_early: 0.7 };

          return {
            ...rest,
            answers: {
              ...answers,
              reason: { type: "choice", choice, probabilities, confidence: 0.3 },
            },
          };
        },
      });
      await session.prompt("Fix the parser, then wait for me");

      expect(requests).toHaveLength(1);
      expect(decisions()).toStrictEqual([
        expect.objectContaining({ push: false, reason: choice, score: aboveCut, cut: 0.84 }),
      ]);
    },
  );

  test("keeps a cancelled push out of a turn that another extension starts", async () => {
    const active: { session?: AgentSession } = {};
    const { session, requests, sentToJev } = await start([UNFINISHED, PROBE, UNFINISHED], {
      classify: async (context) => {
        void active.session?.abort();

        return fakeJev(context);
      },
    });
    active.session = session;
    await session.prompt("Fix the parser");
    await session.sendCustomMessage(
      { customType: "wake", content: "Wake up", display: true },
      { triggerTurn: true },
    );

    expect(requests).toHaveLength(3);
    expect(requests.join(" ")).not.toContain(PUSH);
    expect(sentToJev).toHaveLength(2);
  });

  test("does not push after the user cancels until their next prompt", async () => {
    const { session, requests, sentToJev } = await start(
      [UNFINISHED, UNFINISHED, UNFINISHED, FINISHED],
      { onRequest: [(active) => void active.abort()] },
    );
    await session.prompt("Fix the parser");
    await session.sendCustomMessage(
      { customType: "wake", content: "Wake up", display: true },
      { triggerTurn: true },
    );
    expect(requests).toHaveLength(2);
    expect(sentToJev).toHaveLength(0);

    await session.prompt("Keep going");
    expect(requests).toHaveLength(4);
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

  test("sends nothing to Jev until /continue on, and nothing again after /continue off", async () => {
    const { session, requests, sentToJev } = await start(
      [UNFINISHED, UNFINISHED, FINISHED, UNFINISHED],
      { turnedOn: false },
    );
    await session.prompt("Fix the parser");
    expect(requests).toHaveLength(1);
    expect(sentToJev).toHaveLength(0);

    await session.prompt("/continue on");
    await session.prompt("Fix the parser");
    expect(requests).toHaveLength(3);
    expect(sentToJev).toHaveLength(2);

    await session.prompt("/continue off");
    await session.prompt("Fix the parser");
    expect(requests).toHaveLength(4);
    expect(sentToJev).toHaveLength(2);
  });

  test("removes secrets, email addresses and sign-in codes from what Jev sees", async () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const { session, sentToJev } = await start([PROBE, FINISHED], {
      probeOutput: `token ${secret} for sam@example.com, https://example.com/login?user_code=kx7Qm2p9
X-Api-Key:9f8e7d6c5b4a
{"access":"opaque-access-value-1234","refresh":"opaque-refresh-value-1234"}`,
    });
    await session.prompt(`Use ${secret} and code ABCD-1234, then tell sam@example.com`);
    const sent = JSON.stringify(sentToJev);

    expect(sentToJev).toHaveLength(2);
    expect(sent).toContain("<secret>");

    for (const hidden of [
      secret,
      "sam@example.com",
      "ABCD-1234",
      "kx7Qm2p9",
      "9f8e7d6c5b4a",
      "opaque-access-value-1234",
      "opaque-refresh-value-1234",
    ]) {
      expect(sent).not.toContain(hidden);
    }
  });

  test("leaves out of Jev's input what another extension removed from the context", async () => {
    const { session, sentToJev } = await start([PROBE, FINISHED, FINISHED], {
      probeOutput: "removed output",
    });
    await session.prompt("Fix the parser");
    expect(JSON.stringify(sentToJev)).toContain("removed output");

    session.sessionManager.appendContextEdit(toolResultId(session), null);
    await session.prompt("Thanks");

    expect(sentToJev).toHaveLength(4);
    expect(JSON.stringify(sentToJev.slice(2))).not.toContain("removed output");
  });

  test("leaves out of Jev's input what another extension removes as the turn ends", async () => {
    const { session, sentToJev } = await start([PROBE, FINISHED], {
      probeOutput: "removed output",
      before: (pi) => {
        pi.on("agent_before_settle", ({ entries }, { sessionManager }) => ({
          entries: [
            ...entries,
            { type: "context_edit", targetId: toolResultId({ sessionManager }), replacement: null },
          ],
        }));
      },
    });
    await session.prompt("Fix the parser");

    expect(sentToJev).toHaveLength(2);
    expect(JSON.stringify(sentToJev)).not.toContain("removed output");
  });

  test("makes no check when another extension replaces the final reply", async () => {
    const { session, sentToJev } = await start([FINISHED], {
      before: (pi) => {
        pi.on("agent_before_settle", ({ entries, context }) => {
          const reply = context.contextEntries.findLast(({ messages }) => messages.length > 0);
          assert(reply !== undefined);

          return {
            entries: [
              ...entries,
              {
                type: "context_edit",
                targetId: reply.sourceEntry.id,
                replacement: { content: "Replaced" },
              },
            ],
          };
        });
      },
    });
    await session.prompt("Fix the parser");

    expect(sentToJev).toHaveLength(0);
  });

  test("makes no check while a background subagent runs, then checks the turn its result starts", async () => {
    const { session, requests, sentToJev, decisions } = await start([
      UNFINISHED,
      UNFINISHED,
      PROBE,
      FINISHED,
    ]);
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
    const recordResult = (id: string) =>
      sessionManager.appendCustomEntry("subagents:record", { id });

    recordResult("foreground");
    launch("foreground", "completed");
    launch("resumed", "background");
    recordResult("resumed");
    launch("resumed", "background");
    await session.prompt("Review the parser and test it");
    expect(requests).toHaveLength(1);
    expect(sentToJev).toHaveLength(0);
    expect(decisions()).toHaveLength(0);

    recordResult("resumed");
    await session.sendCustomMessage(
      { customType: "subagent-notification", content: "Review done", display: true },
      { triggerTurn: true },
    );
    expect(requests).toHaveLength(4);
    expect(requests[2]).toContain(PUSH);
  });

  test("makes no check while a named subagent runs, then checks the turn its report starts", async () => {
    const buses: Array<ExtensionAPI["events"]> = [];
    const { session, requests, sentToJev } = await start(
      [UNFINISHED, UNFINISHED, PROBE, FINISHED],
      { before: ({ events }) => void buses.push(events) },
    );
    const [events] = buses;
    assert(events !== undefined);

    events.emit(RUNNING_SUBAGENTS_CHANNEL, { running: 1 });
    events.emit(RUNNING_SUBAGENTS_CHANNEL, { running: "none" });
    await session.prompt("Review the parser and test it");
    expect(requests).toHaveLength(1);
    expect(sentToJev).toHaveLength(0);

    events.emit(RUNNING_SUBAGENTS_CHANNEL, { running: 0 });
    await session.sendCustomMessage(
      { customType: "pi-subagents-report", content: "Review done", display: true },
      { triggerTurn: true },
    );
    expect(requests).toHaveLength(4);
    expect(requests[2]).toContain(PUSH);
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

  test("does not check a session with no user prompt", async () => {
    const { session, requests, sentToJev } = await start([UNFINISHED]);
    await session.sendCustomMessage(
      { customType: "wake", content: "Wake up", display: true },
      { triggerTurn: true },
    );

    expect(requests).toHaveLength(1);
    expect(sentToJev).toHaveLength(0);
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
