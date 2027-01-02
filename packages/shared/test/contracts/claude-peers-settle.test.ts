import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { AgentSession, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { assert, describe, expect, test } from "vitest";
import { registerClaudeResume } from "../../../pi-claude/resume.ts";
import { fakePi } from "../../../pi-claude/test/support/resume-host.ts";
import peers from "../../../pi-peers/index.ts";
import { journal } from "../../../pi-peers/test/support/journal.ts";
import { offlinePeersSession } from "../../../pi-peers/test/support/sdk-session.ts";

const flushPeerPump = async () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

const failure = () =>
  fauxAssistantMessage([], { stopReason: "error", errorMessage: "Monthly usage limit reached" });

const vetoCompaction: ExtensionFactory = (pi) => {
  pi.on("session_before_compact", () => ({ cancel: true }));
};

async function resumeAndPeers(
  options: {
    readonly order?: "resume first" | "peers first";
    readonly mode?: "rpc" | "print";
    readonly configured?: boolean;
    readonly first?: ExtensionFactory;
    readonly last?: ExtensionFactory;
  } = {},
) {
  const {
    order = "resume first",
    mode = "rpc",
    configured = true,
    last = vetoCompaction,
  } = options;
  const clock = fakePi(mode);
  const settled = journal<number>();
  const resumeExtension: ExtensionFactory = (pi) => {
    const resume = registerClaudeResume(pi, clock.deps);
    pi.on("agent_settled", () => {
      settled.record(host.faux.state.callCount);
    });
    pi.on("message_end", ({ message }) => {
      if (message.role === "assistant" && message.stopReason === "error") {
        const { provider, api, model: id } = message;
        resume.beginInvocation({ provider, api, id })(60_000, message);
      }
    });
  };
  const pair = [resumeExtension, peers];
  const { first = () => undefined } = options;
  const host = await offlinePeersSession({
    mode,
    configured,
    factories: [first, ...(order === "resume first" ? pair : pair.toReversed()), last],
  });
  const { session, faux, notices } = host;
  const settledAfter = async (calls: number) => {
    await settled.matching((count) => count >= calls);
    await host.session.waitForIdle();
    expect(faux.state.callCount).toBe(calls);
  };

  return {
    ...host,
    settledAfter,
    state: () => ({
      modelCalls: faux.state.callCount,
      waits: clock.timerCount(),
      notices: notices().length,
    }),
    status: async () => {
      await session.prompt("/peers status");

      return host.notified.at(-1);
    },
    resumeDue: async () => {
      const calls = faux.state.callCount;
      clock.advanceTo(120_000);
      await settledAfter(calls + 2);
      expect(session.isIdle).toBe(true);
    },
  };
}

const HELD = "won't wake the model until a turn completes";
const WAITING = { modelCalls: 1, waits: 1, notices: 0 };
const READ_AFTER_RESUME = { modelCalls: 3, waits: 0, notices: 1 };

describe("a peer message around a usage limit, with pi-claude and pi-peers in a real session", () => {
  test.each([{ order: "resume first" }, { order: "peers first" }] as const)(
    "a message during the failed turn waits for the retry, loaded $order",
    async ({ order }) => {
      const host = await resumeAndPeers({ order });
      let lastRequest = "";
      host.faux.setResponses([
        async () => {
          await host.deliver("4");

          return failure();
        },
        fauxAssistantMessage("done"),
        (context) => {
          lastRequest = JSON.stringify(context.messages);

          return fauxAssistantMessage("done");
        },
      ]);
      await host.session.prompt("go");
      expect(host.state()).toStrictEqual(WAITING);
      await host.resumeDue();
      expect(host.state()).toStrictEqual(READ_AFTER_RESUME);
      expect(lastRequest).toContain("1 peer message is waiting");
      expect(host.errors).toStrictEqual([]);
    },
  );

  test("the first message to arrive during the wait leaves it alone", async () => {
    const host = await resumeAndPeers();
    host.faux.setResponses([failure(), fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
    await host.session.prompt("go");
    await host.deliver("4");
    await host.session.waitForIdle();
    expect(host.state()).toStrictEqual(WAITING);
    await expect(host.status()).resolves.toContain(HELD);
    await host.resumeDue();
    expect(host.state()).toStrictEqual(READ_AFTER_RESUME);
  });

  test("connecting peers during the wait leaves it alone", async () => {
    const host = await resumeAndPeers({ configured: false });
    host.faux.setResponses([failure(), fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
    await host.session.prompt("go");
    await host.configure();
    await host.session.prompt("/peers reconnect");
    await host.deliver("4");
    await host.session.waitForIdle();
    expect(host.state()).toStrictEqual(WAITING);
    await host.resumeDue();
    expect(host.state()).toStrictEqual(READ_AFTER_RESUME);
  });

  test("a cancelled compaction during the wait keeps the message for after the retry", async () => {
    const host = await resumeAndPeers();
    host.faux.setResponses([failure(), fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
    await host.session.prompt("go");
    await host.deliver("4");
    await expect(host.session.compact()).rejects.toThrow("Compaction cancelled");
    expect(host.state()).toStrictEqual(WAITING);
    await host.resumeDue();
    expect(host.state()).toStrictEqual(READ_AFTER_RESUME);
  });

  test("moving to an earlier branch ends the wait, and the next message wakes the model", async () => {
    const host = await resumeAndPeers();
    host.faux.setResponses([
      fauxAssistantMessage("first"),
      failure(),
      fauxAssistantMessage("ordinary"),
      fauxAssistantMessage("done"),
    ]);
    await host.session.prompt("one");
    const good = host.session.sessionManager.getLeafId();
    await host.session.prompt("two");
    expect(host.state()).toStrictEqual({ modelCalls: 2, waits: 1, notices: 0 });
    await host.deliver("4");
    assert(good !== null);
    await host.session.navigateTree(good);
    expect(host.state()).toStrictEqual({ modelCalls: 2, waits: 0, notices: 0 });
    await expect(host.status()).resolves.not.toContain(HELD);
    await host.session.prompt("three");
    expect(host.state()).toStrictEqual({ modelCalls: 3, waits: 0, notices: 0 });
    await host.deliver("5");
    await host.settledAfter(4);
    expect(host.notices()).toHaveLength(1);
  });

  test.each<[string, (session: AgentSession) => void]>([
    ["the session", (session) => void session.abort()],
    [
      "only the model call",
      (session) => {
        session.agent.abort();
      },
    ],
  ])("aborting %s after a failure lets the next message wake the model", async (_name, abort) => {
    const host = await resumeAndPeers();
    host.faux.setResponses([
      failure(),
      () => {
        abort(host.session);

        return fauxAssistantMessage([], { stopReason: "aborted" });
      },
      fauxAssistantMessage("ordinary"),
      fauxAssistantMessage("done"),
    ]);
    await host.session.prompt("go");
    await host.deliver("4");
    await host.session.prompt("again");
    expect(host.faux.state.callCount).toBe(2);
    expect(host.notices()).toHaveLength(0);
    await expect(host.status()).resolves.not.toContain(HELD);
    await host.session.prompt("ordinary");
    expect(host.faux.state.callCount).toBe(3);
    expect(host.notices()).toHaveLength(0);
    await host.deliver("5");
    await host.settledAfter(4);
    expect(host.notices()).toHaveLength(1);
  });

  test("a new session doesn't inherit the hold of the one before it", async () => {
    const host = await resumeAndPeers();
    host.faux.setResponses([failure(), fauxAssistantMessage("done")]);
    await host.session.prompt("go");
    await host.restart();
    await host.deliver("4");
    await host.settledAfter(2);
    expect(host.notices()).toHaveLength(1);
  });

  test("a message that arrives while a completed turn settles still wakes the model", async () => {
    const whileSettling: Array<() => Promise<void>> = [];
    const host = await resumeAndPeers({
      last: (pi) => {
        pi.on("agent_before_settle", async () => whileSettling.shift()?.());
      },
    });
    whileSettling.push(async () => {
      await host.deliver("4");
      await flushPeerPump();
    });
    host.faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("done")]);
    await host.session.prompt("go");
    await host.settledAfter(2);
    expect(host.state()).toStrictEqual({ modelCalls: 2, waits: 0, notices: 1 });
  });

  test("a message that arrives while settling doesn't cancel a retry another extension causes", async () => {
    const whileSettling: Array<() => Promise<void>> = [];
    const onceSettled: Array<() => void> = [];
    const host = await resumeAndPeers({
      first: (pi) => {
        onceSettled.push(() => {
          pi.sendMessage(
            { customType: "other", content: "more work", display: false },
            { triggerTurn: true },
          );
        });
        pi.on("agent_settled", () => onceSettled.shift()?.());
      },
      last: (pi) => {
        pi.on("agent_before_settle", async () => whileSettling.shift()?.());
      },
    });
    whileSettling.push(async () => {
      await host.deliver("4");
      await flushPeerPump();
    });
    host.faux.setResponses([
      fauxAssistantMessage("first"),
      failure(),
      fauxAssistantMessage("retried"),
      fauxAssistantMessage("done"),
    ]);
    await host.session.prompt("go");
    await host.settledAfter(2);
    expect(host.state().waits).toBe(1);
    await flushPeerPump();
    await host.session.waitForIdle();
    expect(host.state()).toStrictEqual({ modelCalls: 2, waits: 1, notices: 0 });
    await host.resumeDue();
    expect(host.state()).toStrictEqual({ modelCalls: 4, waits: 0, notices: 1 });
  });

  test("a failed turn that nothing will retry doesn't hold messages back", async () => {
    const host = await resumeAndPeers({ mode: "print" });
    host.faux.setResponses([failure(), fauxAssistantMessage("done")]);
    await host.session.prompt("go");
    expect(host.state()).toStrictEqual({ modelCalls: 1, waits: 0, notices: 0 });
    await host.deliver("4");
    await host.settledAfter(2);
    expect(host.notices()).toHaveLength(1);
  });
});
