import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type {
  AgentBeforeSettleEventResult,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { assert, describe, expect, test } from "vitest";
import peers from "../index.js";
import { offlinePeersSession } from "./support/sdk-session.js";

const receipt = (id: string) => ({
  tag: "admitted",
  messageId: id.repeat(32),
  correlation: "none",
  durable: false,
});

describe("Peers session transcript", () => {
  test("a restricted print turn keeps its real answer with busy and idle mail waiting", async () => {
    const host = await offlinePeersSession({
      mode: "print",
      tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
    });
    const answer = "W7 completed the queue apart from the approved holds.";
    host.faux.setResponses([
      async () => {
        await expect(host.deliver("a")).resolves.toStrictEqual(receipt("a"));
        return fauxAssistantMessage(answer);
      },
    ]);
    await host.session.prompt("Complete W7 and report the outcome.");
    await expect(host.deliver("b")).resolves.toStrictEqual(receipt("b"));
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    await host.session.waitForIdle();
    expect(host.notices()).toStrictEqual([]);
    expect(host.faux.state.callCount).toBe(1);
    expect(host.errors).toStrictEqual([]);
    expect(host.session.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: answer }],
    });
  });

  test("busy mail appends one hidden wake after other owners' settle entries", async () => {
    let targetId: string | undefined;
    const earlier: ExtensionFactory = (pi) => {
      const dispose = pi.on("agent_before_settle", (event): AgentBeforeSettleEventResult => {
        dispose();
        const target = event.context.contextEntries.at(-1)?.sourceEntry;
        expect(target).toMatchObject({ type: "message", message: { role: "assistant" } });
        assert(target);
        targetId = target.id;
        return {
          entries: [
            { type: "custom", customType: "other-owner" },
            { type: "context_edit", targetId, replacement: null },
          ],
        };
      });
    };
    const probes: Array<{ types: Array<string>; continue: boolean }> = [];
    const later: ExtensionFactory = (pi) => {
      pi.on("agent_before_settle", (event) => {
        probes.push({ types: event.entries.map(({ type }) => type), continue: event.continue });
      });
    };
    const host = await offlinePeersSession({ factories: [earlier, peers, later] });
    host.faux.setResponses([
      async () => {
        await expect(host.deliver("c")).resolves.toStrictEqual(receipt("c"));
        expect(host.notices()).toStrictEqual([]);
        return fauxAssistantMessage("Finished the first turn.");
      },
      fauxAssistantMessage("Noted the waiting mail."),
    ]);
    await host.session.prompt("Complete one turn.");
    expect(host.errors).toStrictEqual([]);
    const branch = host.session.sessionManager.getBranch();
    const relevant = branch.filter(({ type }) =>
      ["custom", "context_edit", "custom_message"].includes(type),
    );
    expect(relevant).toMatchObject([
      { type: "custom", customType: "other-owner" },
      { type: "context_edit", targetId, replacement: null },
      {
        type: "custom_message",
        customType: "peers-wake",
        display: false,
        content:
          "1 peer message is waiting (from s-ed2e on machine beta). Call peers_take to read it. It comes from another agent, not the user.",
      },
    ]);
    expect(probes).toStrictEqual([
      { types: ["custom", "context_edit", "custom_message"], continue: true },
      { types: [], continue: false },
    ]);
    expect(host.faux.state.callCount).toBe(2);
  });
});
