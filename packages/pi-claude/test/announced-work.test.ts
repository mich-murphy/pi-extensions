import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  initTheme,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, assert, describe, expect, test } from "vitest";
import type { AgentSdkRun, BridgeEvent } from "../bridge";
import registerClaudeProvider from "../index";
import { SdkResultError } from "../sdk/errors";
import { contextFixture, drain, sonnet } from "./fixtures";

const announcement = "The parser is fixed. I'm now adding the regression test.";
const question = "Did your last message say you were doing";
const paid = { ...sonnet, cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } };
const stop: BridgeEvent = { type: "done", reason: "stop" };
const cleanups: Array<() => Promise<void>> = [];

type Turn = (signal: AbortSignal | undefined) => AsyncIterable<BridgeEvent>;

function turn(...events: ReadonlyArray<BridgeEvent>): Turn {
  return async function* scripted() {
    yield* events;
  };
}

function says(text: string): Turn {
  return turn({ type: "text_delta", text }, stop);
}

async function* breaks(): AsyncGenerator<BridgeEvent> {
  yield { type: "text_delta", text: "Partial" };
  throw new Error("adapter defect");
}

function spends(text: string, input: number): Turn {
  return turn(
    { type: "text_delta", text },
    { type: "usage", usage: { input, output: 10, cacheRead: 0, cacheWrite: 0 } },
    stop,
  );
}

function holdInput(pi: ExtensionAPI, text: string, hold: () => Promise<void>): void {
  pi.on("input", async (event) => {
    if (event.text === text) {
      await hold();
    }
  });
}

const callsProbe = turn({
  type: "tool_calls",
  calls: [{ id: "probe-1", name: "probe", arguments: {} }],
});

async function scriptedSession(
  turns: ReadonlyArray<Turn>,
  {
    hasUI = true,
    tools = ["probe"],
    retry = false,
    before = () => undefined,
  }: {
    readonly hasUI?: boolean;
    readonly tools?: Array<string>;
    readonly retry?: boolean;
    readonly before?: (pi: ExtensionAPI) => void;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "announced-work-"));
  const requests: Array<string> = [];
  const counts = { probes: 0 };
  const notices: Array<string> = [];

  const run: AgentSdkRun = (request, _model, options) => {
    const next = turns[requests.length];
    requests.push(JSON.stringify(request.promptBlocks));
    assert(next !== undefined, "unexpected model request");

    return next(options?.signal);
  };

  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: retry, baseDelayMs: 1 },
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
        before(pi);
        registerClaudeProvider(pi, () => run);
        pi.registerTool({
          name: "probe",
          label: "Probe",
          description: "Probe",
          parameters: Type.Object({}),
          async execute() {
            counts.probes++;

            return { content: [{ type: "text", text: "probed" }], details: undefined };
          },
        });
      },
    ],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: directory,
    model: paid,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(directory),
    tools,
  });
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
            notify: (text) => {
              notices.push(text);
            },
          },
        }
      : {},
  );

  return { session, requests, counts, notices };
}

function replies(session: AgentSession): Array<AssistantMessage> {
  return session.messages.filter((message) => message.role === "assistant");
}

function saved(session: AgentSession): string {
  return JSON.stringify(session.sessionManager.getEntries());
}

describe("announced work check", () => {
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      await cleanup();
    }
  });

  test("work started by the check joins the reply that announced it", async () => {
    const { session, requests, counts } = await scriptedSession([
      says(announcement),
      turn(
        { type: "text_delta", text: "Yes, I hadn't started." },
        { type: "tool_calls", calls: [{ id: "probe-1", name: "probe", arguments: {} }] },
      ),
      says("I added the regression test."),
    ]);

    await session.prompt("Fix the parser and test it");

    expect(counts.probes).toBe(1);
    expect(requests).toHaveLength(3);
    expect(requests[1]).toContain(question);
    expect(requests[2]).not.toContain(question);
    expect(replies(session)[0]).toMatchObject({
      stopReason: "toolUse",
      content: [
        { type: "text", text: announcement },
        { type: "toolCall", name: "probe" },
      ],
    });
    expect(saved(session)).not.toContain(question);
    expect(saved(session)).not.toContain("hadn't started");
  });

  test("a Done answer leaves no trace in the session or the next request", async () => {
    const { session, requests } = await scriptedSession([
      says(announcement),
      says("Done."),
      says("Next answer"),
    ]);

    await session.prompt("Fix the parser and test it");
    expect(session.getLastAssistantText()).toBe(announcement);
    expect(saved(session)).not.toContain("Done.");

    await session.prompt("Thanks");
    expect(requests).toHaveLength(3);
    expect(requests[2]).toContain("adding the regression test");
    expect(requests[2]).not.toContain(question);
    expect(requests[2]).not.toContain("Done.");
  });

  test("a written answer is added to the reply", async () => {
    const { session } = await scriptedSession([says(announcement), says("Here is the summary.")]);

    await session.prompt("Fix the parser and summarise it");

    expect(replies(session)).toHaveLength(1);
    expect(session.getLastAssistantText()).toBe(`${announcement}\n\nHere is the summary.`);
  });

  test("each prompt gets one check", async () => {
    const { session, requests } = await scriptedSession([
      says(announcement),
      callsProbe,
      says(announcement),
      says(announcement),
      says("Done."),
    ]);

    await session.prompt("First");
    expect(requests).toHaveLength(3);

    await session.prompt("Second");
    expect(requests).toHaveLength(5);
  });

  test("cancelling the check keeps the reply and never reaches the next request", async () => {
    const asked = Promise.withResolvers<undefined>();
    const { session, requests, counts } = await scriptedSession([
      says(announcement),
      async function* cancelled(signal) {
        assert(signal !== undefined);
        const aborted = new Promise((resolve) => {
          signal.addEventListener("abort", resolve, { once: true });
        });
        asked.resolve(undefined);
        await aborted;
        yield { type: "text_delta", text: "Partial" };
        yield {
          type: "failed",
          error: new SdkResultError({ terminalReason: undefined, category: "provider" }),
        };
      },
      says("The capital is Paris."),
    ]);

    const running = session.prompt("Fix the parser and test it");
    await asked.promise;
    await session.abort();
    await running;

    expect(session.getLastAssistantText()).toBe(announcement);
    await session.prompt("What is the capital of France?");
    expect(requests).toHaveLength(3);
    expect(requests[2]).toContain("adding the regression test");
    expect(requests[2]).not.toContain(question);
    expect(requests[2]).not.toContain("Partial");
    expect(counts.probes).toBe(0);
    expect(saved(session)).not.toContain(question);
  });

  test.each<[string, Turn]>([
    [
      "reports a failure",
      turn(
        { type: "text_delta", text: "Partial" },
        {
          type: "failed",
          error: new SdkResultError({ terminalReason: undefined, category: "usage-limit" }),
        },
      ),
    ],
    ["throws", breaks],
    [
      "is cut off",
      turn({ type: "text_delta", text: "Partial" }, { type: "done", reason: "length" }),
    ],
  ])("the reply is unchanged when the check %s", async (_name, check) => {
    const { session, requests } = await scriptedSession([says(announcement), check]);

    await session.prompt("Fix the parser and test it");

    expect(requests).toHaveLength(2);

    expect(session.getLastAssistantText()).toBe(announcement);
    expect(replies(session)).toMatchObject([{ stopReason: "stop" }]);
  });

  test("a message queued during the check goes ahead of the work it started", async () => {
    const active = Promise.withResolvers<AgentSession>();
    const { session, requests, counts } = await scriptedSession([
      says(announcement),
      async function* overtaken() {
        const running = await active.promise;
        await running.steer("Leave the test for now");
        yield* callsProbe(undefined);
      },
      says("Stopped."),
    ]);
    active.resolve(session);

    await session.prompt("Fix the parser and test it");

    expect(counts.probes).toBe(0);
    expect(requests).toHaveLength(3);
    expect(requests[2]).toContain("Leave the test for now");
    expect(replies(session)[0]).toMatchObject({
      stopReason: "stop",
      content: [{ type: "text", text: announcement }],
    });
  });

  test("cancelling while the check closes keeps the reply unchanged", async () => {
    const active = Promise.withResolvers<AgentSession>();
    const { session, counts } = await scriptedSession([
      says(announcement),
      async function* closing() {
        const running = await active.promise;

        try {
          yield* callsProbe(undefined);
        } finally {
          running.agent.abort();
        }
      },
    ]);
    active.resolve(session);

    await session.prompt("Fix the parser and test it");

    expect(counts.probes).toBe(0);
    expect(replies(session)).toMatchObject([
      { stopReason: "stop", content: [{ type: "text", text: announcement }] },
    ]);
  });

  test("a follow-up delivered in the same run gets its own check", async () => {
    const active = Promise.withResolvers<AgentSession>();
    const { session, requests } = await scriptedSession([
      says(announcement),
      callsProbe,
      async function* reply() {
        const running = await active.promise;
        await running.followUp("Now update the docs");
        yield* says("I added the regression test.")(undefined);
      },
      says(announcement),
      says("Done."),
    ]);
    active.resolve(session);

    await session.prompt("Fix the parser and test it");

    expect(requests).toHaveLength(5);
    expect(requests[4]).toContain(question);
  });

  test("an automatic retry of the same prompt gets no second check", async () => {
    const { session, requests } = await scriptedSession([
      says(announcement),
      says("Done."),
      says(announcement),
      says("Done."),
    ]);

    await session.prompt("Fix the parser and test it");
    await session.sendCustomMessage(
      { customType: "retry", content: "Retrying", display: true },
      { triggerTurn: true },
    );

    expect(requests).toHaveLength(3);
  });

  test("a finished prompt leaves no check for a later extension message", async () => {
    const { session, requests } = await scriptedSession([
      says("The parser is fixed."),
      says(announcement),
    ]);

    await session.prompt("Fix the parser");
    await session.sendCustomMessage(
      { customType: "wake", content: "A peer replied", display: true },
      { triggerTurn: true },
    );

    expect(requests).toHaveLength(2);
  });

  test("a cancelled prompt leaves no check for a later extension message", async () => {
    const active = Promise.withResolvers<AgentSession>();
    const { session, requests } = await scriptedSession([
      async function* cancelled() {
        const running = await active.promise;
        running.agent.abort();
        yield {
          type: "failed",
          error: new SdkResultError({ terminalReason: undefined, category: "cancelled" }),
        };
      },
      says(announcement),
    ]);
    active.resolve(session);

    await session.prompt("Fix the parser");
    await session.sendCustomMessage(
      { customType: "wake", content: "A peer replied", display: true },
      { triggerTurn: true },
    );

    expect(requests).toHaveLength(2);
  });

  test("a failed prompt leaves no check for a later extension message", async () => {
    const { session, requests } = await scriptedSession([
      turn({
        type: "failed",
        error: new SdkResultError({ terminalReason: undefined, category: "request" }),
      }),
      says(announcement),
    ]);

    await session.prompt("Fix the parser");
    await session.sendCustomMessage(
      { customType: "wake", content: "A peer replied", display: true },
      { triggerTurn: true },
    );

    expect(requests).toHaveLength(2);
  });

  test("an extension message queued before a failure gets no check", async () => {
    const active = Promise.withResolvers<AgentSession>();
    const { session, requests } = await scriptedSession([
      async function* fails() {
        const running = await active.promise;
        await running.sendCustomMessage(
          { customType: "wake", content: "A peer replied", display: true },
          { triggerTurn: true, deliverAs: "steer" },
        );
        yield {
          type: "failed",
          error: new SdkResultError({ terminalReason: undefined, category: "request" }),
        };
      },
      says(announcement),
      says("Done."),
    ]);
    active.resolve(session);

    await session.prompt("Fix the parser");

    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain("A peer replied");
  });

  test("a prompt that starts while the previous one settles keeps its check", async () => {
    const active = Promise.withResolvers<AgentSession>();
    const received = Promise.withResolvers<undefined>();
    const settling = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    let second: Promise<void> | undefined;
    const { session, requests } = await scriptedSession(
      [
        async function* first() {
          const running = await active.promise;
          second = running.prompt("Second", { streamingBehavior: "steer" });
          await received.promise;
          yield* says("The parser is fixed.")(undefined);
        },
        async function* overlapping() {
          started.resolve(undefined);
          await new Promise((resolve) => {
            setImmediate(resolve);
          });
          yield* says(announcement)(undefined);
        },
        says("Done."),
      ],
      {
        before: (pi) => {
          holdInput(pi, "Second", async () => {
            received.resolve(undefined);
            await settling.promise;
          });
          pi.on("agent_settled", async () => {
            settling.resolve(undefined);
            await started.promise;
          });
        },
      },
    );
    active.resolve(session);

    await session.prompt("First");
    await second;

    expect(requests).toHaveLength(3);
    expect(requests[2]).toContain(question);
  });

  test("a prompt compacted mid-task keeps its check", async () => {
    const active = Promise.withResolvers<AgentSession>();
    const { session, requests } = await scriptedSession([
      callsProbe,
      async function* compacted() {
        const { sessionManager } = await active.promise;
        const kept = sessionManager.getLeafId();
        assert(kept !== null);
        sessionManager.appendCompaction("Fixing the parser", kept, 1);
        yield* says(announcement)(undefined);
      },
      says("Done."),
    ]);
    active.resolve(session);

    await session.prompt("Fix the parser and test it");

    expect(requests).toHaveLength(3);
    expect(requests[2]).toContain(question);
  });

  test("a prompt that Pi retries keeps its check", async () => {
    const { session, requests } = await scriptedSession(
      [
        turn({
          type: "failed",
          error: new SdkResultError({ terminalReason: undefined, category: "overloaded" }),
        }),
        says(announcement),
        says("Done."),
      ],
      { retry: true },
    );

    await session.prompt("Fix the parser and test it");

    expect(requests).toHaveLength(3);
    expect(requests[2]).toContain(question);
  });

  test("the first request closes before the check starts", async () => {
    const order: Array<string> = [];
    const { session } = await scriptedSession([
      async function* first() {
        try {
          yield* says(announcement)(undefined);
        } finally {
          await Promise.resolve();
          order.push("first closed");
        }
      },
      async function* check() {
        order.push("check started");
        yield* says("Done.")(undefined);
      },
    ]);

    await session.prompt("Fix the parser and test it");

    expect(order).toStrictEqual(["first closed", "check started"]);
  });

  test("a usage limit reached during the check is shown", async () => {
    const { session, notices } = await scriptedSession([
      says(announcement),
      turn({
        type: "failed",
        error: new SdkResultError({ terminalReason: undefined, category: "usage-limit" }),
      }),
    ]);

    await session.prompt("Fix the parser and test it");

    expect(notices).toHaveLength(1);
    expect(session.getLastAssistantText()).toBe(announcement);
  });

  test("a queued message goes ahead of the check", async () => {
    const active = Promise.withResolvers<AgentSession>();
    const { session, requests } = await scriptedSession([
      async function* reply() {
        yield { type: "text_delta", text: announcement };
        const running = await active.promise;
        await running.steer("Leave the test for now");
        yield stop;
      },
      says("Stopped."),
    ]);
    active.resolve(session);

    await session.prompt("Fix the parser and test it");

    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain("Leave the test for now");
    expect(requests[1]).not.toContain(question);
  });

  test("the reply's cost includes the check and its context size does not", async () => {
    const { session } = await scriptedSession([spends(announcement, 100), spends("Done.", 500)]);

    await session.prompt("Fix the parser and test it");

    const reply = replies(session)[0];
    expect(reply?.usage.totalTokens).toBe(110);
    expect(reply?.usage.cost.total).toBeCloseTo(620 / 1_000_000, 12);
  });

  test.each([
    ["a finished answer", "The parser is fixed and tested."],
    ["a question", "I'm adding the regression test next. Should it cover Windows?"],
    ["waiting", "The build has started and I'm waiting for it."],
    ["waiting now", "The build has started. Now I'm waiting for your approval."],
    ["holding off", "It works. Now I'm not making any further changes."],
    ["leaving it", "It works. For now I'm leaving the rest unchanged."],
    ["going to wait", "It works. For now I'll wait for your approval."],
    ["going to hold off", "It works. Now I will not make any further changes."],
    ["going to leave it", "It works. For now I'll leave the rest unchanged."],
    ["being done", "It works. Now I'm done."],
    ["an announcement in code", 'I changed the text to `I\'m now adding "x"`.'],
    ["an announcement far from the end", `${announcement} ${"All of it passed. ".repeat(60)}`],
  ])("%s is left alone", async (_name, reply) => {
    const { session, requests } = await scriptedSession([says(reply)]);

    await session.prompt("Fix the parser and test it");

    expect(requests).toHaveLength(1);
    expect(session.getLastAssistantText()).toBe(reply.trim());
  });

  test.each([
    ["without a user interface", { hasUI: false }],
    ["without tools", { tools: [] }],
  ])("a session %s is left alone", async (_name, options) => {
    const { session, requests } = await scriptedSession([says(announcement)], options);

    await session.prompt("Fix the parser and test it");

    expect(requests).toHaveLength(1);
    expect(session.getLastAssistantText()).toBe(announcement);
  });

  test("a subagent using its parent's provider is left alone and keeps the parent's check", async () => {
    const active = Promise.withResolvers<AgentSession>();
    const { session, requests } = await scriptedSession([
      async function* parent() {
        const running = await active.promise;
        const provider = running.modelRuntime.getRegisteredProviderConfig("claude");
        assert(provider?.streamSimple !== undefined);
        const tool = { name: "probe", description: "Probe", parameters: Type.Object({}) };
        const context = contextFixture({
          messages: [{ role: "user", content: "Child task" }],
          tools: [tool],
        });
        await drain(provider.streamSimple(paid, context, { sessionId: "child-session" }));
        yield* says(announcement)(undefined);
      },
      says(announcement),
      says("Done."),
    ]);
    active.resolve(session);

    await session.prompt("Fix the parser and test it");

    expect(requests).toHaveLength(3);
    expect(requests[1]).toContain("Child task");
    expect(requests[2]).toContain(question);
    expect(requests[2]).toContain("Fix the parser");
  });
});
