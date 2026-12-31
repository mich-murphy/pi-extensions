import { SessionManager } from "@earendil-works/pi-coding-agent";
import type {
  AgentBeforeSettleEvent,
  BoundaryResult,
  AgentSettledEvent,
  ContextEvent,
  ContextEventResult,
  ExtensionAPI,
  ExtensionContext,
  ExtensionEvent,
  ExtensionFactory,
  ExtensionHandler,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import registerContinue from "../index";
import { ASTRA, negative, OPUS, positive } from "./support/classifier";
import { assistant } from "./support/messages";
import { EPOCH, FINISHED, NUDGE, sessionWith, UNFINISHED, UNSUPPORTED } from "./support/session";

const wake = { customType: "wake", content: "Wake up", display: true };

function persisted(cwd: string, enabled: boolean, inherited: boolean) {
  const original = SessionManager.create(cwd, cwd);
  original.appendMessage({ role: "user", content: "Original request", timestamp: EPOCH });
  original.appendMessage(assistant(OPUS, [{ type: "text", text: FINISHED }], "stop"));
  const sessionId = original.getSessionId();
  original.appendCustomEntry("pi-continue-toggle", { version: 1, enabled: !enabled, sessionId });
  original.appendCustomEntry("pi-continue-toggle", { version: 1, enabled, sessionId });
  original.appendCustomEntry("pi-continue-toggle", { version: 2, enabled: !enabled, sessionId });
  original.appendCustomEntry("pi-continue-toggle", { version: 1, enabled: "on", sessionId });
  original.appendCustomEntry("pi-continue-toggle", {
    version: 1,
    enabled: !enabled,
    sessionId: "not-the-current-id",
  });
  const path = original.getSessionFile();
  if (path === undefined) {
    throw new Error("Expected a persisted Pi session");
  }
  return inherited ? SessionManager.forkFrom(path, cwd, cwd) : SessionManager.open(path, cwd);
}

describe("session and model eligibility", () => {
  test.each([
    [
      "reopened enabled session",
      true,
      false,
      [{ push: false, score: 1 / 3, cut: 0.84, reason: "finished" }],
    ],
    ["reopened explicitly disabled session", false, false, []],
    ["new fork inheriting enabled rows", true, true, []],
  ])(
    "reads only the last well-formed toggle for the current ID in a %s",
    async (_label, enabled, inherited, decisions) => {
      const h = await sessionWith({
        steps: [FINISHED],
        answers: negative,
        manager: (cwd) => persisted(cwd, enabled, inherited),
      });
      await h.session.prompt("Fix the parser");
      expect(h.requests).toHaveLength(1);
      expect(h.asks).toHaveBeenCalledTimes(decisions.length * 2);
      expect(h.decisions()).toStrictEqual(decisions);
      expect(h.notices).not.toHaveBeenCalled();
    },
  );

  test.each([
    ["unsupported model", UNSUPPORTED, UNSUPPORTED, true, 0],
    ["active and reply IDs disagree", OPUS, ASTRA, true, 0],
    ["headless", OPUS, OPUS, false, 0],
    ["interactive with matching supported IDs", OPUS, OPUS, true, 2],
  ])(
    "only checks a supported interactive stop on the active model: %s",
    async (_label, active, modelId, interactive, count) => {
      const h = await sessionWith({
        active,
        interactive,
        steps: [{ text: UNFINISHED, modelId }],
        answers: negative,
      });
      await h.session.prompt("/continue on");
      h.notices.mockClear();
      await h.session.prompt("Fix the parser");
      expect(h.requests).toHaveLength(1);
      expect(h.asks).toHaveBeenCalledTimes(count);
      expect(h.decisions()).toHaveLength(count / 2);
      expect(h.nudges()).toHaveLength(0);
      expect(h.notices).not.toHaveBeenCalled();
    },
  );

  test("does not treat a custom wake as user permission in a fresh session", async () => {
    const h = await sessionWith({ steps: [UNFINISHED], answers: positive() });
    await h.session.prompt("/continue on");
    await h.session.sendCustomMessage(wake, { triggerTurn: true });
    expect(h.requests).toHaveLength(1);
    expect(h.sent(0)).toContain("Wake up");
    expect(h.asks).not.toHaveBeenCalled();
    expect(h.decisions()).toHaveLength(0);
  });

  test.each([
    ["a truncated reply", { text: UNFINISHED, stop: "length" } as const],
    ["a failed reply", { text: UNFINISHED, stop: "error" } as const],
    ["a textless reply", { text: "" }],
    ["a whitespace-only reply", { text: " \n\t " }],
  ])(
    "skips %s and leaves it out of the later clean stop's classifier requests",
    async (_label, step) => {
      const h = await sessionWith({
        steps: [FINISHED, step, "The tests pass."],
        answers: [...negative, ...negative],
      });
      await h.session.prompt("/continue on");
      await h.session.prompt("Fix the parser");
      expect(h.asks).toHaveBeenCalledTimes(2);
      await h.session.prompt("Test it");
      expect(h.requests).toHaveLength(2);
      expect(h.asks).toHaveBeenCalledTimes(2);
      expect(h.decisions()).toStrictEqual([
        { push: false, score: 1 / 3, cut: 0.84, reason: "finished" },
      ]);
      await h.session.prompt("Did the tests pass?");
      expect(h.requests).toHaveLength(3);
      expect(h.asks).toHaveBeenCalledTimes(4);
      const [full, short] = h.asks.mock.calls.slice(2).map(([, context]) => context.state);
      const earlier = `### AGENT, earlier final message\n${FINISHED}`;
      expect(full?.packet).toContain(earlier);
      expect(short?.conversation).toContain(earlier);
      expect(full?.packet).toContain("## FINAL MESSAGE (the turn ended here)\nThe tests pass.");
      expect(short?.final_message).toBe("## FINAL MESSAGE (the turn ended here)\nThe tests pass.");
      expect(JSON.stringify([full, short])).not.toContain(UNFINISHED);
    },
  );
});

function queueAtSettle(record: (event: AgentBeforeSettleEvent) => void): ExtensionFactory {
  return (pi) => {
    pi.on("agent_before_settle", (event) => {
      record(event);
      const reply = event.context.contextMessages.at(-1);
      const first =
        reply?.role === "assistant" &&
        reply.content.some((block) => block.type === "text" && block.text === UNFINISHED);
      if (first) {
        pi.sendMessage(
          { ...wake, content: "Stop there" },
          { deliverAs: "followUp", triggerTurn: true },
        );
      }
    });
  };
}

function continueWithWake(pi: Parameters<ExtensionFactory>[0]): void {
  pi.on("agent_before_settle", (event) => {
    if (
      event.context.contextMessages.some(
        (message) => message.role === "custom" && message.customType === "wake",
      )
    ) {
      return undefined;
    }
    return { entries: [{ ...wake, type: "custom_message" }], continue: true };
  });
}

describe("settlement with competing input", () => {
  test("takes the queued user follow-up instead of the automatic nudge", async () => {
    const hold = Promise.withResolvers<undefined>();
    const h = await sessionWith({
      steps: [{ text: UNFINISHED, hold: hold.promise }, FINISHED],
      answers: negative,
    });
    await h.session.prompt("/continue on");
    const turn = h.session.prompt("Fix the parser");
    await h.started;
    await h.session.followUp("Stop there");
    hold.resolve(undefined);
    await turn;
    expect(h.requests).toHaveLength(2);
    expect(h.sent(1)).toStrictEqual(["", "Fix the parser", UNFINISHED, "Stop there"]);
    expect(h.nudges()).toHaveLength(0);
    expect(h.asks).toHaveBeenCalledTimes(2);
    expect(h.asks.mock.calls[0]?.[1].state.packet).toContain("Stop there");
  });

  test("does not check when an earlier settle handler queues a custom follow-up", async () => {
    const earlier: Array<AgentBeforeSettleEvent> = [];
    const h = await sessionWith({
      steps: [UNFINISHED, FINISHED],
      before: queueAtSettle((event) => {
        earlier.push(event);
      }),
      answers: negative,
    });
    await h.session.prompt("/continue on");
    await h.session.prompt("Fix the parser");
    expect(h.requests).toHaveLength(2);
    expect(h.sent(1)).toStrictEqual(["", "Fix the parser", UNFINISHED, "Stop there"]);
    expect(earlier[0]?.context.pendingMessages).toHaveLength(0);
    expect(h.boundaries[0]?.context.pendingMessages).toMatchObject([
      { role: "custom", customType: "wake", content: "Stop there" },
    ]);
    expect(h.asks).toHaveBeenCalledTimes(2);
    expect(h.nudges()).toHaveLength(0);
    expect(h.asks.mock.calls[0]?.[1].state.packet).toContain(FINISHED);
  });

  test("lets the earlier extension's custom-message continuation take its own turn", async () => {
    const h = await sessionWith({
      steps: [UNFINISHED, FINISHED],
      answers: negative,
      before: continueWithWake,
    });
    await h.session.prompt("/continue on");
    await h.session.prompt("Fix the parser");
    expect(h.requests).toHaveLength(2);
    expect(h.sent(1)).toStrictEqual(["", "Fix the parser", UNFINISHED, "Wake up"]);
    expect(h.asks).toHaveBeenCalledTimes(2);
    expect(h.asks.mock.calls[0]?.[1].state.packet).toContain(
      `## FINAL MESSAGE (the turn ended here)\n${FINISHED}`,
    );
    expect(h.decisions()).toStrictEqual([
      { push: false, score: 1 / 3, cut: 0.84, reason: "finished" },
    ]);
    expect(h.nudges()).toHaveLength(0);
    expect(h.sent(1)).not.toContain(NUDGE);
    expect(h.boundaries[0]?.context.contextMessages.at(-1)).toMatchObject({
      role: "custom",
      customType: "wake",
    });
  });
});

type ContinueSubscription =
  | ["agent_before_settle", ExtensionHandler<AgentBeforeSettleEvent, BoundaryResult>]
  | ["agent_settled", ExtensionHandler<AgentSettledEvent>]
  | ["context", ExtensionHandler<ContextEvent, ContextEventResult>];

type Subscription = [ExtensionEvent["type"], (...args: Array<never>) => void];

function isContinueSubscription(args: Subscription): args is ContinueSubscription {
  return args[0] === "agent_before_settle" || args[0] === "agent_settled" || args[0] === "context";
}

function gateView(
  outcome: AgentBeforeSettleEvent["outcome"],
  pendingMessages: AgentBeforeSettleEvent["context"]["pendingMessages"],
  liveQueue: boolean,
): ExtensionFactory {
  return (pi) => {
    const on: ExtensionAPI["on"] = (...args: Subscription) => {
      if (!isContinueSubscription(args)) {
        throw new Error(`Unexpected pi-continue subscription: ${args[0]}`);
      }
      const [name, handler] = args;
      switch (name) {
        case "agent_before_settle": {
          return pi.on(name, async (event, ctx) =>
            handler({ ...event, outcome, context: { ...event.context, pendingMessages } }, {
              ...ctx,
              hasPendingMessages: () => liveQueue,
            } satisfies ExtensionContext),
          );
        }
        case "agent_settled": {
          return pi.on(name, handler);
        }
        case "context": {
          return pi.on(name, handler);
        }
      }
      throw new Error("Unreachable subscription");
    };
    registerContinue({ ...pi, on });
  };
}

const pendingUser = { role: "user", content: "Stop there", timestamp: EPOCH } as const;

describe("isolated settlement guards with an otherwise eligible clean stop", () => {
  test.each([
    ["pending snapshot only", "completed", [pendingUser], false, 0],
    ["live pending queue only", "completed", [], true, 0],
    ["aborted outcome", "aborted", [], false, 0],
    ["failed outcome", "error", [], false, 0],
    ["completed with both queues empty", "completed", [], false, 2],
  ] as const)(
    "only checks on a completed boundary with no pending input: %s",
    async (_label, outcome, pending, live, count) => {
      const h = await sessionWith({
        steps: [FINISHED],
        answers: negative,
        extension: gateView(outcome, [...pending], live),
      });
      await h.session.prompt("/continue on");
      await h.session.prompt("Fix the parser");
      expect(h.requests).toHaveLength(1);
      expect(h.asks).toHaveBeenCalledTimes(count);
      expect(h.decisions()).toHaveLength(count / 2);
      expect(h.nudges()).toHaveLength(0);
    },
  );
});
