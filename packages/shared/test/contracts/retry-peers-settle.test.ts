import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, assert, describe, expect, test } from "vitest";
import { runCleanups } from "../../../pi-peers/test/adapter-gateway-fixture.js";
import {
  offlinePeersSession,
  peersExtension,
} from "../../../pi-peers/test/offline-peers-session.js";
import type { ExtensionFactory } from "../../../pi-peers/test/offline-peers-session.js";
import { registerRetry } from "../../../pi-retry/retry";
import { fakePi } from "../../../pi-retry/test/fake-pi";

const failure = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "overloaded" });

const vetoCompaction: ExtensionFactory = (pi) => {
  pi.on("session_before_compact", () => ({ cancel: true }));
};

async function retryAndPeers(
  options: {
    readonly order?: "retry first" | "peers first";
    readonly mode?: "rpc" | "print";
    readonly configured?: boolean;
  } = {},
) {
  const { order = "retry first", mode = "rpc", configured = true } = options;
  const clock = fakePi(mode);
  const retryExtension: ExtensionFactory = (pi) => {
    registerRetry(pi, clock.deps);
  };
  const pair = [retryExtension, peersExtension];
  const host = await offlinePeersSession({
    mode,
    configured,
    factories: [...(order === "retry first" ? pair : pair.toReversed()), vetoCompaction],
  });
  const { session, faux, notices } = host;

  return {
    ...host,
    state: () => ({
      modelCalls: faux.state.callCount,
      waits: clock.timerCount(),
      notices: notices().length,
    }),
    retryDue: async () => {
      clock.advanceTo(120_000, "scheduled");
      await expect.poll(() => session.isIdle && faux.state.callCount > 1).toBe(true);
      await session.waitForIdle();
    },
  };
}

const WAITING = { modelCalls: 1, waits: 1, notices: 0 };
const READ_AFTER_RETRY = { modelCalls: 3, waits: 0, notices: 1 };

describe("a peer message around a failed turn, with pi-retry and pi-peers in a real session", () => {
  afterEach(runCleanups);

  test.each([{ order: "retry first" }, { order: "peers first" }] as const)(
    "a message during the failed turn waits for the retry, loaded $order",
    async ({ order }) => {
      const host = await retryAndPeers({ order });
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
      await host.retryDue();
      expect(host.state()).toStrictEqual(READ_AFTER_RETRY);
      expect(lastRequest).toContain("1 peer message is waiting");
      expect(host.errors).toStrictEqual([]);
    },
  );

  test("the first message to arrive during the wait leaves it alone", async () => {
    const host = await retryAndPeers();
    host.faux.setResponses([failure(), fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
    await host.session.prompt("go");
    await host.deliver("4");
    await host.session.waitForIdle();
    expect(host.state()).toStrictEqual(WAITING);
    await host.session.prompt("/peers status");
    expect(host.notified.at(-1)).toContain("won't wake the model until a turn completes");
    await host.retryDue();
    expect(host.state()).toStrictEqual(READ_AFTER_RETRY);
  });

  test("connecting peers during the wait leaves it alone", async () => {
    const host = await retryAndPeers({ configured: false });
    host.faux.setResponses([failure(), fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
    await host.session.prompt("go");
    await host.configure();
    await host.session.prompt("/peers reconnect");
    await host.deliver("4");
    await host.session.waitForIdle();
    expect(host.state()).toStrictEqual(WAITING);
    await host.retryDue();
    expect(host.state()).toStrictEqual(READ_AFTER_RETRY);
  });

  test("a cancelled compaction during the wait keeps the message for after the retry", async () => {
    const host = await retryAndPeers();
    host.faux.setResponses([failure(), fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
    await host.session.prompt("go");
    await host.deliver("4");
    await expect(host.session.compact()).rejects.toThrow("Compaction cancelled");
    expect(host.state()).toStrictEqual(WAITING);
    await host.retryDue();
    expect(host.state()).toStrictEqual(READ_AFTER_RETRY);
  });

  test("moving to an earlier branch ends the wait, and the next message wakes the model", async () => {
    const host = await retryAndPeers();
    host.faux.setResponses([
      fauxAssistantMessage("first"),
      failure(),
      fauxAssistantMessage("done"),
    ]);
    await host.session.prompt("one");
    const good = host.session.sessionManager.getLeafId();
    await host.session.prompt("two");
    expect(host.state()).toStrictEqual({ modelCalls: 2, waits: 1, notices: 0 });
    assert(good !== null);
    await host.session.navigateTree(good);
    expect(host.state()).toStrictEqual({ modelCalls: 2, waits: 0, notices: 0 });
    await host.deliver("4");
    await expect.poll(() => host.faux.state.callCount).toBe(3);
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
    const host = await retryAndPeers();
    host.faux.setResponses([
      failure(),
      () => {
        abort(host.session);

        return fauxAssistantMessage([], { stopReason: "aborted" });
      },
      fauxAssistantMessage("done"),
    ]);
    await host.session.prompt("go");
    await host.deliver("4");
    await host.session.prompt("again");
    expect(host.faux.state.callCount).toBe(2);
    expect(host.notices()).toHaveLength(0);
    await host.deliver("5");
    await expect.poll(() => host.faux.state.callCount).toBe(3);
    expect(host.notices()).toHaveLength(1);
  });

  test("a failed turn that nothing will retry doesn't hold messages back", async () => {
    const host = await retryAndPeers({ mode: "print" });
    host.faux.setResponses([failure(), fauxAssistantMessage("done")]);
    await host.session.prompt("go");
    expect(host.state()).toStrictEqual({ modelCalls: 1, waits: 0, notices: 0 });
    await host.deliver("4");
    await expect.poll(() => host.faux.state.callCount).toBe(2);
    expect(host.notices()).toHaveLength(1);
  });
});
